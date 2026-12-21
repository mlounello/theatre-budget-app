"use client";

import { useId, useState } from "react";
import { formatCurrency } from "@/lib/format";
import { browseWizardSources, type WizardSourceBucket, type WizardSourceSort } from "@/lib/month-end-variance-wizard";

const pageSize = 8;
const shortMonth = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
export const sourceMonthLabel = (month: string) => shortMonth.format(new Date(`${month}T00:00:00Z`));
const money = (cents: number) => formatCurrency(cents / 100);

export function MonthEndSourcePicker({ sources, target, used, excluded, remainingNeed, onChoose, onClose }: {
  sources: WizardSourceBucket[];
  target: { organizationId: string; account: string; month: string };
  used: Map<string, number>;
  excluded: Set<string>;
  remainingNeed: number;
  onChoose: (source: WizardSourceBucket, cents: number) => void;
  onClose: () => void;
}) {
  const heading = useId();
  const [query, setQuery] = useState("");
  const [organizationId, setOrganizationId] = useState("");
  const [month, setMonth] = useState("");
  const [sort, setSort] = useState<WizardSourceSort>("recommended");
  const [showDepleted, setShowDepleted] = useState(false);
  const [requestedPage, setPage] = useState(0);
  const orgs = [...new Map(sources.map((source) => [source.organizationId, source.orgCode])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const months = [...new Set(sources.map((source) => source.month))].sort();
  const rows = browseWizardSources(sources, target, used, excluded, { query, organizationId, month, sort, showDepleted });
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
  const activeRows = rows.slice(page * pageSize, (page + 1) * pageSize);
  const reset = () => { setQuery(""); setOrganizationId(""); setMonth(""); setSort("recommended"); setShowDepleted(false); setPage(0); };

  return <section className="varianceDrawerSection" aria-labelledby={heading}>
    <div className="buttonCluster"><h3 id={heading}>Choose a funding source</h3><button type="button" className="tinyButton" onClick={onClose}>Close source picker</button></div>
    <p>Suggested sources start with the same account in this organization in nearby months. All eligible fiscal-year sources are available below. Remaining balances already subtract amounts allocated elsewhere in this wizard.</p>
    {remainingNeed > 0 ? <p>Still to fund: <strong>{money(remainingNeed)}</strong>. Choosing a source uses only what’s needed, up to its remaining balance.</p> : <p>This target is fully funded. To split it differently, reduce a selected amount or choose Change next to that source.</p>}
    <div className="inlineFilters">
      <label>Search sources<input value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="E.g. 2AC230 Scenic Oct" /></label>
      <label>Source organization<select value={organizationId} onChange={(event) => { setOrganizationId(event.target.value); setPage(0); }}>
        <option value="">All organizations</option>{orgs.map(([id, code]) => <option value={id} key={id}>{code}</option>)}
      </select></label>
      <label>Source month<select value={month} onChange={(event) => { setMonth(event.target.value); setPage(0); }}>
        <option value="">All months</option>{months.map((value) => <option value={value} key={value}>{sourceMonthLabel(value)}</option>)}
      </select></label>
      <label>Sort sources<select value={sort} onChange={(event) => { setSort(event.target.value as WizardSourceSort); setPage(0); }}>
        <option value="recommended">Suggested first</option><option value="remaining">Most remaining</option><option value="month">Month (earliest first)</option><option value="account">Account code</option>
      </select></label>
    </div>
    <div className="buttonCluster"><label className="checkboxLabel"><input type="checkbox" checked={showDepleted} onChange={(event) => { setShowDepleted(event.target.checked); setPage(0); }} />Show fully allocated sources</label>
      <button type="button" className="tinyButton" onClick={reset}>Reset source filters</button></div>
    <p role="status">{rows.length ? `${page * pageSize + 1}–${page * pageSize + activeRows.length} of ${rows.length} funding sources` : "No funding sources match these filters."}</p>
    {activeRows.length ? <div className="tableWrap"><table><thead><tr><th scope="col">Org / Account</th><th scope="col">Month</th><th scope="col">Allocated here</th><th scope="col">Remaining</th><th scope="col">Open ENC</th><th scope="col">Reserved for payroll</th><th scope="col">Action</th></tr></thead><tbody>
      {activeRows.map((source) => <tr key={source.id}>
        <th scope="row">{source.orgCode} / {source.account} · {source.accountName}{source.rank === 0 ? <div><small>Same org and account</small></div> : null}</th>
        <td>{sourceMonthLabel(source.month)}</td><td>{money(source.stagedCents)}</td><td>{money(Math.max(0, source.remainingCents))}</td><td>{formatCurrency(source.enc)}</td><td>{formatCurrency(source.payrollReserve ?? 0)}</td>
        <td><button type="button" className="tinyButton" disabled={source.remainingCents <= 0 || remainingNeed <= 0}
          aria-label={`Use ${source.orgCode} ${source.account} ${sourceMonthLabel(source.month)}`}
          onClick={() => onChoose(source, Math.min(remainingNeed, source.remainingCents))}>Use source</button></td>
      </tr>)}
    </tbody></table></div> : null}
    {rows.length > pageSize ? <div className="buttonCluster" aria-label="Source pages">
      <button type="button" className="tinyButton" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous sources</button>
      <button type="button" className="tinyButton" disabled={(page + 1) * pageSize >= rows.length} onClick={() => setPage(page + 1)}>Next sources</button>
    </div> : null}
  </section>;
}
