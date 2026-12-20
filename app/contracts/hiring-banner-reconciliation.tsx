"use client";

import { useState } from "react";
import { SideDrawer } from "@/components/ui/side-drawer";
import { ActionNotice } from "@/components/ui/action-notice";
import { formatCurrency } from "@/lib/format";
import { wizardMonthStarts } from "@/lib/month-end-variance-wizard";
import { previewHiringBannerYtd, recordHiringBannerYtdMatch } from "./actions/banner-reconciliation";

type Review = Extract<Awaited<ReturnType<typeof previewHiringBannerYtd>>, { ok: true }>["review"];
const dollars = (value: number) => formatCurrency(value / 100);
const pageSize = 10;

export function HiringBannerReconciliation({ fiscalYearId, startDate, organizations, accounts }: {
  fiscalYearId: string; startDate: string; organizations: { id: string; label: string }[]; accounts: { id: string; label: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [organization, setOrganization] = useState(organizations.length === 1 ? organizations[0].id : "");
  const [account, setAccount] = useState("");
  const [month, setMonth] = useState("");
  const [file, setFile] = useState<File>();
  const [review, setReview] = useState<Review>();
  const [choices, setChoices] = useState<Record<number,string>>({});
  const [filter, setFilter] = useState("review");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; message: string }>();
  const payment = new Map(review?.payments.map((row) => [row.key, row]));
  const filtered = review?.rows.filter((row) => filter === "all" || (filter === "review" && row.reason !== "Already matched") || (filter === "matched" && row.reason === "Already matched")) ?? [];
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));

  function clearComparison() { setReview(undefined); setChoices({}); setPage(0); setNotice(undefined); }
  function payload() {
    const form = new FormData();
    form.set("fiscalYearId", fiscalYearId); form.set("organizationId", organization); form.set("accountId", account); form.set("month", month);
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
  async function match(row: number, key: string) {
    setBusy(true); setNotice(undefined);
    try {
      const form = payload(); form.set("row", String(row)); form.set("paymentKey", key);
      const result = await recordHiringBannerYtdMatch(form);
      if (!result.ok) { setNotice(result); return; }
      setReview(undefined); setChoices({});
      const refreshed = await previewHiringBannerYtd(payload());
      if (refreshed.ok) setReview(refreshed.review);
      setNotice(refreshed.ok ? result : { ok: false, message: `${result.message} Compare again to refresh the results.` });
    } catch { setReview(undefined); setNotice({ ok: false, message: "Could not refresh the result. Compare again before retrying a match." }); }
    finally { setBusy(false); }
  }

  return <>
    <button type="button" className="buttonLink buttonPrimary" onClick={() => setOpen(true)}>Reconcile Banner YTD</button>
    <SideDrawer open={open} onClose={() => { if (!busy) setOpen(false); }} title="Reconcile Banner YTD" eyebrow="Hiring & Payments"
      description="Upload an Argos YTD Detail CSV, for one account or a whole organization. Compare one month and account at a time. A comparison never records or sends a payment.">
      <div className="inlineFilters">
        <label>Organization<select value={organization} disabled={busy} onChange={(event) => { clearComparison(); setOrganization(event.target.value); }}>
          <option value="">Choose organization</option>{organizations.map((row) => <option value={row.id} key={row.id}>{row.label}</option>)}
        </select></label>
        <label>Expense account<select value={account} disabled={busy} onChange={(event) => { clearComparison(); setAccount(event.target.value); }}>
          <option value="">Choose account</option>{accounts.map((row) => <option value={row.id} key={row.id}>{row.label}</option>)}
        </select></label>
        <label>Posting month<select value={month} disabled={busy} onChange={(event) => { clearComparison(); setMonth(event.target.value); }}>
          <option value="">Choose month</option>{wizardMonthStarts(startDate).map((row) => <option value={row.slice(0,7)} key={row}>{row.slice(0,7)}</option>)}
        </select></label>
        <label>Argos YTD Detail CSV<input type="file" accept=".csv,text/csv" disabled={busy} onChange={(event) => { clearComparison(); setFile(event.target.files?.[0]); }} /></label>
      </div>
      <div className="buttonCluster"><button type="button" className="buttonLink buttonPrimary" onClick={() => void compare()} disabled={busy || !file || !organization || !account || !month}>{busy ? "Working…" : "Compare YTD"}</button>{file ? <small>{file.name}</small> : null}</div>
      {notice ? <ActionNotice tone={notice.ok ? "success" : "error"}>{notice.message}</ActionNotice> : null}
      {review ? <>
        <h3>Monthly comparison</h3>
        <p>Banner YTD activity for the month: <strong>{dollars(review.bannerCents)}</strong> · App hiring posted: <strong>{dollars(review.appCents)}</strong> · Difference (Banner − app): <strong>{dollars(review.bannerCents - review.appCents)}</strong></p>
        <p className="helperText">The Banner total includes all activity in the account. Purchases, credits, and payroll totals that don’t match a single payment stay in review. Payroll is not reconciled against ENC.</p>
        {review.invalidRows ? <ActionNotice tone="warning">{review.invalidRows} scoped lines had an unreadable date or amount and were excluded. Check the source before relying on these totals.</ActionNotice> : null}
        <label>Show Banner lines<select value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }}>
          <option value="review">Needs review</option><option value="matched">Already matched</option><option value="all">All lines</option>
        </select></label>
        {!filtered.length ? <p>No Banner lines in this view.</p> : <div className="tableWrap hiringBannerReviewTable"><table>
          <thead><tr><th scope="col">Banner detail</th><th scope="col">Amount</th><th scope="col">Hiring payment</th></tr></thead><tbody>
          {filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((row) => {
            const selected = choices[row.row] ?? row.suggestedKey;
            return <tr key={row.row}><th scope="row">{row.document} · {row.date}<div><small>{row.description}</small></div></th>
              <td>{dollars(row.cents)}</td><td>{row.reason ?? <div className="hiringBannerMatchChoice">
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
          <summary>App payments already posted in this month</summary>
          <ul>{review.payments.filter((row) => row.postedDate?.slice(0, 7) === review.month).map((row) => <li key={row.key}>{row.label} · {row.postedDate} · {dollars(row.postedCents)}{!row.bannerDate ? " · Banner not verified" : ""}</li>)}</ul>
        </details>
      </> : null}
    </SideDrawer>
  </>;
}
