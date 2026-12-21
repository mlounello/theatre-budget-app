"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatCurrency } from "@/lib/format";
import { stagedAmountCents, stagedSourceTotals, wizardTransferIssue, toCents, type WizardTransfer } from "@/lib/month-end-variance-wizard";
import { compareMonthEndReportAction, saveMonthEndWizardAction } from "./actions";
import { MonthEndSourcePicker } from "./source-picker";

type Review = Extract<Awaited<ReturnType<typeof compareMonthEndReportAction>>, { ok: true }>;
type Export = Extract<Awaited<ReturnType<typeof saveMonthEndWizardAction>>, { ok: true }>;
const steps = ["Compare Banner", "Build transfers", "Add narratives", "Review & export"];
const monthLabel = (month: string) => new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}T00:00:00Z`));
const money = (value: number | null | undefined) => value === null || value === undefined ? "—" : formatCurrency(value);

export function MonthEndVarianceWizard({ fiscalYearId, initialOrganization, organizations, months }: {
  fiscalYearId: string; initialOrganization: string; organizations: { id: string; label: string }[]; months: string[];
}) {
  const [step, setStep] = useState(0);
  const [organization, setOrganization] = useState(initialOrganization);
  const [checkedMonths, setCheckedMonths] = useState<string[]>([]);
  const [file, setFile] = useState<File>();
  const [detail, setDetail] = useState<File>();
  const [review, setReview] = useState<Review>();
  const [month, setMonth] = useState("");
  const [differencesOnly, setDifferencesOnly] = useState(false);
  const [transfers, setTransfers] = useState<WizardTransfer[]>([]);
  const [requestId, setRequestId] = useState("");
  const [exported, setExported] = useState<Export>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [sourcePicker, setSourcePicker] = useState<"add" | number | null>(null);
  const [activeTarget, setActiveTarget] = useState("");
  const sourceMap = new Map(review?.sources.map((source) => [source.id, source]));
  const targetMap = new Map(review?.comparison.filter((row) => row.bucketId && !row.difference && row.shortage > 0).map((row) => [row.bucketId!, row]));
  const mismatches = review?.comparison.filter((row) => row.difference).length ?? 0;
  const chosenTargetIds = new Set(transfers.map((item) => item.targetId));
  const focused = transfers.find((entry) => entry.targetId === activeTarget);
  const focusedRow = focused ? targetMap.get(focused.targetId) : undefined;
  const sourceUsed = stagedSourceTotals(transfers);
  const focusedFunded = focused?.lines.reduce((sum, line) => sum + stagedAmountCents(line.amount), 0) ?? 0;
  const focusedShortage = focusedRow ? toCents(focusedRow.shortage) : 0;
  const replaceIndex = typeof sourcePicker === "number" ? sourcePicker : -1;
  const replacing = focused?.lines[replaceIndex];
  const pickerNeed = focusedShortage - focusedFunded + (replacing ? stagedAmountCents(replacing.amount) : 0);

  useEffect(() => {
    if (!transfers.length || exported) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [transfers.length, exported]);

  function changeScope() {
    setReview(undefined);
    setTransfers([]);
    setActiveTarget("");
    setSourcePicker(null);
    setMessage("");
  }
  function formWithReport() {
    const form = new FormData();
    form.set("fiscalYearId", fiscalYearId);
    form.set("organizationId", organization);
    if (file) form.set("report", file);
    if (detail) form.set("detail",detail);
    checkedMonths.forEach((value) => form.append("month", value));
    return form;
  }
  async function compare() {
    setBusy(true); setMessage("");
    try {
      const result = await compareMonthEndReportAction(formWithReport());
      if (!result.ok) { setReview(undefined); setMessage(result.message); return; }
      setReview(result); setMonth(result.months[0]); setTransfers([]); setActiveTarget(""); setSourcePicker(null);
      setRequestId(crypto.randomUUID());
      setDifferencesOnly(false);
    } catch {
      setMessage("Could not compare the Banner report. Try again.");
    } finally { setBusy(false); }
  }
  function editTarget(id: string, change: (target: WizardTransfer) => WizardTransfer) {
    setTransfers((current) => current.map((target) => target.targetId === id ? change(target) : target));
  }
  function go(next: number) {
    const failure = next >= 2 && next > step && review ? wizardTransferIssue(transfers, review.comparison, review.sources, next === 3) : null;
    if (failure) { setMessage(failure); return; }
    setMessage(""); setStep(next);
  }
  async function prepare() {
    if (!review) return;
    const failure = wizardTransferIssue(transfers, review.comparison, review.sources, true);
    if (failure) { setMessage(failure); return; }
    setMessage(""); setBusy(true);
    const form = formWithReport();
    form.set("requestId", requestId);
    form.set("transfers", JSON.stringify(transfers));
    try {
      const result = await saveMonthEndWizardAction(form);
      if (!result.ok) setMessage(result.message);
      else setExported(result);
    } catch { setMessage("Could not prepare the workbook. Try again with the same draft."); }
    finally { setBusy(false); }
  }
  const monthsFilter = review ? <label>Review month<select value={month} onChange={(event) => setMonth(event.target.value)}>
    {review.months.map((value) => <option key={value} value={value}>{monthLabel(value)}</option>)}
  </select></label> : null;
  return <div className="panel">
    <nav aria-label="Wizard progress"><ol className="buttonCluster">{steps.map((label, index) => <li key={label} aria-current={step === index ? "step" : undefined}>
      <button type="button" className={`tinyButton ${step === index ? "buttonPrimary" : ""}`} disabled={busy || Boolean(exported) || index > step} onClick={() => go(index)}>{index + 1}. {label}</button>
    </li>)}</ol></nav>
    {message ? <p className="errorNote" role="alert">{message}</p> : null}
    {step === 0 ? <>
      <h2>Compare Banner with the app</h2>
      <p>Use the YTD by Month export. The comparison checks ADOPT_BUD against the original adopted budget and ACTV against posted actuals. Revenue accounts and open ENC are outside this review.</p>
      {transfers.length ? <p>Changing the report, organization, or months, or running the comparison again, clears your unsaved transfer selections.</p> : null}
      <div className="inlineFilters">
        <label>Organization<select value={organization} disabled={busy} onChange={(event) => { changeScope(); setOrganization(event.target.value); }}>
          <option value="">Choose organization</option>{organizations.map((org) => <option key={org.id} value={org.id}>{org.label}</option>)}
        </select></label>
        <label>Banner monthly export<input type="file" accept=".xlsx,.xls,.csv" disabled={busy} onChange={(event) => { changeScope(); setFile(event.target.files?.[0]); }} /></label>
        <label>Argos YTD Detail CSV (for confirmed date adjustments)<input type="file" accept=".csv,text/csv" disabled={busy} onChange={(event) => { changeScope(); setDetail(event.target.files?.[0]); }} /></label>
      </div>
      <fieldset><legend>Months to compare</legend>
        <div className="buttonCluster">{months.map((value) => <label className="checkboxLabel" key={value}>
          <input type="checkbox" disabled={busy} checked={checkedMonths.includes(value)} onChange={(event) => {
            changeScope(); setCheckedMonths((current) => event.target.checked ? [...current, value] : current.filter((entry) => entry !== value));
          }} />{monthLabel(value)}
        </label>)}</div>
      </fieldset>
      <button type="button" className="buttonLink buttonPrimary" onClick={() => void compare()} disabled={busy || !organization || !file || !checkedMonths.length}>{busy ? "Comparing…" : "Compare Banner"}</button>
      {review ? <>
        <p role="status">{review.comparison.length} expense account/month rows compared · {mismatches} flagged. Flagged rows cannot be used for transfers.</p>
        <div className="inlineFilters">{monthsFilter}<label className="checkboxLabel"><input type="checkbox" checked={differencesOnly} onChange={(event) => setDifferencesOnly(event.target.checked)} />Differences only</label></div>
        <div className="tableWrap"><table><thead><tr><th>Account</th><th>Adopted: Banner</th><th>Adopted: App</th><th>Posted: Banner</th><th>Posted: App</th><th>Payroll hold</th><th>Review</th></tr></thead>
          <tbody>{review.comparison.filter((row) => row.month === month && (!differencesOnly || row.difference)).map((row) => <tr key={row.key}>
            <th scope="row">{row.account} · {row.name}</th><td>{money(row.adoptedBanner)}</td><td>{money(row.app?.adopted)}</td>
            <td>{money(row.postedBanner)}{row.rawBannerPosted !== undefined && row.rawBannerPosted !== row.postedBanner ? <div><small>Export: {money(row.rawBannerPosted)}</small></div> : null}</td>
            <td>{money(row.app?.posted)}</td><td>{money(row.app?.payrollHold)}</td>
            <td>{row.difference ?? (row.shortage > 0 && !row.bucketId ? "Matched; set up the budget month before transferring." : "Matched")}
              {row.dateReconciliation ? <div><small>{row.dateReconciliation}</small></div> : null}</td>
          </tr>)}</tbody></table></div>
        <button type="button" className="buttonLink buttonPrimary" disabled={!targetMap.size || busy} onClick={() => go(1)}>Continue to matched shortages</button>
      </> : null}
    </> : null}
    {step === 1 && review ? <>
      <h2>Build transfers by month</h2>
      <p>Only matched posted shortages can be selected. Open ENC and payroll holds do not set the transfer amount. Funds held for payroll aren’t available as sources.</p>
      {monthsFilter}
      <div className="tableWrap"><table><thead><tr><th>Include</th><th>Target account</th><th>Adjusted budget</th><th>Posted</th><th>Open ENC</th><th>Shortage</th></tr></thead><tbody>
        {[...targetMap.values()].filter((item) => item.month === month).map((row) => <tr key={row.key}>
          <td><input type="checkbox" aria-label={`Include ${row.account} ${monthLabel(row.month)}`} checked={chosenTargetIds.has(row.bucketId!)} onChange={(event) => {
            const id = row.bucketId!;
            if (event.target.checked) { setTransfers((all) => [...all, { targetId: id, narrative: "", lines: [] }]); setActiveTarget(id); setSourcePicker("add"); }
            else {
              setTransfers((all) => all.filter((target) => target.targetId !== id));
              if (activeTarget === id) { setActiveTarget(""); setSourcePicker(null); }
            }
          }} /></td><th scope="row">{row.account} · {row.name}</th><td>{money(row.app?.adjusted)}</td><td>{money(row.app?.posted)}</td><td>{money(row.app?.enc)}</td><td>{money(row.shortage)}</td>
        </tr>)}
      </tbody></table></div>
      {!Array.from(targetMap.values()).some((row) => row.month === month) ? <p>No matched shortages in this month.</p> : null}
      {transfers.length ? <>
        <label>Target to fund<select value={activeTarget} onChange={(event) => {
          const next = transfers.find((entry) => entry.targetId === event.target.value);
          setActiveTarget(event.target.value); setSourcePicker(next && !next.lines.length ? "add" : null);
        }}>
          <option value="">Select a target</option>{transfers.map((target) => {
            const row = targetMap.get(target.targetId)!;
            const left = toCents(row.shortage) - target.lines.reduce((sum, line) => sum + stagedAmountCents(line.amount), 0);
            return <option key={target.targetId} value={target.targetId}>{monthLabel(row.month)} · {row.account} · {row.name} · {left < 0 ? `${money(-left / 100)} overfunded` : `${money(left / 100)} still to fund`}</option>;
          })}
        </select></label>
        {focused && focusedRow ? <div className="varianceDrawerSection">
          <p><strong>{money(focusedFunded / 100)} of {money(focusedShortage / 100)} allocated</strong>{focusedFunded > focusedShortage ? ` · ${money((focusedFunded - focusedShortage) / 100)} overfunded` : ""}</p>
          {focused.lines.length ? <div className="tableWrap"><table><thead><tr><th scope="col">Selected source</th><th scope="col">Transfer amount</th><th scope="col">Source balance after allocations</th><th scope="col">Actions</th></tr></thead><tbody>
            {focused.lines.map((line, index) => {
              const source = sourceMap.get(line.sourceId);
              const remaining = source ? toCents(source.available) - (sourceUsed.get(source.id) ?? 0) : 0;
              const over = remaining < 0;
              return <tr key={line.sourceId}><th scope="row">{source?.label}</th>
                <td><input aria-label={`Transfer amount from ${source?.label ?? `source ${index + 1}`}`} aria-invalid={over || undefined} type="number" min="0.01" step="0.01" value={line.amount}
                  onChange={(event) => editTarget(focused.targetId, (target) => ({ ...target, lines: target.lines.map((entry, i) => i === index ? { ...entry, amount: event.target.value } : entry) }))} /></td>
                <td>{over ? <span className="errorNote">{money(-remaining / 100)} over available</span> : money(remaining / 100)}</td>
                <td><div className="buttonCluster"><button type="button" className="tinyButton" onClick={() => setSourcePicker(index)}>Change</button>
                  <button type="button" className="tinyButton" onClick={() => {
                    setSourcePicker(null);
                    editTarget(focused.targetId, (target) => ({ ...target, lines: target.lines.filter((_, i) => i !== index) }));
                  }}>Remove</button></div></td>
              </tr>;
            })}
          </tbody></table></div> : null}
          <button type="button" className="tinyButton" disabled={focused.lines.length >= 20 || sourcePicker === "add"}
            onClick={() => setSourcePicker("add")}>{focused.lines.length ? "Add another source" : "Find a funding source"}</button>
          {sourcePicker !== null ? <MonthEndSourcePicker key={`${focused.targetId}:${sourcePicker}`} sources={review.sources}
            target={{ organizationId: organization, account: focusedRow.account, month: focusedRow.month }}
            used={replacing ? stagedSourceTotals(transfers, { targetId: focused.targetId, index: replaceIndex }) : sourceUsed}
            excluded={new Set([...chosenTargetIds, ...focused.lines.filter((_, i) => i !== replaceIndex).map((line) => line.sourceId)])}
            remainingNeed={pickerNeed} onClose={() => setSourcePicker(null)} onChoose={(source, cents) => {
              if (cents <= 0) return;
              const line = { sourceId: source.id, amount: (cents / 100).toFixed(2), note: replacing?.sourceId === source.id ? replacing.note : "" };
              editTarget(focused.targetId, (target) => ({ ...target, lines: replacing ? target.lines.map((entry, i) => i === replaceIndex ? line : entry) : [...target.lines, line] }));
              setSourcePicker(cents < pickerNeed && focused.lines.length + (replacing ? 0 : 1) < 20 ? "add" : null);
            }} /> : null}
        </div> : null}
      </> : null}
      <div className="buttonCluster"><button type="button" className="tinyButton" onClick={() => go(0)}>Back</button><button type="button" className="buttonLink buttonPrimary" onClick={() => go(2)}>Continue to narratives</button></div>
    </> : null}
    {step === 2 ? <>
      <h2>Add one narrative per target</h2>
      <p>Explain why the month is short and why the proposed funding sources are appropriate. Source notes are optional.</p>
      {transfers.map((target) => {
        const row = targetMap.get(target.targetId)!;
        return <fieldset key={target.targetId}><legend>{monthLabel(row.month)} · {row.account} · {row.name}</legend>
          <label>Target narrative<textarea maxLength={1000} value={target.narrative} onChange={(event) => editTarget(target.targetId, (item) => ({ ...item, narrative: event.target.value }))} /></label>
          {target.lines.map((line, index) => <label key={index}>Optional note: {sourceMap.get(line.sourceId)?.label} · {money(Number(line.amount))}
            <input maxLength={500} value={line.note} onChange={(event) => editTarget(target.targetId, (item) => ({ ...item, lines: item.lines.map((entry, i) => i === index ? { ...entry, note: event.target.value } : entry) }))} />
          </label>)}
        </fieldset>;
      })}
      <div className="buttonCluster"><button type="button" className="tinyButton" onClick={() => go(1)}>Back</button><button type="button" className="buttonLink buttonPrimary" onClick={() => go(3)}>Review workbook</button></div>
    </> : null}
    {step === 3 ? <>
      <h2>Review and export for Finance</h2>
      <p>{transfers.length} targets · {transfers.reduce((sum, item) => sum + item.lines.length, 0)} source lines · {money(transfers.reduce((sum, item) => sum + (targetMap.get(item.targetId)?.shortage ?? 0), 0))} total.</p>
      {mismatches ? <p>{mismatches} flagged comparison rows are excluded.</p> : null}
      {transfers.map((target) => {
        const row = targetMap.get(target.targetId)!;
        return <section key={target.targetId}><h3>{monthLabel(row.month)} · {row.account} · {money(row.shortage)}</h3><p>{target.narrative}</p>
          <ul>{target.lines.map((line) => <li key={line.sourceId}>{sourceMap.get(line.sourceId)?.label} → {money(Number(line.amount))}{line.note ? ` · ${line.note}` : ""}</li>)}</ul></section>;
      })}
      {exported ? <div className="buttonCluster">
        <a className="buttonLink buttonPrimary" href={exported.downloadUrl}>Download Finance Excel</a>
        <Link className="buttonLink" href={`/variance?fiscalYearId=${encodeURIComponent(fiscalYearId)}&varianceId=${encodeURIComponent(exported.id)}`}>Open saved draft</Link>
        <p role="status">Saved as a draft. Nothing was sent or posted.</p>
      </div> : <div className="buttonCluster">
        <button type="button" className="tinyButton" disabled={busy} onClick={() => go(2)}>Back</button>
        <button type="button" className="buttonLink buttonPrimary" disabled={busy} onClick={() => void prepare()}>{busy ? "Rechecking balances…" : "Save draft and prepare Excel"}</button>
      </div>}
    </> : null}
  </div>;
}
