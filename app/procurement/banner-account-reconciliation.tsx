"use client";

import { useActionState, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { SideDrawer } from "@/components/ui/side-drawer";
import { finalizeBannerReconciliationAction, importBannerAccountReconciliationAction } from "@/app/procurement/actions/invoices";
import type { ActionState } from "@/lib/action-helpers";
import { rowsFromBannerCsv, type CsvInvoiceRow } from "@/app/procurement/invoice-csv-import";
import {
  parseArgosEncControlCsv,
  parseArgosYtdControlCsv,
  parseBannerFinanceEncWorkbook,
  splitArgosCsvByAccount,
  type ArgosEncControl,
  type ArgosYtdControl,
  type BannerFinanceEncReport
} from "@/lib/banner-reconciliation-files";
import { formatCurrency } from "@/lib/format";
import { getBannerExpenseReference } from "@/lib/banner-expense-reference";
import { canonicalBannerSourceKey, findLegacyBannerPostings, hasBannerEncAdjustmentEvidence, isLegacyBannerPosting, projectBannerEncumbrance } from "@/lib/banner-import-preflight";
import { bannerOrgDraft, type BannerOrgDraft, type BannerReviewChoices } from "@/lib/banner-review-drafts";
import { buildUnimarketMatcher, parseUnimarketOrderLines } from "@/lib/unimarket-po-suggestions";
import type { BannerImportDuplicate, BannerPoMatchCandidate, BannerReconciliationPeriod } from "@/lib/db";

type ReviewRow = CsvInvoiceRow & { disposition: "keep" | "skip"; purchaseId: string };
const initialState: ActionState = { ok: true, message: "", timestamp: 0 };
const centsEqual = (left: number, right: number) => Math.abs(left - right) <= 0.01;

function poOptionLabel(candidate: BannerPoMatchCandidate): string {
  const detail = candidate.label.slice((candidate.poNumber + " · ").length);
  return `${candidate.poNumber} · Allocation ${formatCurrency(candidate.allocationAmount)} · App YTD ${formatCurrency(candidate.postedAmount)} · App ENC ${formatCurrency(candidate.encumberedAmount)} · ${detail}`;
}

type SharedProps = {
  fiscalYearId: string;
  candidates: BannerPoMatchCandidate[];
  duplicates: BannerImportDuplicate[];
  periods: BannerReconciliationPeriod[];
};
type AccountFiles = {
  ytdFile: File;
  encControlFile: File;
  encDetailFile: File;
  ytdText: string;
  encControl: ArgosEncControl;
  encReport: BannerFinanceEncReport;
};

export function BannerAccountReconciliation(props: SharedProps & { draftUserId: string }) {
  const [mode, setMode] = useState<"account" | "organization" | null>(null);
  return <>
    <button type="button" className="buttonLink" onClick={() => setMode("account")}>Reconcile Banner</button>
    <button type="button" className="buttonLink" onClick={() => setMode("organization")}>Upload by Organization</button>
    {mode ? <SideDrawer open onClose={() => setMode(null)} eyebrow="Account reconciliation"
      title={mode === "organization" ? "Banner Organization Reconciliation" : "Banner Month End Reconciliation"}
      description={mode === "organization" ? "Upload Argos once, then review and close each account separately." : "Import Argos YTD, validate the Banner Finance ENC detail, compare the Argos ENC control, and save a dated reconciliation only when every balance agrees."}
      closeLabel="Close Banner reconciliation">
      {mode === "organization" ? <OrganizationReview key={props.fiscalYearId} {...props} /> : <AccountReview {...props} />}
    </SideDrawer> : null}
  </>;
}

function AccountReview({ fiscalYearId, candidates, duplicates, periods, files, choices, onChoices, unimarketLines }: SharedProps & {
  files?: AccountFiles;
  choices?: BannerReviewChoices;
  onChoices?: (kind: "ytd" | "enc", values: Record<string, string>) => void;
  unimarketLines?: ReturnType<typeof parseUnimarketOrderLines>;
}) {
  const router = useRouter();
  const [rows, setRows] = useState<ReviewRow[]>(() => files ? makeReviewRows(files.ytdText, choices?.ytd) : []);
  const [ytdControl, setYtdControl] = useState<ArgosYtdControl | null>(() => files ? parseArgosYtdControlCsv(files.ytdText) : null);
  const [encControl, setEncControl] = useState<ArgosEncControl | null>(files?.encControl ?? null);
  const [encReport, setEncReport] = useState<BannerFinanceEncReport | null>(files?.encReport ?? null);
  const [accountYtdFile, setAccountYtdFile] = useState<File>();
  const [accountEncFile, setAccountEncFile] = useState<File>();
  const [manualEnc, setManualEnc] = useState<Record<string, string>>(choices?.enc ?? {});
  function setEncAssignments(update: (current: Record<string, string>) => Record<string, string>) {
    const next = update(manualEnc);
    setManualEnc(next);
    onChoices?.("enc", next);
  }
  const [parseError, setParseError] = useState("");
  const [ytdImported, setYtdImported] = useState(false);
  const [importState, importAction, importPending] = useActionState(async (previous: ActionState, form: FormData) => {
    const ytdFile = files?.ytdFile ?? accountYtdFile;
    const encFile = files?.encDetailFile ?? accountEncFile;
    if (ytdFile && encFile) {
      form.set("ytdEvidenceFile", ytdFile);
      form.set("encEvidenceFile", encFile);
    }
    return importBannerAccountReconciliationAction(previous, form);
  }, initialState);
  const [finalState, finalAction, finalPending] = useActionState(async (previous: ActionState, form: FormData) => {
    if (files) {
      form.set("ytdFile", files.ytdFile);
      form.set("encControlFile", files.encControlFile);
      form.set("encDetailFile", files.encDetailFile);
    }
    return finalizeBannerReconciliationAction(previous, form);
  }, initialState);
  const duplicateByKey = useMemo(() => new Map(duplicates.flatMap((item) =>
    item.sourceLineKey ? [[canonicalBannerSourceKey(item.sourceLineKey), item] as const] : []
  )), [duplicates]);

  const reviewedRows = useMemo(() => rows.map((row) => {
    const duplicate = duplicateByKey.get(row.sourceLineKey) ?? null;
    const expenseReference = getBannerExpenseReference(row);
    const expenseLine = expenseReference !== null;
    const options = candidates.filter((candidate) => candidate.accountCode === row.accountCode && candidate.organizationCode === ytdControl?.organizationCode);
    return { row, duplicate, expenseLine, expenseReference, options };
  }), [candidates, duplicateByKey, rows, ytdControl?.organizationCode]);
  const documentGroups = useMemo(() => {
    const groups = new Map<string, typeof reviewedRows>();
    for (const entry of reviewedRows) {
      if (entry.expenseLine) continue;
      groups.set(entry.row.documentNumber, [...(groups.get(entry.row.documentNumber) ?? []), entry]);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [reviewedRows]);
  const unimarketMatcher = useMemo(() => ytdControl && unimarketLines
    ? buildUnimarketMatcher(unimarketLines, candidates, ytdControl)
    : null, [ytdControl, candidates, unimarketLines]);
  const duplicateCount = reviewedRows.filter((entry) => entry.duplicate).length;
  const expenseCount = reviewedRows.filter((entry) => entry.expenseLine && !entry.duplicate).length;
  const readyCount = reviewedRows.filter((entry) => !entry.duplicate && !entry.expenseLine && entry.row.disposition === "keep" && entry.row.purchaseId && entry.row.purchaseAllocationId).length;
  const needsReviewCount = reviewedRows.filter((entry) => !entry.duplicate && !entry.expenseLine && entry.row.disposition === "keep" && (!entry.row.purchaseId || !entry.row.purchaseAllocationId)).length;
  const importRows = reviewedRows.filter((entry) => !entry.duplicate && !entry.expenseLine && entry.row.disposition === "keep" && entry.row.purchaseId && entry.row.purchaseAllocationId).map(({ row }) => {
    const evidence = encReport && hasBannerEncAdjustmentEvidence(row, rows, encReport.rows);
    return { ...row, relievesEncumbrance: row.relievesEncumbrance || Boolean(evidence), bannerEncEvidence: Boolean(evidence) };
  });
  const candidateByAllocation = useMemo(() => new Map(candidates.map((candidate) => [candidate.purchaseAllocationId, candidate])), [candidates]);
  const legacyByLine = useMemo(() => {
    const scopeIds = new Set(candidates.filter((candidate) => candidate.accountCode === ytdControl?.accountCode &&
      candidate.organizationCode === ytdControl?.organizationCode).map((candidate) => candidate.purchaseAllocationId));
    const legacy = duplicates.filter((entry) => isLegacyBannerPosting(entry.sourceLineKey) && scopeIds.has(entry.purchaseAllocationId));
    return new Map(reviewedRows.flatMap(({ row, duplicate, expenseLine }) => {
      if (duplicate || expenseLine) return [];
      const matches = findLegacyBannerPostings(legacy, row);
      return matches.length ? [[row.sourceLineKey, matches] as const] : [];
    }));
  }, [candidates, duplicates, reviewedRows, ytdControl]);
  function poHref(purchaseId: string, poNumber: string) {
    const params = new URLSearchParams({ fiscalYearId, pr_queue: "all", pr_q: poNumber, pr_edit: purchaseId });
    return `/procurement?${params}`;
  }
  const duplicatePurchasesByDocument = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const duplicate of duplicates) {
      if (!duplicate.sourceLineKey) continue;
      const key = duplicate.documentNumber.toUpperCase();
      const current = map.get(key) ?? new Set<string>();
      current.add(duplicate.purchaseId);
      map.set(key, current);
    }
    return map;
  }, [duplicates]);
  const encOptions = useMemo(() => candidates.filter((candidate) => candidate.accountCode === encReport?.accountCode && candidate.organizationCode === encReport?.organizationCode), [candidates, encReport]);
  const encAssignments = useMemo(() => {
    const values: Record<string, string> = {};
    for (const document of encReport?.documents ?? []) {
      const selected = manualEnc[document.documentNumber];
      if (selected !== undefined) {
        if (encOptions.some((candidate) => candidate.purchaseAllocationId === selected)) values[document.documentNumber] = selected;
        continue;
      }
      const exact = encOptions.filter((candidate) => candidate.poNumber.toUpperCase() === document.documentNumber);
      const mapped = encOptions.filter((candidate) => duplicatePurchasesByDocument.get(document.documentNumber)?.has(candidate.purchaseId));
      const current = new Set(reviewedRows.filter((entry) => entry.row.documentNumber === document.documentNumber && !entry.expenseLine && !entry.duplicate)
        .map((entry) => entry.row.purchaseAllocationId));
      const combined = new Set([...current, ...mapped.map((candidate) => candidate.purchaseAllocationId)]);
      const match = exact.length === 1 ? exact[0] : combined.size === 1
        ? encOptions.find((candidate) => combined.has(candidate.purchaseAllocationId)) : null;
      if (match) values[document.documentNumber] = match.purchaseAllocationId;
    }
    return values;
  }, [encReport, encOptions, manualEnc, duplicatePurchasesByDocument, reviewedRows]);
  const unresolvedEncDocuments = useMemo(() => (encReport?.documents ?? []).filter((document) => Math.abs(document.amount) > 0.001 && !encAssignments[document.documentNumber]), [encAssignments, encReport]);
  const expectedEncByAllocation = useMemo(() => {
    const totals = new Map<string, number>();
    for (const document of encReport?.documents ?? []) {
      const allocationId = encAssignments[document.documentNumber];
      if (!allocationId) continue;
      totals.set(allocationId, Math.round(((totals.get(allocationId) ?? 0) + document.amount) * 100) / 100);
    }
    return [...totals.entries()].flatMap(([allocationId, expected]) => {
      const candidate = candidateByAllocation.get(allocationId);
      return candidate ? [{ candidate, expected }] : [];
    });
  }, [candidateByAllocation, encAssignments, encReport]);

  useEffect(() => {
    if (importState.ok && importState.timestamp) setYtdImported(true);
  }, [importState]);
  useEffect(() => {
    if (finalState.ok && finalState.timestamp) router.refresh();
  }, [finalState, router]);

  function candidateForValue(value: string) {
    return candidates.find((option) => option.purchaseAllocationId === value);
  }
  function chooseCandidate(sourceLineKey: string, value: string) {
    const candidate = candidateForValue(value);
    const next = rows.map((row) => row.sourceLineKey === sourceLineKey ? { ...row, purchaseAllocationId: candidate?.purchaseAllocationId ?? "", purchaseId: candidate?.purchaseId ?? "" } : row);
    setRows(next);
    onChoices?.("ytd", { ...choices?.ytd, [sourceLineKey]: value });
    setYtdImported(false);
  }
  function assignDocument(documentNumber: string, value: string) {
    const candidate = candidateForValue(value);
    const changed = rows.filter((row) => row.documentNumber === documentNumber && row.disposition === "keep");
    setRows(rows.map((row) => row.documentNumber === documentNumber && row.disposition === "keep" ? { ...row, purchaseAllocationId: candidate?.purchaseAllocationId ?? "", purchaseId: candidate?.purchaseId ?? "" } : row));
    onChoices?.("ytd", { ...choices?.ytd, ...Object.fromEntries(changed.map((row) => [row.sourceLineKey, value])) });
    setYtdImported(false);
  }

  function makeReviewRows(text: string, saved?: Record<string, string>): ReviewRow[] {
    const control = parseArgosYtdControlCsv(text);
    const options = candidates.filter((candidate) => candidate.accountCode === control.accountCode && candidate.organizationCode === control.organizationCode);
    const keys = new Set(duplicates.flatMap((duplicate) => duplicate.sourceLineKey ? [canonicalBannerSourceKey(duplicate.sourceLineKey)] : []));
    const mappedByDocument = new Map<string, Set<string>>();
    for (const duplicate of duplicates) {
      const document = duplicate.documentNumber.toUpperCase();
      const ids = mappedByDocument.get(document) ?? new Set<string>();
      ids.add(duplicate.purchaseId);
      mappedByDocument.set(document, ids);
    }
    return rowsFromBannerCsv(text, [], true).map((row) => {
      const skip = keys.has(row.sourceLineKey) || getBannerExpenseReference(row) !== null;
      const mapped = options.filter((option) => mappedByDocument.get(row.documentNumber)?.has(option.purchaseId));
      const automatic = mapped.length === 1 ? mapped[0] : null;
      const match = skip ? null : saved?.[row.sourceLineKey] !== undefined
        ? options.find((option) => option.purchaseAllocationId === saved[row.sourceLineKey]) : automatic;
      return { ...row, disposition: skip ? "skip" : "keep", purchaseId: match?.purchaseId ?? "", purchaseAllocationId: match?.purchaseAllocationId ?? "" };
    });
  }

  async function loadYtdFile(file: File | undefined) {
    setAccountYtdFile(file);
    if (!file) return;
    setParseError("");
    setYtdImported(false);
    try {
      const text = await file.text();
      const control = parseArgosYtdControlCsv(text);
      const nextRows = makeReviewRows(text);
      setYtdControl(control);
      setRows(nextRows);
      setYtdImported(nextRows.every((row) => duplicateByKey.has(row.sourceLineKey) || getBannerExpenseReference(row) !== null));
    } catch (error) {
      setRows([]);
      setYtdControl(null);
      setParseError(error instanceof Error ? error.message : "The YTD CSV could not be read.");
    }
  }
  async function loadEncControlFile(file: File | undefined) {
    if (!file) return;
    setParseError("");
    try { setEncControl(parseArgosEncControlCsv(await file.text())); }
    catch (error) { setEncControl(null); setParseError(error instanceof Error ? error.message : "The ENC control CSV could not be read."); }
  }
  async function loadEncDetailFile(file: File | undefined) {
    setAccountEncFile(file);
    if (!file) return;
    setParseError("");
    try {
      const report = parseBannerFinanceEncWorkbook(await file.arrayBuffer());
      setEncReport(report);
      setManualEnc({});
    } catch (error) {
      setEncReport(null);
      setManualEnc({});
      setParseError(error instanceof Error ? error.message : "The Banner Finance ENC workbook could not be read.");
    }
  }

  const scopesMatch = Boolean(ytdControl && encControl && encReport && ytdControl.fiscalYear === encReport.fiscalYear && ytdControl.accountCode === encControl.accountCode && ytdControl.accountCode === encReport.accountCode && ytdControl.organizationCode === encReport.organizationCode &&
    (!encControl.organizationCode || encControl.organizationCode === ytdControl.organizationCode) &&
    (!encControl.fiscalYear || encControl.fiscalYear === ytdControl.fiscalYear));
  const encControlsMatch = Boolean(encControl && encReport && centsEqual(encControl.total, encReport.total) && (encReport.reportedTotal === null || centsEqual(encReport.total, encReport.reportedTotal)));
  const importLinesByAllocation = new Map<string, ReviewRow[]>();
  for (const row of importRows) importLinesByAllocation.set(row.purchaseAllocationId, [...(importLinesByAllocation.get(row.purchaseAllocationId) ?? []), row]);
  const encProjection = encOptions.map((candidate) => ({
    candidate,
    expected: expectedEncByAllocation.find((entry) => entry.candidate.purchaseAllocationId === candidate.purchaseAllocationId)?.expected ?? 0,
    projected: projectBannerEncumbrance(candidate.encumberedAmount, importLinesByAllocation.get(candidate.purchaseAllocationId) ?? [])
  }));
  const encProjectionMismatch = scopesMatch && encControlsMatch && !unresolvedEncDocuments.length &&
    encProjection.some(({ expected, projected }) => Math.round(expected * 100) !== Math.round(projected * 100));
  const accountImportBlocked = legacyByLine.size > 0 || Boolean(encReport && (
    !scopesMatch || !encControlsMatch || unresolvedEncDocuments.length > 0 || encProjectionMismatch
  ));
  const ytdReady = Boolean(ytdControl && (ytdImported || (readyCount === 0 && needsReviewCount === 0)));
  const canFinalize = Boolean(ytdReady && scopesMatch && encControlsMatch && unresolvedEncDocuments.length === 0 && needsReviewCount === 0);

  return <div className="bannerReconciliationWorkflow">
      <form action={finalAction} className="bannerReconciliationFiles">
        <input type="hidden" name="fiscalYearId" value={fiscalYearId} />
        <article className="panel bannerStepFiles">
          <h3>1. Load the three month-end files</h3>
          {files ? <p>Loaded organization files for {ytdControl?.organizationCode} · {ytdControl?.accountCode} · YTD {formatCurrency(ytdControl?.total ?? 0)} · ENC {formatCurrency(encControl?.total ?? 0)}.</p> : <div className="bannerFileGrid">
            <label className="invoiceCsvUpload">Evisions Argos YTD CSV<input name="ytdFile" type="file" accept=".csv,text/csv" onChange={(event) => void loadYtdFile(event.target.files?.[0])} required /><small>{ytdControl ? `${ytdControl.rowCount} lines · ${ytdControl.organizationCode} ${ytdControl.accountCode} · ${formatCurrency(ytdControl.total)}` : "Imports YTD transaction detail."}</small></label>
            <label className="invoiceCsvUpload">Evisions Argos ENC control CSV<input name="encControlFile" type="file" accept=".csv,text/csv" onChange={(event) => void loadEncControlFile(event.target.files?.[0])} required /><small>{encControl ? `${encControl.accountCode} control · ${formatCurrency(encControl.total)}` : "Supplies the independent ending ENC total."}</small></label>
            <label className="invoiceCsvUpload">Banner Finance ENC detail<input name="encDetailFile" type="file" accept=".xls,.xlsx,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(event) => void loadEncDetailFile(event.target.files?.[0])} required /><small>{encReport ? `${encReport.rows.length} lines · ${encReport.documents.length} documents · ${formatCurrency(encReport.total)} · as of ${encReport.asOfDate}` : "Accepts the Banner Finance XLS or XLSX export."}</small></label>
          </div>}
          {parseError ? <p className="errorNote" role="alert">{parseError}</p> : null}
          {!scopesMatch && ytdControl && encControl && encReport ? <p className="errorNote">The files do not describe the same organization and Banner account.</p> : null}
          {!encControlsMatch && encControl && encReport ? <p className="errorNote">Banner Finance ENC {formatCurrency(encReport.total)} does not match the Argos ENC control {formatCurrency(encControl.total)}.</p> : null}
        </article>
        {encReport ? <article className="panel bannerStepEnc">
          <div className="invoiceTransactionEntryHeader"><div><h3>3. Verify encumbrance documents</h3><p className="helperText">PO documents map automatically by PO number. Invoice and credit documents reuse the PO chosen in the YTD import. Resolve only the remaining exceptions.</p></div><span className={unresolvedEncDocuments.length === 0 ? "statusChip status-paid" : "statusChip status-needs_attention"}>{unresolvedEncDocuments.length} Unresolved ENC documents</span></div>
          <div className="bannerEncDocuments">{encReport.documents.filter((document) => Math.abs(document.amount) > 0.001).map((document) => <div className="bannerEncDocument" key={document.documentNumber}><span><strong>{document.documentNumber}</strong><small>{document.lineCount} line{document.lineCount === 1 ? "" : "s"} · {document.ruleClassCodes.join(", ") || "No rule class"}</small></span><strong className={document.amount < 0 ? "creditAmount" : ""}>{formatCurrency(document.amount)}</strong><select aria-label={`PO for ENC document ${document.documentNumber}`} value={encAssignments[document.documentNumber] ?? ""} onChange={(event) => setEncAssignments((current) => ({ ...current, [document.documentNumber]: event.target.value }))}><option value="">Select matching PO</option>{encOptions.map((candidate) => <option key={candidate.purchaseAllocationId} value={candidate.purchaseAllocationId}>{poOptionLabel(candidate)}</option>)}</select></div>)}</div>
          {expectedEncByAllocation.length > 0 ? <div className="bannerEncComparison"><strong>ENC by PO</strong>{encProjection.filter(({ candidate, expected, projected }) => expected || projected || candidate.encumberedAmount || importLinesByAllocation.has(candidate.purchaseAllocationId)).map(({ candidate, expected, projected }) => <span key={candidate.purchaseAllocationId} className={Math.round(projected * 100) === Math.round(expected * 100) ? "isMatch" : "isMismatch"}>{candidate.poNumber}: Banner {formatCurrency(expected)} · App now {formatCurrency(candidate.encumberedAmount)} · After proposed import {formatCurrency(projected)}</span>)}</div> : null}
          {encProjectionMismatch ? <p className="errorNote">The proposed import does not match Banner ENC. Review existing postings and ENC exceptions before importing.</p> : null}
        </article> : null}
        <article className="panel bannerFinalizePanel bannerStepFinalize"><h3>4. Save the reconciled period</h3><p className="helperText">The server rechecks the complete account, including card expenses, before it saves. A period cannot close with a YTD or ENC difference.</p>{finalState.message ? <p className={finalState.ok ? "successNote" : "errorNote"} role="status">{finalState.message}</p> : null}<button type="submit" className="buttonLink buttonPrimary" disabled={finalPending || !canFinalize}>{finalPending ? "Checking totals…" : "Save reconciled period"}</button>{!canFinalize ? <small>Load matching files, import the reviewed YTD lines, and resolve every non-zero ENC document first.</small> : null}</article>
      </form>
      {rows.length > 0 ? <article className="panel bannerYtdReview bannerStepYtd">
        <div className="invoiceTransactionEntryHeader"><div><h3>2. Match YTD documents to POs</h3><p className="helperText">Choose a PO once for the entire document. Expand a document only when individual lines truly need different allocations.</p></div><span>{readyCount} ready · {needsReviewCount} need PO · {duplicateCount} duplicates · {expenseCount} expenses</span></div>
        {unimarketMatcher ? <p className="helperText">{unimarketMatcher.lineCount
          ? `Unimarket: ${unimarketMatcher.lineCount} order lines for this account. Suggestions don’t assign or import anything until you act.`
          : "No Unimarket order lines match this fiscal year, organization, and account."}</p> : null}
        {legacyByLine.size > 0 ? <p className="errorNote">{legacyByLine.size} lines may already be posted without an import reference. Open the flagged documents and check the linked POs before importing.</p> : null}
        <div className="bannerDocumentGroups">{documentGroups.map(([documentNumber, entries]) => {
          const active = entries.filter((entry) => !entry.duplicate && !entry.expenseLine && entry.row.disposition === "keep");
          const options = entries[0]?.options ?? [];
          const assignments = new Set(active.map((entry) => entry.row.purchaseAllocationId).filter(Boolean));
          const selected = assignments.size === 1 && active.every((entry) => entry.row.purchaseAllocationId) ? [...assignments][0] : "";
          const total = entries.reduce((sum, entry) => sum + entry.row.amount, 0);
          const documentRows = entries.map((entry) => entry.row);
          const linkedPos = new Map(entries.flatMap(({ row, duplicate }) =>
            [duplicate, ...(legacyByLine.get(row.sourceLineKey) ?? []), candidateByAllocation.get(row.purchaseAllocationId)]
              .flatMap((entry) => entry?.poNumber ? [[entry.purchaseId, entry.poNumber] as const] : [])
          ));
          const suggestion = active.length === entries.length && !selected ? unimarketMatcher?.document(documentRows) : null;
          const documentSuggestion = suggestion && [...assignments].every((id) => id === suggestion.allocationId) ? suggestion : null;
          return <details className="bannerDocumentGroup" key={documentNumber}>
            <summary>
              <span><strong>{documentNumber}</strong><small>{entries.length} line{entries.length === 1 ? "" : "s"} · Account {entries[0]?.row.accountCode || "—"}</small>
                {linkedPos.size ? <small>PO: {[...linkedPos].map(([purchaseId, poNumber]) => <a key={purchaseId} href={poHref(purchaseId, poNumber)} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}> {poNumber} </a>)}</small> : null}
                {documentSuggestion ? <small>Suggested: {documentSuggestion.po} · {documentSuggestion.evidence}</small> : null}
              </span>
              <strong className={total < 0 ? "creditAmount" : ""}>{formatCurrency(total)}</strong>
              {active.length === 0 ? <span className="statusChip status-statement_paid">Already handled</span> : <div>
                <label onClick={(event) => event.stopPropagation()}>Assign entire document
                  <select value={selected} onChange={(event) => assignDocument(documentNumber, event.target.value)}>
                    <option value="">Select PO</option>
                    {options.map((candidate) => <option key={candidate.purchaseAllocationId} value={candidate.purchaseAllocationId}>{poOptionLabel(candidate)}</option>)}
                  </select>
                </label>
                {documentSuggestion ? <button type="button" className="tinyButton" aria-label={`Use ${documentSuggestion.po} for ${documentNumber}`} onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  assignDocument(documentNumber, documentSuggestion.allocationId);
                }}>Use suggested PO</button> : null}
              </div>}
            </summary>
            <div className="bannerDocumentLines">{entries.map(({ row, duplicate, options: lineOptions }) => {
              const lineSuggestion = !duplicate && !row.purchaseAllocationId ? unimarketMatcher?.line(row, documentRows) : null;
              return <div className="bannerDocumentLine" key={row.sourceLineKey}>
                <span>{row.transactionDate}<small>{row.description || "Banner transaction"} · {row.ruleClassCode || "No rule class"}</small>
                  {lineSuggestion ? <small>Suggested: {lineSuggestion.po} · {lineSuggestion.evidence}</small> : null}
                  {legacyByLine.get(row.sourceLineKey)?.map((entry) => entry.poNumber ? <small key={entry.purchaseId}>Possible existing posting on <a href={poHref(entry.purchaseId, entry.poNumber)} target="_blank" rel="noopener noreferrer">{entry.poNumber}</a></small> : null)}
                </span>
                <strong className={row.amount < 0 ? "creditAmount" : ""}>{formatCurrency(row.amount)}</strong>
                {duplicate ? <span>Duplicate · {duplicate.poNumber ?? "PO"}</span> : <div>
                  <select aria-label={`PO for ${row.documentNumber} ${row.description}`} value={row.purchaseAllocationId} onChange={(event) => chooseCandidate(row.sourceLineKey, event.target.value)}>
                    <option value="">Select PO</option>
                    {lineOptions.map((candidate) => <option key={candidate.purchaseAllocationId} value={candidate.purchaseAllocationId}>{poOptionLabel(candidate)}</option>)}
                  </select>
                  {lineSuggestion ? <button type="button" className="tinyButton" onClick={() => chooseCandidate(row.sourceLineKey, lineSuggestion.allocationId)}>Use {lineSuggestion.po}</button> : null}
                </div>}
              </div>;
            })}</div>
          </details>;
        })}</div>
        {reviewedRows.some((entry) => entry.expenseLine) ? (
          <details className="bannerDocumentGroup">
            <summary>Card expenses — no PO needed</summary>
            <p className="helperText">These lines still count toward Banner YTD. Verify them in Credit Cards if the account balance differs.</p>
            <ul>
              {reviewedRows.filter((entry) => entry.expenseLine).map(({ row, expenseReference }) => (
                <li key={row.sourceLineKey}>{expenseReference} · {row.documentNumber} · {formatCurrency(row.amount)}</li>
              ))}
            </ul>
          </details>
        ) : null}
        <form action={importAction} className="bannerReconciliationFooter"><input type="hidden" name="fiscalYearId" value={fiscalYearId} /><input type="hidden" name="rowsJson" value={JSON.stringify(importRows)} /><span><strong>{readyCount}</strong> mapped · <strong>{needsReviewCount}</strong> still need a PO</span><button type="submit" className="buttonLink buttonPrimary" disabled={importPending || importRows.length === 0 || needsReviewCount > 0 || accountImportBlocked}>{importPending ? "Importing…" : "Import reviewed YTD lines"}</button></form>
        {importState.message ? <p className={importState.ok ? "successNote" : "errorNote"} role="status">{importState.message}</p> : null}{ytdImported ? <p className="successNote">YTD import is ready for the final server comparison.</p> : null}
      </article> : null}
      {periods.length > 0 ? <article className="panel bannerStepHistory"><h3>Recent reconciled periods</h3><div className="bannerPeriodHistory">{periods.slice(0, 12).map((period) => <span key={period.id}><strong>{period.organizationCode} {period.accountCode}</strong><small>{period.asOfDate} · YTD {formatCurrency(period.appYtdTotal)} · ENC {formatCurrency(period.appEncTotal)}</small><span className="statusChip status-paid">Reconciled</span></span>)}</div></article> : null}
    </div>;
}

function OrganizationReview(props: SharedProps & { draftUserId: string }) {
  const { fiscalYearId, draftUserId, periods } = props;
  const storageKey = `${draftUserId}:${fiscalYearId}`;
  const [draft, setDraft] = useState<BannerOrgDraft>({ workbooks: {}, reviews: {} });
  const [loaded, setLoaded] = useState(false);
  const [parseError, setParseError] = useState("");
  const [storageError, setStorageError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [sources, setSources] = useState<{
    ytd: Map<string, string>; enc: Map<string, string>;
    workbooks: Map<string, BannerFinanceEncReport>;
  }>({ ytd: new Map(), enc: new Map(), workbooks: new Map() });
  const [sourceError, setSourceError] = useState("");
  const [sourceDraft, setSourceDraft] = useState<Pick<BannerOrgDraft, "ytd" | "enc" | "workbooks"> | null>(null);
  useEffect(() => {
    let current = true;
    bannerOrgDraft(storageKey).then((saved) => {
      if (current && saved) setDraft(saved);
    }).catch(() => { if (current) setStorageError(true); }).finally(() => { if (current) setLoaded(true); });
    return () => { current = false; };
  }, [storageKey]);
  useEffect(() => {
    if (loaded) bannerOrgDraft(storageKey, draft.ytd || draft.enc || draft.unimarket || Object.keys(draft.workbooks).length ? draft : null)
      .catch(() => setStorageError(true));
  }, [loaded, storageKey, draft]);
  const { ytd, enc, workbooks, unimarket } = draft;
  const [unimarketError, setUnimarketError] = useState("");
  const [unimarketSource, setUnimarketSource] = useState<{
    file: File; lines: ReturnType<typeof parseUnimarketOrderLines>;
  } | null>(null);
  useEffect(() => {
    if (!unimarket) return;
    let current = true;
    unimarket.text().then(parseUnimarketOrderLines).then((lines) => {
      if (current) setUnimarketSource({ file: unimarket, lines });
    }).catch(() => {
      if (current) setUnimarketError("The saved Unimarket export could not be read. Choose a new file.");
    });
    return () => { current = false; };
  }, [unimarket]);

  async function uploadUnimarket(file: File | undefined) {
    if (!file) return;
    setUnimarketError("");
    setBusy(true);
    try {
      if (file.size > 8_000_000) throw new Error("The Unimarket CSV must be 8 MB or smaller.");
      const lines = parseUnimarketOrderLines(await file.text());
      setUnimarketSource({ file, lines });
      setDraft((old) => ({ ...old, unimarket: file }));
    } catch (error) {
      setUnimarketError(error instanceof Error ? error.message : "Could not read the Unimarket export.");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let current = true;
    const parse = async () => {
      const [ytdParts, encParts, workbookParts] = await Promise.all([
        ytd ? ytd.text().then((value) => splitArgosCsvByAccount(value, "ytd")) : new Map<string, string>(),
        enc ? enc.text().then((value) => splitArgosCsvByAccount(value, "enc")) : new Map<string, string>(),
        Promise.all(Object.entries(workbooks).map(async ([code, file]) =>
          [code, parseBannerFinanceEncWorkbook(await file.arrayBuffer())] as const))
      ]);
      if (!current) return;
      setSources({ ytd: ytdParts, enc: encParts, workbooks: new Map(workbookParts) });
      setSourceError("");
      setSourceDraft({ ytd, enc, workbooks });
    };
    parse().catch((error: unknown) => {
      if (current) setSourceError(error instanceof Error ? error.message : "Could not restore the uploaded files.");
    });
    return () => { current = false; };
  }, [ytd, enc, workbooks]);

  async function uploadArgos(file: File | undefined, kind: "ytd" | "enc") {
    if (!file) return;
    setBusy(true);
    setParseError("");
    try {
      if (file.size > 8_000_000) throw new Error("Argos files must be 8 MB or smaller.");
      const parts = splitArgosCsvByAccount(await file.text(), kind);
      for (const part of parts.values()) {
        if (kind === "ytd") parseArgosYtdControlCsv(part);
        else parseArgosEncControlCsv(part);
      }
      setDraft((old) => ({ ...old, [kind]: file, reviews: kind === "ytd" ? {} : old.reviews }));
      setRevision((value) => value + 1);
    } catch (error) {
      setParseError(error instanceof Error ? error.message : "Could not read the Argos export.");
    } finally {
      setBusy(false);
    }
  }

  async function uploadDetail(files: File[]) {
    if (!files.length) return;
    setBusy(true);
    setParseError("");
    try {
      const next: Record<string, File> = {};
      for (const file of files) {
        const report = parseBannerFinanceEncWorkbook(await file.arrayBuffer());
        if (!/^[A-Z0-9]+$/.test(report.accountCode) || !report.organizationCode || !report.fiscalYear || !report.asOfDate) throw new Error(`${file.name}: missing account, organization, fiscal year, or as-of date.`);
        if (next[report.accountCode]) throw new Error(`Select just one Banner Finance workbook for account ${report.accountCode} at a time.`);
        next[report.accountCode] = file;
      }
      setDraft((old) => ({
        ...old,
        workbooks: { ...old.workbooks, ...next },
        reviews: Object.fromEntries(Object.entries(old.reviews).map(([code, review]) => [code, next[code] ? { ...review, enc: {} } : review]))
      }));
      setRevision((value) => value + 1);
    } catch (error) {
      setParseError(error instanceof Error ? error.message : "Could not read the Banner Finance files.");
    } finally {
      setBusy(false);
    }
  }

  function accountFiles(code: string) {
    const ytdText = sources.ytd.get(code);
    const encText = sources.enc.get(code);
    const encReport = sources.workbooks.get(code);
    if (!ytdText || !encText || !encReport || !draft.ytd || !draft.enc || !draft.workbooks[code]) return null;
    const control = parseArgosYtdControlCsv(ytdText);
    const encControl = parseArgosEncControlCsv(encText);
    if (control.organizationCode !== encReport.organizationCode || control.fiscalYear !== encReport.fiscalYear ||
        (encControl.organizationCode && encControl.organizationCode !== control.organizationCode) ||
        (encControl.fiscalYear && encControl.fiscalYear !== control.fiscalYear) ||
        !centsEqual(encControl.total, encReport.total) ||
        (encReport.reportedTotal !== null && !centsEqual(encReport.reportedTotal, encReport.total))) return null;
    return { control, encControl, encReport, ytdText, encText };
  }

  const sourcesReady = loaded && sourceDraft?.ytd === ytd && sourceDraft?.enc === enc && sourceDraft?.workbooks === workbooks;
  const codes = sourcesReady ? [...new Set([...sources.ytd.keys(), ...sources.enc.keys(), ...sources.workbooks.keys()])].sort() : [];
  const selected = draft.selectedAccount ?? "";
  const active = selected && sourcesReady ? accountFiles(selected) : null;
  const [showReset, setShowReset] = useState(false);
  return <>
    <article className="panel">
      <h3>Upload one organization at a time</h3>
      <p className="helperText">Choose the organization-wide Argos exports, then select the individual Banner Finance workbooks together. Files and matching choices are saved on this browser for this fiscal year until you clear the draft.</p>
      <div className="bannerFileGrid">
        <label className="invoiceCsvUpload">Organization Argos YTD CSV<input type="file" accept=".csv,text/csv" disabled={!loaded || busy} onChange={(event) => { void uploadArgos(event.target.files?.[0], "ytd"); event.target.value = ""; }} /><small>{ytd?.name ?? "Not loaded"}</small></label>
        <label className="invoiceCsvUpload">Organization Argos ENC CSV<input type="file" accept=".csv,text/csv" disabled={!loaded || busy} onChange={(event) => { void uploadArgos(event.target.files?.[0], "enc"); event.target.value = ""; }} /><small>{enc?.name ?? "Not loaded"}</small></label>
        <label className="invoiceCsvUpload">Banner Finance ENC workbooks<input type="file" accept=".xls,.xlsx" multiple disabled={!loaded || busy} onChange={(event) => { void uploadDetail(Array.from(event.target.files ?? [])); event.target.value = ""; }} /><small>{Object.keys(workbooks).length} loaded</small></label>
        <label className="invoiceCsvUpload">Unimarket Order Line CSV (optional)<input type="file" accept=".csv,text/csv" disabled={!loaded || busy} onChange={(event) => { void uploadUnimarket(event.target.files?.[0]); event.target.value = ""; }} /><small>{unimarket?.name ?? "Suggest PO matches across accounts. Does not import transactions."}</small></label>
      </div>
      {unimarketError ? <p className="errorNote" role="alert">{unimarketError}</p> : null}
      {unimarket ? <button className="tinyButton" type="button" disabled={busy} onClick={() => {
        setDraft((old) => ({ ...old, unimarket: undefined }));
        setUnimarketSource(null);
        setUnimarketError("");
      }}>Remove Unimarket reference</button> : null}
      {parseError || sourceError ? <p className="errorNote" role="alert">{parseError || sourceError}</p> : null}
      {storageError ? <p className="errorNote">This browser couldn’t save the draft. Keep this tab open to retain your work.</p> : null}
      {!sourcesReady && !sourceError ? <p role="status">Loading the reconciliation draft…</p> : null}
      {codes.length || ytd || enc || unimarket || Object.keys(workbooks).length ? (
        showReset ? <p>Clear the local files and matching choices? Imported transactions and reconciled periods won’t change.{" "}
          <button type="button" onClick={() => { setDraft({ workbooks: {}, reviews: {} }); setShowReset(false); setParseError(""); setUnimarketError(""); setUnimarketSource(null); }}>Clear draft</button>{" "}
          <button type="button" onClick={() => setShowReset(false)}>Keep draft</button></p>
          : <button className="tinyButton" type="button" onClick={() => setShowReset(true)}>Clear local draft…</button>
      ) : null}
    </article>
    {codes.length ? <article className="panel">
      <h3>Account checklist</h3>
      <div className="tableWrap"><table>
        <thead><tr><th>Account</th><th>YTD</th><th>ENC</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>{codes.map((code) => {
          const matching = accountFiles(code);
          const ytdPart = sources.ytd.get(code);
          const encPart = sources.enc.get(code);
          const missing = [!ytdPart && "Argos YTD", !encPart && "Argos ENC", !sources.workbooks.has(code) && "Banner Finance ENC"].filter(Boolean);
          const done = matching && periods.some((period) => period.organizationCode === matching.control.organizationCode &&
            period.accountCode === code && period.asOfDate === matching.encReport.asOfDate &&
            centsEqual(period.ytdControlTotal, matching.control.total) && centsEqual(period.encControlTotal, matching.encControl.total));
          return <tr key={code}><th scope="row">{code}</th>
            <td>{ytdPart ? formatCurrency(parseArgosYtdControlCsv(ytdPart).total) : "—"}</td>
            <td>{encPart ? formatCurrency(parseArgosEncControlCsv(encPart).total) : "—"}</td>
            <td>{missing.length ? `Missing ${missing.join(", ")}` : !matching ? "Files or ENC totals don’t match" : done ? "Reconciled" : "Ready to review"}</td>
            <td>{matching ? <button type="button" className="tinyButton" aria-pressed={selected === code} onClick={() => setDraft((old) => ({ ...old, selectedAccount: code }))}>{selected === code ? "Open" : "Review account"}</button> : null}</td>
          </tr>;
        })}</tbody>
      </table></div>
    </article> : null}
    {active && draft.ytd && draft.enc ? <AccountReview key={`${selected}:${revision}`} {...props}
      unimarketLines={unimarketSource?.file === unimarket ? unimarketSource?.lines : undefined} files={{
      ytdFile: new File([active.ytdText], draft.ytd.name, { type: "text/csv" }),
      encControlFile: new File([active.encText], draft.enc.name, { type: "text/csv" }),
      encDetailFile: draft.workbooks[selected],
      ytdText: active.ytdText,
      encControl: active.encControl,
      encReport: active.encReport
    }} choices={draft.reviews[selected]} onChoices={(kind, values) => setDraft((old) => ({
      ...old, reviews: { ...old.reviews, [selected]: { ...(old.reviews[selected] ?? { ytd: {}, enc: {} }), [kind]: values } }
    }))} /> : null}
  </>;
}
