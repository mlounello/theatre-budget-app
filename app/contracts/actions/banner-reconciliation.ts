"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { getAccessContext } from "@/lib/access";
import { getContractsData } from "@/lib/db/contracts";
import { getSupabaseServerClient } from "@/lib/supabase-server";
import { emptyState, getErrorMessage } from "@/lib/action-helpers";
import { applyHiringPostingEvidence, hiringReissueCandidates, prepareHiringReissue, readHiringArgosYtd, reviewHiringBannerLines, summarizeHiringBannerMonths, type HiringBannerCandidate } from "@/lib/hiring-banner-review";
import { updateUnionContributionStatusAction } from "./payments";

const cents = (value: number | string | null) => Math.round(Number(value ?? 0) * 100);
const uuid = z.string().uuid();

async function readReview(form: FormData) {
  const access = await getAccessContext();
  if (!access.userId || !["admin", "project_manager"].includes(access.role) || access.isImpersonating) throw new Error("Use your own admin or project manager account to reconcile hiring payments.");
  const fiscalYearId = uuid.parse(form.get("fiscalYearId"));
  const organizationId = uuid.parse(form.get("organizationId"));
  const accountId = uuid.parse(form.get("accountId"));
  const throughMonth = z.union([z.literal(""), z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)]).parse(form.get("throughMonth") ?? "");
  const file = form.get("report");
  if (!(file instanceof File) || !file.size || file.size > 5_000_000 || !/\.csv$/i.test(file.name)) throw new Error("Choose an Argos YTD Detail CSV under 5 MB.");
  const supabase = await getSupabaseServerClient();
  const data = await getContractsData();
  const year = data.fiscalYearOptions.find((item) => item.id === fiscalYearId);
  const organization = data.organizationOptions.find((item) => item.id === organizationId && (!item.fiscalYearId || item.fiscalYearId === fiscalYearId));
  const account = data.accountCodeOptions.find((item) => item.id === accountId && !item.isRevenue);
  if (!year?.startDate || !year.endDate || !organization || !account || (throughMonth && (throughMonth < year.startDate.slice(0, 7) || throughMonth > year.endDate.slice(0,7)))) {
    throw new Error("Select an accessible fiscal year, expense account, and organization. If you choose a cutoff, it must be in the fiscal year.");
  }
  const { lines, invalidRows } = readHiringArgosYtd(await file.text(), { fiscalYear: year.name, organization: organization.orgCode, account: account.code });

  const linked = new Map<string, { status: string; posted_date: string | null; posted_amount: number | string | null; encumbered_amount: number | string | null }>();
  for (let offset = 0; ; offset += 500) {
    const { data: page, error } = await supabase.from("purchases").select("id,status,posted_date,posted_amount,encumbered_amount")
      .eq("request_type", "contract_payment").eq("fiscal_year_id", fiscalYearId).eq("organization_id", organizationId).eq("banner_account_code_id", accountId)
      .order("id").range(offset, offset + 499);
    if (error) throw new Error(error.message);
    for (const row of page ?? []) linked.set(row.id, row);
    if ((page?.length ?? 0) < 500) break;
  }
  const contracts = new Map(data.contracts.filter((item) => item.fiscalYearId === fiscalYearId).map((item) => [item.id, item]));
  const payments: HiringBannerCandidate[] = [];
  for (const row of [...data.installments, ...data.unionContributions]) {
    const contract = contracts.get(row.contractId);
    const purchase = row.purchaseId ? linked.get(row.purchaseId) : null;
    if (!contract || !purchase) continue;
    const isInstallment = "installmentNumber" in row;
    const kind = isInstallment ? "installment" : "union";
    const payroll = isInstallment && row.paymentChannel === "payroll";
    const label = isInstallment ? `${contract.contractorName} · ${payroll ? "Paycheck" : "Installment"} ${row.installmentNumber}` : `${row.fundName} · ${contract.contractorName}`;
    const terminated = contract.engagementStatus === "terminated";
    payments.push({ key: `${kind}:${row.id}`, id: row.id, kind, label: `${label} · ${contract.projectName}${terminated ? " · Terminated (historical payment only)" : ""}`,
      names: isInstallment ? [contract.contractorName] : [row.fundName, contract.contractorName], vendor: isInstallment ? contract.contractorEmployeeId : row.vendorNumber,
      scheduledOn: row.dueDate, cents: cents(isInstallment ? row.installmentAmount : row.amount),
      status: terminated && isInstallment && row.status === "cancelled" ? "planned" : terminated && !isInstallment ? "cancelled" : row.status,
      terminated, history: isInstallment ? row.bannerHistory?.map(({ amount, ...entry }) => ({ ...entry, cents: cents(amount) })) : undefined,
      bannerDate: row.bannerPostedOn, bannerDocument: row.bannerDocumentNumber,
      postedDate: purchase.status === "posted" ? purchase.posted_date : null, postedCents: purchase.status === "posted" ? cents(purchase.posted_amount) : 0,
      encCents: purchase.status === "encumbered" ? cents(purchase.encumbered_amount) : 0, payroll });
  }
  const enriched = applyHiringPostingEvidence(lines,payments);
  const reviewed = reviewHiringBannerLines(enriched, payments)
    .filter((row) => !throughMonth || (row.postingDate ?? row.date).slice(0,7) <= throughMonth)
    .sort((a, b) => (b.postingDate ?? b.date).localeCompare(a.postingDate ?? a.date) || a.row - b.row);
  const months = summarizeHiringBannerMonths(enriched, payments, throughMonth);
  return { supabase, fiscalYearId, organizationId, accountId, review: { rows: reviewed, payments: payments.map(({ key, kind, id, label, scheduledOn, status, bannerDate, bannerDocument, postedDate, postedCents, history, cents, payroll, terminated }) => (
    { key, kind, id, label, scheduledOn, status, bannerDate, bannerDocument, postedDate, postedCents, history, cents, payroll, terminated }
  )), invalidRows, months, throughMonth,
    bannerCents: months.reduce((total, row) => total + row.bannerCents, 0),
    appCents: months.reduce((total, row) => total + row.appCents, 0) } };
}

export async function previewHiringBannerYtd(form: FormData) {
  try { return { ok: true as const, review: (await readReview(form)).review }; }
  catch (error) { return { ok: false as const, message: getErrorMessage(error, "Could not compare the Banner detail.") }; }
}

export async function recordHiringBannerYtdMatch(form: FormData) {
  try {
    const { review, supabase, fiscalYearId, organizationId, accountId } = await readReview(form);
    const line = review.rows.find((row) => row.row === Number(form.get("row")));
    const key = String(form.get("paymentKey") ?? "");
    const payment = review.payments.find((item) => item.key === key);
    const groupRows = form.getAll("groupRow").map(Number);
    const override = form.get("activityDateRow");
    const activityDateRow = override === null ? undefined : z.coerce.number().int().positive().parse(override);
    const group = groupRows.map((id) => review.rows.find((row) => row.row === id)).filter((row) => row !== undefined);
    const eligibleGroup = groupRows.length === 3 && hiringReissueCandidates(group, review.rows, review.payments, activityDateRow, review.throughMonth).some((candidate) => candidate.key === key);
    if (!payment || (groupRows.length ? !eligibleGroup : activityDateRow !== undefined || !line?.choiceKeys.includes(key))) throw new Error("This match is no longer available. Compare the report again.");
    if (payment.kind === "installment") {
      const entries = groupRows.length ? prepareHiringReissue(group,review.rows,activityDateRow,review.throughMonth).lines : [{ ...line!, postingDate: line!.date }];
      entries.sort((a,b) => a.postingDate.localeCompare(b.postingDate) || a.row - b.row);
      const { error } = await supabase.rpc("record_hiring_banner_installment_with_evidence", {
        p_installment_id: payment.id, p_fiscal_year_id: fiscalYearId, p_organization_id: organizationId, p_account_code_id: accountId,
        p_lines: entries.map((row) => ({ document: row.document, posting_date: row.postingDate, amount: row.cents / 100,
          transaction_date: row.date, activity_date: row.activityDate ?? null }))
      });
      if (error) throw new Error(error.message);
      for (const path of ["/contracts", "/", "/overview", "/institutional-budget", "/institutional-budget/month-end", "/variance"]) revalidatePath(path);
      revalidatePath("/projects/[projectId]", "page");
      return { ok: true as const, message: groupRows.length ? "Matched check, credit, and reissue to one installment. No payment was sent." : `Matched ${line!.document} to the installment. No payment was sent.` };
    }
    const posting = new FormData();
    posting.set("contributionId", payment.id);
    posting.set("status", "check_paid");
    posting.set("bannerPostedOn", line!.date);
    posting.set("bannerAmount", (line!.cents / 100).toFixed(2));
    posting.set("bannerDocumentNumber", line!.document);
    const result = await updateUnionContributionStatusAction(emptyState, posting);
    if (!result.ok) throw new Error(result.message || "The match was not recorded.");
    return { ok: true as const, message: `Recorded ${line!.document} using Banner's posting date. No payment was sent.` };
  } catch (error) { return { ok: false as const, message: getErrorMessage(error, "Could not record the match.") }; }
}
