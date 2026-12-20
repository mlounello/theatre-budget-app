"use client";

import { useState } from "react";
import { SideDrawer } from "@/components/ui/side-drawer";
import { ActionNotice } from "@/components/ui/action-notice";
import { formatCurrency } from "@/lib/format";
import { wizardMonthStarts } from "@/lib/month-end-variance-wizard";
import { hiringReissueCandidates } from "@/lib/hiring-banner-review";
import { previewHiringBannerYtd, recordHiringBannerYtdMatch } from "./actions/banner-reconciliation";

type Review = Extract<Awaited<ReturnType<typeof previewHiringBannerYtd>>, { ok: true }>["review"];
const dollars = (value: number) => formatCurrency(value / 100);
const pageSize = 10;
const monthFormatter = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const monthLabel = (value: string) => monthFormatter.format(new Date(`${value}-01T00:00:00Z`));

export function HiringBannerReconciliation({ fiscalYearId, startDate, organizations, accounts }: {
  fiscalYearId: string; startDate: string; organizations: { id: string; label: string }[]; accounts: { id: string; label: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [organization, setOrganization] = useState(organizations.length === 1 ? organizations[0].id : "");
  const [account, setAccount] = useState("");
  const [throughMonth, setThroughMonth] = useState("");
  const [file, setFile] = useState<File>();
  const [review, setReview] = useState<Review>();
  const [choices, setChoices] = useState<Record<number,string>>({});
  const [filter, setFilter] = useState("all");
  const [reviewMonth, setReviewMonth] = useState("");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; message: string }>();
  const [groupMode, setGroupMode] = useState(false);
  const [groupRows, setGroupRows] = useState<number[]>([]);
  const [groupPayment, setGroupPayment] = useState("");
  const payment = new Map(review?.payments.map((row) => [row.key, row]));
  const filtered = review?.rows.filter((row) => (!reviewMonth || row.date.slice(0,7) === reviewMonth) &&
    (filter === "all" || (filter === "review" && row.reason !== "Already matched") || (filter === "matched" && row.reason === "Already matched"))) ?? [];
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));
  const groupLines = review?.rows.filter((line) => groupRows.includes(line.row)) ?? [];
  const groupCandidates = groupMode && review ? hiringReissueCandidates(groupLines, review.rows, review.payments) : [];

  function clearComparison() { setReview(undefined); setChoices({}); setPage(0); setReviewMonth(""); setNotice(undefined); setGroupRows([]); setGroupPayment(""); }
  function payload() {
    const form = new FormData();
    form.set("fiscalYearId", fiscalYearId); form.set("organizationId", organization); form.set("accountId", account); form.set("throughMonth", throughMonth);
    if (file) form.set("report", file);
    return form;
  }
  async function compare() {
    setBusy(true); clearComparison();
    try {
      const result = await previewHiringBannerYtd(payload());
      if (result.ok) setReview(result.review);
      else setNotice(result);
    } catch { setNotice({ ok: false, message: "Could not compare the report. Try again." }); }
    finally { setBusy(false); }
  }
  async function match(row: number, key: string, grouped: number[] = []) {
    setBusy(true); setNotice(undefined);
    try {
      const form = payload(); form.set("row", String(row)); form.set("paymentKey", key);
      for (const selected of grouped) form.append("groupRow", String(selected));
      const result = await recordHiringBannerYtdMatch(form);
      if (!result.ok) { setNotice(result); return; }
      setReview(undefined); setChoices({}); setGroupRows([]); setGroupPayment(""); setGroupMode(false);
      const refreshed = await previewHiringBannerYtd(payload());
      if (refreshed.ok) setReview(refreshed.review);
      setNotice(refreshed.ok ? result : { ok: false, message: `${result.message} Compare again to refresh the results.` });
    } catch { setReview(undefined); setNotice({ ok: false, message: "Could not refresh the result. Compare again before retrying a match." }); }
    finally { setBusy(false); }
  }

  return <>
    <button type="button" className="buttonLink buttonPrimary" onClick={() => setOpen(true)}>Reconcile Banner YTD</button>
    <SideDrawer open={open} onClose={() => { if (!busy) setOpen(false); }} title="Reconcile Banner YTD" eyebrow="Hiring & Payments"
      description="Upload an Argos YTD Detail CSV for one account or a whole organization. Review all months for the selected account at once. A comparison never records or sends a payment.">
      <div className="inlineFilters">
        <label>Organization<select value={organization} disabled={busy} onChange={(event) => { clearComparison(); setOrganization(event.target.value); }}>
          <option value="">Choose organization</option>{organizations.map((row) => <option value={row.id} key={row.id}>{row.label}</option>)}
        </select></label>
        <label>Expense account<select value={account} disabled={busy} onChange={(event) => { clearComparison(); setAccount(event.target.value); }}>
          <option value="">Choose account</option>{accounts.map((row) => <option value={row.id} key={row.id}>{row.label}</option>)}
        </select></label>
        <label>Include through<select value={throughMonth} disabled={busy} onChange={(event) => { clearComparison(); setThroughMonth(event.target.value); }}>
          <option value="">All months</option>{wizardMonthStarts(startDate).map((row) => <option value={row.slice(0,7)} key={row}>{monthLabel(row.slice(0,7))} (and earlier)</option>)}
        </select></label>
        <label>Argos YTD Detail CSV<input type="file" accept=".csv,text/csv" disabled={busy} onChange={(event) => { clearComparison(); setFile(event.target.files?.[0]); }} /></label>
      </div>
      <div className="buttonCluster"><button type="button" className="buttonLink buttonPrimary" onClick={() => void compare()} disabled={busy || !file || !organization || !account}>{busy ? "Working…" : "Compare YTD"}</button>{file ? <small>{file.name}</small> : null}</div>
      {notice ? <ActionNotice tone={notice.ok ? "success" : "error"}>{notice.message}</ActionNotice> : null}
      {review ? <>
        <h3>YTD comparison{review.throughMonth ? ` through ${monthLabel(review.throughMonth)}` : " · All months"}</h3>
        <p>Banner activity: <strong>{dollars(review.bannerCents)}</strong> · App hiring posted: <strong>{dollars(review.appCents)}</strong> · Difference (Banner − app): <strong>{dollars(review.bannerCents - review.appCents)}</strong></p>
        <p className="helperText">The Banner total includes all activity in the account. Purchases, credits, and payroll totals that don’t match a single payment stay in review. Payroll is not reconciled against ENC.</p>
        {review.invalidRows ? <ActionNotice tone="warning">{review.invalidRows} scoped lines had an unreadable date or amount and were excluded. Check the source before relying on these totals.</ActionNotice> : null}
        {review.months.length ? <details><summary>Compare totals by posting month</summary><div className="tableWrap"><table>
          <thead><tr><th scope="col">Month</th><th scope="col">Banner</th><th scope="col">App hiring posted</th><th scope="col">Difference</th></tr></thead><tbody>
            {review.months.map((row) => <tr key={row.month}><th scope="row">{monthLabel(row.month)}</th>
              <td>{row.bannerRows ? dollars(row.bannerCents) : "No Banner lines"}</td><td>{dollars(row.appCents)}</td><td>{dollars(row.bannerCents - row.appCents)}</td>
            </tr>)}
          </tbody></table></div></details> : null}
        <div className="inlineFilters">
          <label>Show Banner lines<select value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }}>
            <option value="review">Needs review</option><option value="matched">Already matched</option><option value="all">All lines</option>
          </select></label>
          <label>Filter results by posting month<select value={reviewMonth} onChange={(event) => { setReviewMonth(event.target.value); setPage(0); }}>
            <option value="">All months in this comparison</option>{review.months.map((row) => <option value={row.month} key={row.month}>{monthLabel(row.month)}</option>)}
          </select></label>
        </div>
        <div className="varianceDrawerSection">
          <button type="button" className="tinyButton" disabled={busy} onClick={() => {
            setGroupMode(!groupMode); setGroupRows([]); setGroupPayment("");
            if (!groupMode) { setFilter("all"); setReviewMonth(""); setPage(0); }
          }}>{groupMode ? "Cancel reissue grouping" : "Link a check, credit, and reissue"}</button>
          {groupMode ? <>
            <p>Select the original check, its equal credit, and the replacement check from the same account. Selections stay checked as you change pages or filter months.</p>
            <p role="status">{groupLines.length} of 3 selected · {dollars(groupLines.reduce((total, line) => total + line.cents, 0))} net</p>
            <ul>{groupLines.map((line) => <li key={line.row}>{line.document || "No document"} · {line.date} · {dollars(line.cents)}</li>)}</ul>
            {groupLines.length === 3 && !groupCandidates.length ? <ActionNotice tone="warning">No eligible installment for these lines. Check the dates and amounts, and include any previously matched check in the group.</ActionNotice> : null}
            {groupCandidates.length ? <label>One installment for all three lines<select value={groupPayment} disabled={busy} onChange={(event) => setGroupPayment(event.target.value)}>
              <option value="">Choose installment</option>{groupCandidates.map((row) => <option key={row.key} value={row.key}>{row.label} · {row.scheduledOn ?? "No scheduled date"}</option>)}
            </select></label> : null}
            <button type="button" className="buttonLink buttonPrimary" disabled={busy || !groupCandidates.some((row) => row.key === groupPayment)}
              onClick={() => void match(0,groupPayment,groupRows)}>Confirm three-line match</button>
          </> : null}
        </div>
        {!filtered.length ? <p>No Banner lines in this view.</p> : <div className="tableWrap hiringBannerReviewTable"><table>
          <thead><tr><th scope="col">Banner detail</th><th scope="col">Amount</th><th scope="col">Hiring payment</th></tr></thead><tbody>
          {filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((row) => {
            const selected = choices[row.row] ?? row.suggestedKey;
            return <tr key={row.row}><th scope="row">{row.document} · {row.date}<div><small>{row.description}</small></div></th>
              <td>{dollars(row.cents)}</td><td>{groupMode ? <label className="checkboxLabel"><input type="checkbox" checked={groupRows.includes(row.row)}
                disabled={busy || (!groupRows.includes(row.row) && groupRows.length >= 3)} onChange={(event) => {
                  setGroupPayment(""); setGroupRows((current) => event.target.checked ? [...current,row.row] : current.filter((id) => id !== row.row));
                }} />Include {row.document || "this line"} in reissue group</label> : row.reason ?? <div className="hiringBannerMatchChoice">
                <label>{row.suggestedKey ? "Suggested match — verify before recording" : "Choose a match if you recognize the payment"}
                  <select value={selected} disabled={busy} onChange={(event) => setChoices((current) => ({ ...current, [row.row]: event.target.value }))}>
                    <option value="">Leave unmatched</option>{row.choiceKeys.map((key) => <option value={key} key={key}>{payment.get(key)?.label} · {payment.get(key)?.scheduledOn ?? "No scheduled date"}{payment.get(key)?.status === "check_paid" ? " · Previously marked paid" : ""}</option>)}
                  </select>
                </label>
                <button type="button" className="tinyButton" disabled={busy || !selected} onClick={() => void match(row.row, selected)}>Confirm match</button>
              </div>}</td></tr>;
          })}
          </tbody></table></div>}
        {filtered.length > pageSize ? <div className="buttonCluster" aria-label="Banner review pages"><button type="button" className="tinyButton" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</button><span>{currentPage + 1} / {Math.ceil(filtered.length / pageSize)}</span><button type="button" className="tinyButton" disabled={(currentPage + 1) * pageSize >= filtered.length} onClick={() => setPage(currentPage + 1)}>Next</button></div> : null}
        <details>
          <summary>App payments already posted {reviewMonth ? `in ${monthLabel(reviewMonth)}` : "in this comparison"}</summary>
          <ul>{review.payments.filter((row) => {
            return row.postedDate || row.history?.length;
          }).flatMap((row) => (row.history?.length ? row.history : [{ kind: "payment", date: row.postedDate!, document: row.bannerDocument, cents: row.postedCents }]).filter((entry) => {
            const month = entry.date.slice(0,7);
            return (!review.throughMonth || month <= review.throughMonth) && (!reviewMonth || month === reviewMonth);
          }).map((entry) => <li key={`${row.key}:${entry.kind}`}>{row.label} · {entry.date} · {dollars(entry.cents)}{entry.document ? ` · ${entry.document} (${entry.kind})` : " · Banner not verified"}</li>))}</ul>
        </details>
      </> : null}
    </SideDrawer>
  </>;
}
