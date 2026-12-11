"use server";

import { revalidatePath } from "next/cache";
import { getSupabaseServerClient } from "@/lib/supabase-server";
import { bannerRuleRelievesEncumbrance } from "@/lib/banner-rule-class";
import { getBannerExpenseReference } from "@/lib/banner-expense-reference";
import { parseArgosEncControlCsv, parseArgosPostingEvidence, parseArgosYtdControlCsv, parseBannerFinanceEncWorkbook } from "@/lib/banner-reconciliation-files";
import { canonicalBannerSourceKey, findLegacyBannerPostings, hasBannerEncAdjustmentEvidence, isLegacyBannerPosting } from "@/lib/banner-import-preflight";
import { bannerAmountsMatch, resolveBannerReconciliationControls } from "@/lib/banner-reconciliation-controls";
import { type ActionState, emptyState, ok, err, getErrorMessage, parseMoney } from "@/lib/action-helpers";
import { parseDateInput, ensurePurchasePmOrAdminAccess, syncInstitutionalBudget, ensureOrganizationPmOrAdminAccess } from "@/app/procurement/actions/_shared";

export async function addPurchaseInvoiceTransactionAction(
  prevState: ActionState = emptyState,
  formData: FormData
): Promise<ActionState> {
  void prevState;
  try {
    const supabase = await getSupabaseServerClient();
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) return err("You must be signed in.");

    const purchaseId = String(formData.get("purchaseId") ?? "").trim();
    const purchaseAllocationId = String(formData.get("purchaseAllocationId") ?? "").trim();
    const documentNumber = String(formData.get("documentNumber") ?? "").trim().toUpperCase();
    const transactionDate = parseDateInput(formData.get("transactionDate"));
    const description = String(formData.get("description") ?? "").trim();
    const transactionType = String(formData.get("transactionType") ?? "debit").trim();
    const ruleClassCode = String(formData.get("ruleClassCode") ?? "").trim().toUpperCase().slice(0, 40) || null;
    const relievesEncumbrance = formData.get("relievesEncumbrance") === "true" && bannerRuleRelievesEncumbrance(ruleClassCode);
    const enteredAmount = Math.abs(parseMoney(formData.get("amount")));

    if (!purchaseId) return err("PO is required.");
    if (!purchaseAllocationId) return err("Choose the allocation this line posts against.");
    if (!documentNumber) return err("Invoice or credit document number is required.");
    if (!transactionDate) return err("Transaction date is required.");
    if (enteredAmount === 0) return err("Amount must be greater than zero.");
    if (transactionType !== "debit" && transactionType !== "credit") return err("Choose debit or credit.");

    await ensurePurchasePmOrAdminAccess(supabase, user.id, purchaseId);
    const { data: purchase, error: purchaseError } = await supabase
      .from("purchases")
      .select("id, request_type, procurement_status, project_id")
      .eq("id", purchaseId)
      .single();
    if (purchaseError || !purchase) return err("PO not found.");
    if (purchase.request_type !== "requisition") return err("Invoice lines are available only for requisition POs.");
    if (purchase.procurement_status === "cancelled") return err("Reopen this PO before adding a financial line.");

    const { data: allocation, error: allocationError } = await supabase
      .from("purchase_allocations")
      .select("id, purchase_id")
      .eq("id", purchaseAllocationId)
      .eq("purchase_id", purchaseId)
      .single();
    if (allocationError || !allocation) return err("That allocation does not belong to this PO.");

    const signedAmount = transactionType === "credit" ? -enteredAmount : enteredAmount;
    const { error } = await supabase.from("purchase_invoice_transactions").insert({
      purchase_id: purchaseId,
      purchase_allocation_id: purchaseAllocationId,
      document_number: documentNumber,
      transaction_date: transactionDate,
      description: description || null,
      amount: signedAmount,
      rule_class_code: ruleClassCode,
      relieves_encumbrance: relievesEncumbrance,
      created_by_user_id: user.id
    });
    if (error) return err(error.message);

    const institutionalSyncError = await syncInstitutionalBudget(supabase, purchaseId, user.id);
    if (institutionalSyncError) return institutionalSyncError;

    revalidatePath("/procurement");
    revalidatePath("/requests");
    revalidatePath("/");
    if (purchase.project_id) revalidatePath(`/projects/${purchase.project_id as string}`);
    return ok(`${transactionType === "credit" ? "Credit" : "Invoice line"} added.`);
  } catch (error) {
    return err(getErrorMessage(error, "Could not add the invoice line."));
  }
}

type ImportedInvoiceTransaction = {
  sourceLineKey: string;
  purchaseAllocationId: string;
  documentNumber: string;
  transactionDate: string;
  description?: string;
  amount: number;
  ruleClassCode: string | null;
  relievesEncumbrance: boolean;
  bannerEncEvidence?: boolean;
};

async function existingBannerSourceKeys(
  supabase: Awaited<ReturnType<typeof getSupabaseServerClient>>,
  rows: ImportedInvoiceTransaction[]
) {
  const found = new Set<string>();
  const documents = [...new Set(rows.map((row) => row.documentNumber))];
  const wanted = new Set(rows.map((row) => row.sourceLineKey));
  for (let index = 0; index < documents.length; index += 25) {
    // Look up by document rather than raw key so legacy numeric formatting is visible.
    const pageSize = 500;
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await supabase.from("purchase_invoice_transactions")
        .select("source_line_key")
        .in("document_number", documents.slice(index, index + 25))
        .not("source_line_key", "is", null)
        .order("id")
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      for (const row of data ?? []) {
        if (!row.source_line_key) continue;
        const key = canonicalBannerSourceKey(row.source_line_key);
        if (wanted.has(key)) found.add(key);
      }
      if ((data?.length ?? 0) < pageSize) break;
    }
  }
  return found;
}

export async function importPurchaseInvoiceTransactionsAction(
  prevState: ActionState = emptyState,
  formData: FormData
): Promise<ActionState> {
  void prevState;
  try {
    const supabase = await getSupabaseServerClient();
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) return err("You must be signed in.");

    const purchaseId = String(formData.get("purchaseId") ?? "").trim();
    const rowsJson = String(formData.get("rowsJson") ?? "").trim();
    if (!purchaseId) return err("PO is required.");
    if (!rowsJson) return err("Choose at least one CSV line to import.");

    let rawRows: unknown;
    try {
      rawRows = JSON.parse(rowsJson);
    } catch {
      return err("The selected CSV lines could not be read.");
    }
    if (!Array.isArray(rawRows) || rawRows.length === 0) return err("Choose at least one CSV line to import.");
    if (rawRows.length > 2000) return err("Import no more than 2,000 lines at once.");

    await ensurePurchasePmOrAdminAccess(supabase, user.id, purchaseId);
    const { data: purchase, error: purchaseError } = await supabase
      .from("purchases")
      .select("id, request_type, procurement_status, project_id")
      .eq("id", purchaseId)
      .single();
    if (purchaseError || !purchase) return err("PO not found.");
    if (purchase.request_type !== "requisition") return err("Invoice lines are available only for requisition POs.");
    if (purchase.procurement_status === "cancelled") return err("Reopen this PO before importing financial lines.");

    const rows: ImportedInvoiceTransaction[] = [];
    for (const rawRow of rawRows) {
      if (!rawRow || typeof rawRow !== "object") return err("One of the selected CSV lines is invalid.");
      const candidate = rawRow as Record<string, unknown>;
      const sourceLineKey = canonicalBannerSourceKey(String(candidate.sourceLineKey ?? "").trim().slice(0, 1500));
      const purchaseAllocationId = String(candidate.purchaseAllocationId ?? "").trim();
      const documentNumber = String(candidate.documentNumber ?? "").trim().toUpperCase();
      const transactionDate = parseDateInput(String(candidate.transactionDate ?? ""));
      const description = String(candidate.description ?? "").trim();
      const amount = Number(candidate.amount);
      const ruleClassCode = String(candidate.ruleClassCode ?? "").trim().toUpperCase().slice(0, 40) || null;
      const relievesEncumbrance = candidate.relievesEncumbrance !== false && bannerRuleRelievesEncumbrance(ruleClassCode);
      if (!sourceLineKey || !purchaseAllocationId || !documentNumber || !transactionDate || !Number.isFinite(amount) || amount === 0) {
        return err("Every selected CSV line needs a document number, date, amount, and budget allocation.");
      }
      rows.push({
        sourceLineKey,
        purchaseAllocationId,
        documentNumber,
        transactionDate,
        description: description || undefined,
        amount: Math.round(amount * 100) / 100,
        ruleClassCode,
        relievesEncumbrance
      });
    }

    const allocationIds = [...new Set(rows.map((row) => row.purchaseAllocationId))];
    const { data: allocations, error: allocationsError } = await supabase
      .from("purchase_allocations")
      .select("id")
      .eq("purchase_id", purchaseId)
      .in("id", allocationIds);
    if (allocationsError) return err(allocationsError.message);
    if ((allocations ?? []).length !== allocationIds.length) return err("One or more selected allocations do not belong to this PO.");

    const existingKeys = await existingBannerSourceKeys(supabase, rows);

    const newRows = rows.filter((row) => !existingKeys.has(row.sourceLineKey));
    let importedCount = 0;
    let duplicateCount = rows.length - newRows.length;
    for (const row of newRows) {
      const { error } = await supabase.from("purchase_invoice_transactions").insert({
        purchase_id: purchaseId,
        purchase_allocation_id: row.purchaseAllocationId,
        document_number: row.documentNumber,
        transaction_date: row.transactionDate,
        description: row.description ?? null,
        amount: row.amount,
        source_line_key: row.sourceLineKey,
        rule_class_code: row.ruleClassCode,
        relieves_encumbrance: row.relievesEncumbrance,
        created_by_user_id: user.id
      });
      if (error?.code === "23505") {
        duplicateCount += 1;
        continue;
      }
      if (error) return err(`Imported ${importedCount} line${importedCount === 1 ? "" : "s"}, then stopped: ${error.message}`);
      importedCount += 1;
    }

    if (importedCount > 0) {
      const institutionalSyncError = await syncInstitutionalBudget(supabase, purchaseId, user.id);
      if (institutionalSyncError) return institutionalSyncError;
    }

    revalidatePath("/procurement");
    revalidatePath("/requests");
    revalidatePath("/");
    if (purchase.project_id) revalidatePath(`/projects/${purchase.project_id as string}`);
    const duplicateMessage = duplicateCount > 0
      ? ` ${duplicateCount} duplicate line${duplicateCount === 1 ? " was" : "s were"} already present and skipped.`
      : "";
    return ok(`${importedCount} CSV line${importedCount === 1 ? "" : "s"} imported.${duplicateMessage}`);
  } catch (error) {
    return err(getErrorMessage(error, "Could not import the invoice CSV lines."));
  }
}

type ReconciledBannerTransaction = ImportedInvoiceTransaction & {
  purchaseId: string;
};

async function matchesBannerFiscalYear(supabase: Awaited<ReturnType<typeof getSupabaseServerClient>>, id: string, bannerYear: string) {
  const { data, error } = await supabase.from("fiscal_years").select("name, end_date").eq("id", id).maybeSingle();
  if (error || !data) return false;
  const normalize = (value: string) => value.trim().toUpperCase().replace(/^FY\s*/, "");
  const endYear = data.end_date?.slice(0, 4) ?? "";
  const allowed = [normalize(data.name ?? ""), endYear, endYear.slice(-2)].filter(Boolean);
  return allowed.includes(normalize(bannerYear));
}

export async function importBannerAccountReconciliationAction(
  prevState: ActionState = emptyState,
  formData: FormData
): Promise<ActionState> {
  void prevState;
  try {
    const supabase = await getSupabaseServerClient();
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) return err("You must be signed in.");
    const fiscalYearId = String(formData.get("fiscalYearId") ?? "").trim();
    if (!fiscalYearId) return err("Choose a fiscal year.");
    const rowsJson = String(formData.get("rowsJson") ?? "").trim();
    if (!rowsJson) return err("Choose at least one Banner line to keep.");

    let rawRows: unknown;
    try {
      rawRows = JSON.parse(rowsJson);
    } catch {
      return err("The reviewed Banner lines could not be read.");
    }
    if (!Array.isArray(rawRows) || rawRows.length === 0) return err("Choose at least one Banner line to keep.");
    if (rawRows.length > 2000) return err("Import no more than 2,000 lines at once.");

    const rows: ReconciledBannerTransaction[] = [];
    for (const rawRow of rawRows) {
      if (!rawRow || typeof rawRow !== "object") return err("One of the reviewed Banner lines is invalid.");
      const candidate = rawRow as Record<string, unknown>;
      const purchaseId = String(candidate.purchaseId ?? "").trim();
      const purchaseAllocationId = String(candidate.purchaseAllocationId ?? "").trim();
      const sourceLineKey = canonicalBannerSourceKey(String(candidate.sourceLineKey ?? "").trim().slice(0, 1500));
      const documentNumber = String(candidate.documentNumber ?? "").trim().toUpperCase();
      const transactionDate = parseDateInput(String(candidate.transactionDate ?? ""));
      const description = String(candidate.description ?? "").trim();
      const amount = Number(candidate.amount);
      const ruleClassCode = String(candidate.ruleClassCode ?? "").trim().toUpperCase().slice(0, 40) || null;
      const relievesEncumbrance = candidate.relievesEncumbrance !== false && bannerRuleRelievesEncumbrance(ruleClassCode);
      if (!purchaseId || !purchaseAllocationId || !sourceLineKey || !documentNumber || !transactionDate || !Number.isFinite(amount) || amount === 0) {
        return err("Every kept line needs a matching PO, document number, date, amount, and allocation.");
      }
      const expenseReference = getBannerExpenseReference({ documentNumber, description });
      if (expenseReference) return err(`${expenseReference} belongs in Credit Cards, not in a PO import. Refresh reconciliation and review the files again.`);
      rows.push({
        purchaseId,
        purchaseAllocationId,
        sourceLineKey,
        documentNumber,
        transactionDate,
        description: description || undefined,
        amount: Math.round(amount * 100) / 100,
        ruleClassCode,
        relievesEncumbrance,
        bannerEncEvidence: candidate.bannerEncEvidence === true
      });
    }

    const scopes = new Map(rows.map((row) => {
      const [prefix, year, org, , account] = row.sourceLineKey.split("|");
      return [JSON.stringify([prefix, year, org, account]), { prefix, year, org, account }] as const;
    }));
    const scope = scopes.values().next().value;
    if (scopes.size !== 1 || !scope?.org || !scope.account || scope.prefix !== "banner" ||
        !await matchesBannerFiscalYear(supabase, fiscalYearId, scope.year ?? "")) {
      return err("Import one organization and account at a time, for the selected fiscal year.");
    }

    if (rows.some((row) => row.bannerEncEvidence)) {
      const ytdFile = formData.get("ytdEvidenceFile");
      const encFile = formData.get("encEvidenceFile");
      if (!(ytdFile instanceof File) || !(encFile instanceof File)) return err("Attach both financial reports to verify the ENC adjustment.");
      const ytdText = await ytdFile.text();
      const ytd = parseArgosYtdControlCsv(ytdText);
      const enc = parseBannerFinanceEncWorkbook(await encFile.arrayBuffer());
      if ([ytd, enc].some((report) => report.organizationCode !== scope.org || report.accountCode !== scope.account || report.fiscalYear !== scope.year)) {
        return err("The ENC evidence must match the import's organization, account and fiscal year.");
      }
      const postings = parseArgosPostingEvidence(ytdText);
      for (const row of rows.filter((entry) => entry.bannerEncEvidence)) {
        if (!hasBannerEncAdjustmentEvidence(row, postings, enc.rows)) {
          return err(`${row.documentNumber} does not have a unique matching adjustment in the Banner ENC workbook.`);
        }
        row.relievesEncumbrance = true;
      }
    }

    const purchaseIds = [...new Set(rows.map((row) => row.purchaseId))];
    for (const purchaseId of purchaseIds) await ensurePurchasePmOrAdminAccess(supabase, user.id, purchaseId);
    const { data: purchases, error: purchasesError } = await supabase
      .from("purchases")
      .select("id, request_type, procurement_status, project_id")
      .eq("fiscal_year_id", fiscalYearId)
      .in("id", purchaseIds);
    if (purchasesError) return err(purchasesError.message);
    if ((purchases ?? []).length !== purchaseIds.length) return err("One or more selected POs are unavailable.");
    for (const purchase of purchases ?? []) {
      if (purchase.request_type !== "requisition") return err("Banner account lines can only be assigned to requisition POs.");
      if (String(purchase.procurement_status) === "cancelled") return err("A selected PO is cancelled. Reopen it before importing Banner activity.");
    }

    const allocationIds = [...new Set(rows.map((row) => row.purchaseAllocationId))];
    const { data: allocations, error: allocationsError } = await supabase
      .from("purchase_allocations")
      .select("id, purchase_id, account_codes(code), organizations(org_code)")
      .in("id", allocationIds);
    if (allocationsError) return err(allocationsError.message);
    if ((allocations ?? []).some((allocation) => allocation.account_codes?.code?.toUpperCase() !== scope.account ||
        allocation.organizations?.org_code?.toUpperCase() !== scope.org)) {
      return err("One or more selected PO allocations belong to a different Banner organization or account.");
    }
    const allocationPurchase = new Map((allocations ?? []).map((allocation) => [allocation.id as string, allocation.purchase_id as string]));
    if (allocationPurchase.size !== allocationIds.length || rows.some((row) => allocationPurchase.get(row.purchaseAllocationId) !== row.purchaseId)) {
      return err("One or more selected allocations do not belong to the chosen PO.");
    }

    const existingKeys = await existingBannerSourceKeys(supabase, rows);

    const pending = rows.filter((entry) => !existingKeys.has(entry.sourceLineKey));
    const documents = [...new Set(pending.map((entry) => entry.documentNumber))];
    for (let index = 0; index < documents.length; index += 25) {
      const { data: existing, error: legacyError } = await supabase
        .from("purchase_invoice_transactions")
        .select("source_line_key, document_number, transaction_date, amount, rule_class_code, purchases!inner(fiscal_year_id), purchase_allocations!inner(account_codes!inner(code), organizations!inner(org_code))")
        .in("document_number", documents.slice(index, index + 25))
        .eq("purchases.fiscal_year_id", fiscalYearId)
        .eq("purchase_allocations.account_codes.code", scope.account)
        .eq("purchase_allocations.organizations.org_code", scope.org)
        .is("voided_at", null);
      if (legacyError) return err(legacyError.message);
      const legacy = (existing ?? []).filter((line) => isLegacyBannerPosting(line.source_line_key)).map((line) => ({
        documentNumber: line.document_number,
        transactionDate: line.transaction_date,
        amount: Number(line.amount),
        ruleClassCode: line.rule_class_code
      }));
      const conflict = pending.find((line) => findLegacyBannerPostings(legacy, line).length > 0);
      if (conflict) return err(`${conflict.documentNumber} may already be posted without an import reference. Verify the existing PO before importing. No lines were imported.`);
    }

    let importedCount = 0;
    let duplicateCount = rows.filter((row) => existingKeys.has(row.sourceLineKey)).length;
    const affectedPurchaseIds = new Set<string>();
    for (const row of rows.filter((entry) => !existingKeys.has(entry.sourceLineKey))) {
      const { error } = await supabase.from("purchase_invoice_transactions").insert({
        purchase_id: row.purchaseId,
        purchase_allocation_id: row.purchaseAllocationId,
        document_number: row.documentNumber,
        transaction_date: row.transactionDate,
        description: row.description ?? null,
        amount: row.amount,
        source_line_key: row.sourceLineKey,
        rule_class_code: row.ruleClassCode,
        relieves_encumbrance: row.relievesEncumbrance,
        ...(row.bannerEncEvidence ? { banner_enc_evidence: true } : {}),
        created_by_user_id: user.id
      });
      if (error?.code === "23505") {
        duplicateCount += 1;
        continue;
      }
      if (error) return err(`Imported ${importedCount} line${importedCount === 1 ? "" : "s"}, then stopped: ${error.message}`);
      importedCount += 1;
      affectedPurchaseIds.add(row.purchaseId);
    }

    for (const purchaseId of affectedPurchaseIds) {
      const institutionalSyncError = await syncInstitutionalBudget(supabase, purchaseId, user.id);
      if (institutionalSyncError) return institutionalSyncError;
    }
    revalidatePath("/procurement");
    revalidatePath("/requests");
    revalidatePath("/");
    for (const purchase of purchases ?? []) if (purchase.project_id) revalidatePath(`/projects/${purchase.project_id as string}`);
    const duplicateMessage = duplicateCount > 0
      ? ` ${duplicateCount} duplicate line${duplicateCount === 1 ? " was" : "s were"} already imported and skipped.`
      : "";
    return ok(`${importedCount} Banner line${importedCount === 1 ? "" : "s"} assigned to POs.${duplicateMessage}`);
  } catch (error) {
    return err(getErrorMessage(error, "Could not reconcile the Banner account lines."));
  }
}

async function resolveBannerOrganization(
  supabase: Awaited<ReturnType<typeof getSupabaseServerClient>>, fiscalYearId: string, organizationCode: string
) {
  const { data, error } = await supabase.from("organizations").select("id").eq("org_code", organizationCode)
    .eq("active", true).is("superseded_by_organization_id", null).single();
  if (error || !data) throw new Error(`Active organization ${organizationCode} was not found.`);
  await ensureOrganizationPmOrAdminAccess(data.id, fiscalYearId);
  return data;
}

async function readBannerAccountBalances(
  supabase: Awaited<ReturnType<typeof getSupabaseServerClient>>, fiscalYearId: string, organizationCode: string, accountCode: string
) {
  const { data, error } = await supabase.from("v_actuals_by_banner_code")
    .select("posted_total, enc_total")
    .eq("fiscal_year_id", fiscalYearId).eq("org_code", organizationCode).eq("banner_account_code", accountCode);
  if (error) throw new Error(error.message);
  const sum = (key: "posted_total" | "enc_total") => (data ?? []).reduce((total, row) => total + Math.round(Number(row[key] ?? 0) * 100), 0) / 100;
  return { ytd: sum("posted_total"), enc: sum("enc_total") };
}

async function verifyBannerReconciliationPeriod(
  supabase: Awaited<ReturnType<typeof getSupabaseServerClient>>, fiscalYearId: string, reportFiscalYear: string, manualAsOfDate: string
) {
  if (reportFiscalYear && !await matchesBannerFiscalYear(supabase, fiscalYearId, reportFiscalYear)) {
    throw new Error("The reports are for a different fiscal year than the one selected.");
  }
  if (manualAsOfDate) {
    const { data: year, error } = await supabase.from("fiscal_years").select("start_date, end_date").eq("id", fiscalYearId).single();
    if (error || !year?.start_date || !year.end_date || manualAsOfDate < year.start_date || manualAsOfDate > year.end_date) {
      throw new Error("The confirmed as-of date must fall within the selected fiscal year.");
    }
  }
}

async function resolveBannerAccount(supabase: Awaited<ReturnType<typeof getSupabaseServerClient>>, accountCode: string) {
  const { data, error } = await supabase.from("account_codes").select("id").eq("code", accountCode).single();
  if (error || !data) throw new Error(`Banner account ${accountCode} was not found.`);
  return data;
}

export async function previewBannerReconciliationBalancesAction(
  fiscalYearId: string, organizationCode: string, accountCode: string, reportFiscalYear: string, manualAsOfDate: string
) {
  if (!fiscalYearId || !/^[A-Z0-9]+$/.test(organizationCode) || !/^[A-Z0-9]+$/.test(accountCode)) {
    return { ok: false as const, message: "Choose a valid fiscal year, Banner organization and account." };
  }
  try {
    const supabase = await getSupabaseServerClient();
    await resolveBannerOrganization(supabase, fiscalYearId, organizationCode);
    await Promise.all([
      verifyBannerReconciliationPeriod(supabase, fiscalYearId, reportFiscalYear, manualAsOfDate),
      resolveBannerAccount(supabase, accountCode)
    ]);
    return { ok: true as const, ...await readBannerAccountBalances(supabase, fiscalYearId, organizationCode, accountCode) };
  } catch (error) {
    return { ok: false as const, message: getErrorMessage(error, "Could not check the app’s current balances.") };
  }
}

export async function finalizeBannerReconciliationAction(
  prevState: ActionState = emptyState,
  formData: FormData
): Promise<ActionState> {
  void prevState;
  try {
    const supabase = await getSupabaseServerClient();
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) return err("You must be signed in.");
    const fiscalYearId = String(formData.get("fiscalYearId") ?? "").trim();
    if (!fiscalYearId) return err("Choose a fiscal year.");
    const file = (name: string) => {
      const value = formData.get(name);
      return value instanceof File && value.size > 0 ? value : null;
    };
    const ytdFile = file("ytdFile");
    const encControlFile = file("encControlFile");
    const encDetailFile = file("encDetailFile");
    if ([ytdFile, encControlFile, encDetailFile].some((source) => source && source.size > 8_000_000)) {
      return err("Each reconciliation file must be 8 MB or smaller.");
    }

    const [ytd, encControl, encDetail] = await Promise.all([
      ytdFile ? ytdFile.text().then(parseArgosYtdControlCsv) : null,
      encControlFile ? encControlFile.text().then(parseArgosEncControlCsv) : null,
      encDetailFile ? encDetailFile.arrayBuffer().then(parseBannerFinanceEncWorkbook) : null
    ]);
    const controls = resolveBannerReconciliationControls({
      ytd, encControl, encDetail,
      zeroYtd: formData.get("zeroYtd") === "true",
      zeroEnc: formData.get("zeroEnc") === "true",
      organizationCode: String(formData.get("organizationCode") ?? ""),
      accountCode: String(formData.get("accountCode") ?? ""),
      asOfDate: String(formData.get("asOfDate") ?? "")
    });
    if (!controls.ok) return err(controls.error);
    const { organizationCode, accountCode, asOfDate } = controls;
    const organization = await resolveBannerOrganization(supabase, fiscalYearId, organizationCode);
    await verifyBannerReconciliationPeriod(supabase, fiscalYearId, controls.fiscalYear, encDetail ? "" : asOfDate);
    const account = await resolveBannerAccount(supabase, accountCode);
    const { ytd: appYtd, enc: appEnc } = await readBannerAccountBalances(supabase, fiscalYearId, organizationCode, accountCode);
    const differences: string[] = [];
    if (!bannerAmountsMatch(appYtd, controls.expectedYtd)) differences.push(`YTD: app ${appYtd.toFixed(2)} vs Banner ${controls.expectedYtd.toFixed(2)}`);
    if (!bannerAmountsMatch(appEnc, controls.expectedEnc)) differences.push(`ENC: app ${appEnc.toFixed(2)} vs Banner ${controls.expectedEnc.toFixed(2)}`);
    if (differences.length > 0) {
      return err(`The account cannot be marked reconciled. ${differences.join(". ")}. Review the exception documents and try again.`);
    }

    const { error: saveError } = await supabase
      .from("banner_reconciliation_periods")
      .upsert({
        fiscal_year_id: fiscalYearId,
        organization_id: organization.id as string,
        account_code_id: account.id as string,
        as_of_date: asOfDate,
        ytd_control_total: controls.expectedYtd,
        enc_control_total: controls.expectedEnc,
        enc_detail_total: controls.encDetailTotal,
        app_ytd_total: appYtd,
        app_enc_total: appEnc,
        ytd_source_filename: ytdFile?.name.slice(0, 255) ?? null,
        enc_control_filename: encControlFile?.name.slice(0, 255) ?? null,
        enc_detail_filename: encDetailFile?.name.slice(0, 255) ?? null,
        status: "reconciled",
        notes: [
          ytd ? `${ytd.rowCount} YTD detail lines.` : "YTD $0.00 manually confirmed in Banner; no YTD report.",
          encDetail ? `${encDetail.rows.length} ENC detail lines across ${encDetail.documents.length} documents.` : "",
          controls.zeroEnc ? `ENC $0.00 manually confirmed in Banner; missing ${[!encControl && "Argos ENC control", !encDetail && "Banner Finance ENC detail"].filter(Boolean).join(" and ")}.` : ""
        ].filter(Boolean).join(" "),
        created_by_user_id: user.id,
        updated_at: new Date().toISOString()
      }, { onConflict: "fiscal_year_id,organization_id,account_code_id,as_of_date" });
    if (saveError) return err(saveError.message);
    revalidatePath("/procurement");
    revalidatePath("/overview");
    return ok(`${organizationCode} ${accountCode} reconciled through ${asOfDate}. YTD ${appYtd.toFixed(2)} and ENC ${appEnc.toFixed(2)} both match Banner.`);
  } catch (error) {
    return err(getErrorMessage(error, "Could not finish the Banner reconciliation."));
  }
}

export async function voidPurchaseInvoiceTransactionAction(
  prevState: ActionState = emptyState,
  formData: FormData
): Promise<ActionState> {
  void prevState;
  try {
    const supabase = await getSupabaseServerClient();
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) return err("You must be signed in.");

    const id = String(formData.get("id") ?? "").trim();
    if (!id) return err("Invoice line is required.");
    const { data: transaction, error: transactionError } = await supabase
      .from("purchase_invoice_transactions")
      .select("id, purchase_id, voided_at, purchases(project_id)")
      .eq("id", id)
      .single();
    if (transactionError || !transaction) return err("Invoice line not found.");
    if (transaction.voided_at) return err("That line is already voided.");
    const purchaseId = transaction.purchase_id as string;
    await ensurePurchasePmOrAdminAccess(supabase, user.id, purchaseId);

    const { error } = await supabase
      .from("purchase_invoice_transactions")
      .update({ voided_at: new Date().toISOString(), voided_by_user_id: user.id })
      .eq("id", id)
      .is("voided_at", null);
    if (error) return err(error.message);

    const institutionalSyncError = await syncInstitutionalBudget(supabase, purchaseId, user.id);
    if (institutionalSyncError) return institutionalSyncError;

    const purchaseJoin = Array.isArray(transaction.purchases) ? transaction.purchases[0] : transaction.purchases;
    revalidatePath("/procurement");
    revalidatePath("/requests");
    revalidatePath("/");
    if (purchaseJoin?.project_id) revalidatePath(`/projects/${purchaseJoin.project_id as string}`);
    return ok("Invoice line voided. The PO totals were recalculated.");
  } catch (error) {
    return err(getErrorMessage(error, "Could not void the invoice line."));
  }
}
