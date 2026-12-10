import Link from "next/link";
import { redirect } from "next/navigation";
import { ResponsiveDataTable } from "@/components/ui/responsive-data-table";
import { getAccessContext } from "@/lib/access";
import { getFiscalYearOptions, getFiscalYearOrganizationOptions } from "@/lib/db";
import { getAnnualAccountSummary } from "@/lib/db/annual-account-summary";
import { resolveRequestedFiscalYearId } from "@/lib/fiscal-year-context";
import { formatCurrency } from "@/lib/format";

export default async function AnnualAccountReport({
  searchParams
}: {
  searchParams: Promise<{ fiscalYearId?: string; organizationId?: string }>;
}) {
  const access = await getAccessContext();
  if (!access.userId) redirect("/login");
  if (!["admin", "project_manager"].includes(access.role)) redirect("/my-budget");

  const [params, fiscalYears] = await Promise.all([searchParams, getFiscalYearOptions()]);
  const fiscalYearId = resolveRequestedFiscalYearId(fiscalYears, params.fiscalYearId);
  const organizations = (fiscalYearId ? await getFiscalYearOrganizationOptions(fiscalYearId) : [])
    .filter((organization) => access.role === "admin" || access.scopes.some((scope) =>
      ["admin", "project_manager"].includes(scope.scopeRole) &&
      !scope.projectId && !scope.productionCategoryId &&
      Boolean(scope.fiscalYearId || scope.organizationId) &&
      (!scope.fiscalYearId || scope.fiscalYearId === fiscalYearId) &&
      (!scope.organizationId || scope.organizationId === organization.id)
    ));
  const selectedOrganization = organizations.find((organization) => organization.id === params.organizationId);
  const shownOrganizations = selectedOrganization ? [selectedOrganization] : organizations;
  const rows = await getAnnualAccountSummary(fiscalYearId, shownOrganizations.map((organization) => organization.id));
  const rowsByOrganization = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = rowsByOrganization.get(row.organizationId) ?? [];
    group.push(row);
    rowsByOrganization.set(row.organizationId, group);
  }
  const showVariance = rows.some((row) => row.variance !== 0);

  return (
    <section>
      <header className="sectionHeader">
        <p className="eyebrow">Reports · <Link href={`/reports?fiscalYearId=${encodeURIComponent(fiscalYearId)}`}>Reports Hub</Link></p>
        <h1>Annual Budget by Account</h1>
        <p className="heroSubtitle">See the full-year expense budget, posted spending, open encumbrances, and what’s left for each department and Banner account.</p>
      </header>
      <article className="panel">
        <form method="get" className="inlineEditForm">
          <label>Fiscal Year
            <select name="fiscalYearId" defaultValue={fiscalYearId}>
              {fiscalYears.map((year) => <option key={year.id} value={year.id}>{year.name}</option>)}
            </select>
          </label>
          <label>Department / Organization
            <select name="organizationId" defaultValue={selectedOrganization?.id ?? ""}>
              <option value="">All accessible departments</option>
              {organizations.map((org) => <option key={org.id} value={org.id}>{org.orgCode} · {org.name}</option>)}
            </select>
          </label>
          <button type="submit" className="buttonLink buttonPrimary">Apply</button>
        </form>
        <p className="helperText">Remaining = annual institutional budget + net approved variances − posted spending (YTD) − open commitments (ENC). Pending card charges, requests, and revenue are not included. These figures reflect what’s recorded in the app.</p>
      </article>
      {shownOrganizations.length === 0 ? <p className="panel">No department-wide budget access for this fiscal year.</p> : null}
      {shownOrganizations.map((org) => {
        const accountRows = (rowsByOrganization.get(org.id) ?? []).sort((a, b) => a.accountCode.localeCompare(b.accountCode));
        const heading = `${org.orgCode} · ${org.name}`;
        return (
          <article className="panel" key={org.id}>
            <h2>{heading}</h2>
            <ResponsiveDataTable<typeof rows[number]>
              label={`${heading} annual expense accounts`}
              rows={accountRows}
              rowKey={(row) => row.key}
              emptyMessage="No annual expense budgets or posted/encumbered activity."
              columns={[
                { key: "account", label: "Account", render: (row) => <><strong>{row.accountCode}</strong> · {row.accountName}</> },
                { key: "budget", label: "Budgeted", numeric: true, render: (row) => row.hasPlan ? formatCurrency(row.budget) : "No budget" },
                ...(showVariance ? [{
                  key: "variance", label: "Net Approved Variance", numeric: true,
                  render: (row: typeof rows[number]) => formatCurrency(row.variance)
                }] : []),
                { key: "ytd", label: "Spent (YTD)", numeric: true, render: (row) => formatCurrency(row.ytd) },
                { key: "enc", label: "Committed (ENC)", numeric: true, render: (row) => formatCurrency(row.enc) },
                { key: "remaining", label: "Remaining", numeric: true, render: (row) => (
                  <strong className={row.remaining < 0 ? "negative" : undefined}>{formatCurrency(row.remaining)}</strong>
                ) }
              ]}
            />
          </article>
        );
      })}
    </section>
  );
}
