import Link from "next/link";
import { redirect } from "next/navigation";
import { getAccessContext } from "@/lib/access";
import { getFiscalYearOptions, getFiscalYearOrganizationOptions } from "@/lib/db";
import { resolveRequestedFiscalYearId } from "@/lib/fiscal-year-context";
import { wizardMonthStarts } from "@/lib/month-end-variance-wizard";
import { MonthEndVarianceWizard } from "./wizard";

export default async function MonthEndPage({ searchParams }: {
  searchParams: Promise<{ fiscalYearId?: string; organizationId?: string }>;
}) {
  const access = await getAccessContext();
  if (!access.userId) redirect("/login");
  if (!["admin", "project_manager"].includes(access.role)) redirect("/my-budget");
  const query = await searchParams;
  const years = await getFiscalYearOptions();
  const fiscalYearId = resolveRequestedFiscalYearId(years, query.fiscalYearId ?? "");
  const selected = years.find((year) => year.id === fiscalYearId);
  const options = await getFiscalYearOrganizationOptions(fiscalYearId);
  const organizations = options.map(({ id, label }) => ({ id, label }));
  return <section>
    <header className="sectionHeader">
      <p className="eyebrow">Institutional Budget</p><h1>Month-End Variance Wizard</h1>
      <p className="heroSubtitle">Compare Banner first, then prepare an Excel workbook for verified posted shortages. The wizard never sends or posts a transfer.</p>
      <Link className="buttonLink" href={`/institutional-budget?fiscalYearId=${encodeURIComponent(fiscalYearId)}`}>Back to Institutional Budget</Link>
    </header>
    <article className="panel">
      <form method="get" className="inlineFilters">
        <label>Fiscal Year<select name="fiscalYearId" defaultValue={fiscalYearId}>{years.map((year) => <option key={year.id} value={year.id}>{year.name}</option>)}</select></label>
        <button className="buttonLink" type="submit">Apply fiscal year</button>
      </form>
    </article>
    {selected?.startDate && organizations.length ? <MonthEndVarianceWizard key={fiscalYearId} fiscalYearId={fiscalYearId}
      months={wizardMonthStarts(selected.startDate)} organizations={organizations}
      initialOrganization={organizations.find((org) => org.id === query.organizationId)?.id ?? ""} /> :
      <p>No fiscal year with an accessible organization is selected.</p>}
  </section>;
}
