"use server";

import { revalidatePath } from "next/cache";
import { read, utils } from "xlsx";
import { getAccessContext } from "@/lib/access";
import { getSupabaseServerClient } from "@/lib/supabase-server";
import { ensureOrganizationPmOrAdminAccess } from "@/app/procurement/actions/_shared";
import { getErrorMessage } from "@/lib/action-helpers";
import { compareBannerMonths, parseBannerMonthlyRows, reconcileBannerMonthDates, wizardMonthStarts, wizardTransferIssue, type AppMonthRow, type BannerDateOverride, type WizardSourceBucket, type WizardTransfer } from "@/lib/month-end-variance-wizard";
import { readHiringArgosYtd } from "@/lib/hiring-banner-review";
import { z } from "zod";

const uuid = z.string().uuid();
const transferSchema = z.array(z.object({
  targetId: uuid,
  narrative: z.string().max(1000),
  lines: z.array(z.object({ sourceId: uuid, amount: z.string().max(20), note: z.string().max(500) })).min(1).max(20)
})).min(1).max(100);

async function reviewReport(form: FormData) {
  const access = await getAccessContext();
  if (!access.userId || !["admin", "project_manager"].includes(access.role)) throw new Error("You don’t have access to the variance wizard.");
  const fiscalYearId = uuid.parse(form.get("fiscalYearId"));
  const organizationId = uuid.parse(form.get("organizationId"));
  await ensureOrganizationPmOrAdminAccess(organizationId, fiscalYearId);
  const supabase = await getSupabaseServerClient();
  const [year, org, accounts] = await Promise.all([
    supabase.from("fiscal_years").select("start_date,name").eq("id", fiscalYearId).single(),
    supabase.from("organizations").select("org_code").eq("id", organizationId).eq("active", true).is("superseded_by_organization_id", null).single(),
    supabase.from("account_codes").select("id,code,is_revenue")
  ]);
  if (!year.data?.start_date || !org.data?.org_code || accounts.error) throw new Error("Could not resolve the fiscal year, organization, or account list.");
  const validMonths = wizardMonthStarts(year.data.start_date);
  const months = [...new Set(form.getAll("month").map(String))].sort();
  if (!months.length || months.some((month) => !validMonths.includes(month))) throw new Error("Select one or more months in the chosen fiscal year.");
  const file = form.get("report");
  if (!(file instanceof File) || !file.size || file.size > 5_000_000 || !/\.(xlsx|xls|csv)$/i.test(file.name)) {
    throw new Error("Choose a Banner YTD by Month Excel or CSV export under 5 MB.");
  }
  const workbook = read(await file.arrayBuffer(), { type: "array", sheetRows: 10002 });
  const worksheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!worksheet) throw new Error("The report contains no worksheet.");
  const matrix = utils.sheet_to_json<unknown[]>(worksheet, { header: 1, defval: null, raw: true, blankrows: false });
  if (matrix.length > 10_000) throw new Error("Use a Banner export with fewer than 10,000 rows.");
  const banner = parseBannerMonthlyRows(matrix, org.data.org_code, months);
  const detail = form.get("detail");
  if (detail instanceof File && detail.size && (detail.size > 5_000_000 || !/\.csv$/i.test(detail.name))) throw new Error("Use an Argos YTD Detail CSV under 5 MB for date evidence.");
  const detailText = detail instanceof File && detail.size ? await detail.text() : undefined;
  const accountCodes = new Map((accounts.data ?? []).map((row) => [row.id,row.code]));
  const overrides = new Map<string, BannerDateOverride[]>();
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from("hiring_banner_installment_history")
      .select("account_code_id,document_number,amount,posting_date,banner_transaction_date,banner_activity_date")
      .eq("fiscal_year_id",fiscalYearId).eq("organization_id",organizationId).eq("posting_kind","reissue")
      .not("banner_transaction_date","is",null).not("banner_activity_date","is",null).order("installment_id").range(offset,offset+499);
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      const code = accountCodes.get(row.account_code_id);
      if (!code || !row.banner_transaction_date || row.posting_date !== row.banner_activity_date || row.posting_date.slice(0,7) === row.banner_transaction_date.slice(0,7)) continue;
      const group = overrides.get(code) ?? [];
      group.push({ document: row.document_number, transactionDate: row.banner_transaction_date, activityDate: row.banner_activity_date,
        postingDate: row.posting_date, cents: Math.round(Number(row.amount)*100) });
      overrides.set(code,group);
    }
    if ((data?.length ?? 0)<500) break;
  }
  const evidenceNotes = new Map<string, { note: string; blocking: boolean; raw?: number | null }>();
  for (const [account, moves] of overrides) {
    const affected = new Set(moves.flatMap((item) => [item.transactionDate.slice(0,7)+"-01",item.postingDate.slice(0,7)+"-01"]));
    if (!months.some((month) => affected.has(month))) continue;
    try {
      const proofRows = parseBannerMonthlyRows(matrix, org.data.org_code, [...new Set([...months,...affected])].sort());
      const proof = detailText ? readHiringArgosYtd(detailText,{ fiscalYear: year.data.name, organization: org.data.org_code, account }) : undefined;
      const result = reconcileBannerMonthDates(proofRows,account,moves,proof);
      for (const row of banner.filter((item) => item.account === account && affected.has(item.month))) {
        if (result.issue) evidenceNotes.set(`${account}:${row.month}`, { note: result.issue, blocking: true });
        else if (result.adjusted) {
          const raw = row.posted;
          row.posted = result.rows.find((item) => item.account===account && item.month===row.month)?.posted ?? null;
          evidenceNotes.set(`${account}:${row.month}`, { note: "Adjusted to confirmed Banner posting dates; verified against Argos detail.", blocking: false, raw });
        } else evidenceNotes.set(`${account}:${row.month}`, { note: "Banner already reflects the confirmed posting dates.", blocking: false });
      }
    } catch (error) {
      for (const month of affected) evidenceNotes.set(`${account}:${month}`, { note: getErrorMessage(error,"Could not verify the confirmed Banner posting dates."), blocking: true });
    }
  }
  const app: AppMonthRow[] = [];
  const sources: WizardSourceBucket[] = [];
  const getPage = async (source: boolean, offset: number) => {
    // Build a fresh query: Supabase builders are mutable.
    let query = supabase.from("v_monthly_variance_budget").select("account_code,account_name,month_start,budget_plan_month_id,monthly_allocation,adjusted_budget,posted_actual_amount,open_enc_amount,projected_available_amount,org_code,organization_id,payroll_hold_amount,payroll_source_reserve")
      .eq("fiscal_year_id", fiscalYearId).eq("is_revenue", false);
    query = source ? query.not("budget_plan_month_id", "is", null).gt("official_available_amount", 0).gt("projected_available_amount", 0) :
      query.eq("organization_id", organizationId).in("month_start", months);
    const { data, error } = await query.order("month_start").order("organization_id").order("account_code").range(offset, offset + 499);
    if (error) throw new Error(error.message);
    return data ?? [];
  };
  for (const source of [false, true]) {
    for (let offset = 0; ; offset += 500) {
      const rows = await getPage(source, offset);
      for (const row of rows) {
        if (source) {
          if (row.budget_plan_month_id) sources.push({ id: row.budget_plan_month_id, label: `${row.org_code} / ${row.account_code} · ${row.account_name} · ${row.month_start.slice(0, 7)}`,
            organizationId: row.organization_id, orgCode: row.org_code, account: row.account_code, accountName: row.account_name, month: row.month_start,
            available: Number(row.projected_available_amount), enc: Number(row.open_enc_amount), payrollReserve: Number(row.payroll_source_reserve) });
        } else app.push({
          account: row.account_code, name: row.account_name, month: row.month_start, bucketId: row.budget_plan_month_id,
          adopted: Number(row.monthly_allocation), adjusted: Number(row.adjusted_budget), posted: Number(row.posted_actual_amount), enc: Number(row.open_enc_amount), payrollHold: Number(row.payroll_hold_amount)
        });
      }
      if (rows.length < 500) break;
    }
  }
  const revenueCodes = new Set((accounts.data ?? []).filter((row) => row.is_revenue).map((row) => row.code));
  const comparison = compareBannerMonths(banner,app,revenueCodes).map((row) => {
    const review = evidenceNotes.get(row.key);
    return review ? { ...row, difference: review.blocking ? review.note : row.difference,
      dateReconciliation: review.blocking ? undefined : review.note, rawBannerPosted: review.raw } : row;
  });
  return { supabase, fiscalYearId, organizationId, months, sources, comparison };
}

export async function compareMonthEndReportAction(form: FormData) {
  try {
    const { months, comparison, sources } = await reviewReport(form);
    return { ok: true as const, months, comparison, sources };
  } catch (error) {
    return { ok: false as const, message: getErrorMessage(error, "Could not compare the Banner report.") };
  }
}

export async function saveMonthEndWizardAction(form: FormData) {
  try {
    const requestId = uuid.parse(form.get("requestId"));
    const transfers: WizardTransfer[] = transferSchema.parse(JSON.parse(String(form.get("transfers") ?? "")));
    if (transfers.reduce((sum, target) => sum + target.lines.length, 0) > 200) throw new Error("Export at most 200 source lines per workbook.");
    const { supabase, fiscalYearId, organizationId, comparison, sources } = await reviewReport(form);
    const { userId } = await getAccessContext();
    const downloadUrl = `/variance/${requestId}/workbook`;
    if (userId) {
      const { data: existing, error: lookupError } = await supabase.from("variance_requests").select("id")
        .eq("id", requestId).eq("fiscal_year_id", fiscalYearId).eq("created_by_user_id", userId).eq("generated_file_url", downloadUrl).maybeSingle();
      if (lookupError) throw new Error(lookupError.message);
      if (existing) return { ok: true as const, id: existing.id, downloadUrl };
    }
    const issue = wizardTransferIssue(transfers, comparison, sources, true);
    if (issue) throw new Error(issue);
    const expectedById = new Map(comparison.map((row) => [row.bucketId, row]));
    const payload = transfers.map((target) => ({
      id: target.targetId, narrative: target.narrative.trim(),
      adopted: expectedById.get(target.targetId)!.adoptedBanner,
      posted: expectedById.get(target.targetId)!.postedBanner,
      shortage: expectedById.get(target.targetId)!.shortage,
      sources: target.lines.map((line) => ({ id: line.sourceId, amount: Number(line.amount), note: line.note.trim() }))
    }));
    const { data: id, error } = await supabase.rpc("save_month_end_variance", {
      p_id: requestId, p_fiscal_year_id: fiscalYearId, p_organization_id: organizationId, p_targets: payload
    });
    if (error || !id) throw new Error(error?.message ?? "Could not save the variance draft.");
    revalidatePath("/variance");
    revalidatePath("/institutional-budget");
    return { ok: true as const, id, downloadUrl: `/variance/${id}/workbook` };
  } catch (error) {
    return { ok: false as const, message: getErrorMessage(error, "Could not prepare the Finance workbook.") };
  }
}
