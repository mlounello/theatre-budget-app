import { redirect } from "next/navigation";
import { getAccessContext } from "@/lib/access";
import { getFiscalYearOptions } from "@/lib/db";
import { resolveRequestedFiscalYearId } from "@/lib/fiscal-year-context";
import { getSupabaseServerClient } from "@/lib/supabase-server";
import { VarianceCenterClient, type SourceCandidate, type VarianceRow } from "@/app/variance/variance-center-client";
import { FilterToolbar } from "@/components/ui/toolbars";

function moneyLabel(value: string | number | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export default async function VariancePage({
  searchParams
}: {
  searchParams?: Promise<{
    fiscalYearId?: string;
  }>;
}) {
  const access = await getAccessContext();
  if (!access.userId) redirect("/login");
  if (!["admin", "project_manager"].includes(access.role)) redirect("/my-budget");

  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const requestedFiscalYearId = (resolvedSearchParams?.fiscalYearId ?? "").trim();

  const fiscalYearOptions = await getFiscalYearOptions();
  const fiscalYearId = resolveRequestedFiscalYearId(fiscalYearOptions, requestedFiscalYearId, { allowAll: true });

  const supabase = await getSupabaseServerClient();
  let varianceQuery = supabase
    .from("variance_requests")
    .select(
      "id, status, reason, total_transfer_amount, generated_file_url, created_at, triggering_purchase_id, target_budget_plan_month_id, fiscal_years(name), purchases(id, title, projects(name)), variance_request_lines(id)"
    )
    .order("created_at", { ascending: false });
  if (fiscalYearId && fiscalYearId !== "all") varianceQuery = varianceQuery.eq("fiscal_year_id", fiscalYearId);
  const { data: varianceData, error: varianceError } = await varianceQuery;
  if (varianceError) throw varianceError;

  const varianceIds = ((varianceData ?? []) as Array<{ id?: string | null }>).map((row) => row.id).filter((id): id is string => Boolean(id));

  const { data: targetData, error: targetError } =
    varianceIds.length > 0
      ? await supabase
          .from("variance_request_targets")
          .select("id, variance_request_id, budget_plan_month_id, shortage_amount, narrative, created_at")
          .in("variance_request_id", varianceIds)
          .order("created_at", { ascending: true })
      : { data: [], error: null };
  if (targetError) throw targetError;

  const targetBucketIds = [
    ...new Set(
      [
        ...(varianceData ?? [])
        .map((row) => (row.target_budget_plan_month_id as string | null) ?? null)
        .filter((id): id is string => Boolean(id)),
        ...((targetData ?? []) as Array<{ budget_plan_month_id?: string | null }>)
          .map((row) => row.budget_plan_month_id ?? null)
          .filter((id): id is string => Boolean(id))
      ]
    )
  ];
  const { data: targetBucketData, error: targetBucketError } =
    targetBucketIds.length > 0
      ? await supabase
          .from("v_monthly_variance_budget")
          .select("budget_plan_month_id, fiscal_year_id, organization_id, org_code, account_code, account_name, month_start, official_available_amount")
          .in("budget_plan_month_id", targetBucketIds)
      : { data: [], error: null };
  if (targetBucketError) throw targetBucketError;
  const targetBucketById = new Map(
    ((targetBucketData ?? []) as Array<{
      budget_plan_month_id?: string | null;
      fiscal_year_id?: string | null;
      organization_id?: string | null;
      org_code?: string | null;
      account_code?: string | null;
      account_name?: string | null;
      month_start?: string | null;
      official_available_amount?: string | number | null;
    }>).map((row) => [row.budget_plan_month_id as string, row] as const)
  );

  const { data: sourceLineData, error: sourceLineError } =
    varianceIds.length > 0
      ? await supabase
          .from("variance_request_lines")
          .select("id, variance_request_id, from_budget_plan_month_id, to_budget_plan_month_id, transfer_amount, narrative, cross_org_override, created_at")
          .in("variance_request_id", varianceIds)
          .order("created_at", { ascending: true })
      : { data: [], error: null };
  if (sourceLineError) throw sourceLineError;

  const sourceLineBucketIds = [
    ...new Set(
      ((sourceLineData ?? []) as Array<{ from_budget_plan_month_id?: string | null; to_budget_plan_month_id?: string | null }>)
        .flatMap((row) => [row.from_budget_plan_month_id ?? null, row.to_budget_plan_month_id ?? null])
        .filter((id): id is string => Boolean(id))
    )
  ];
  const { data: sourceLineBucketData, error: sourceLineBucketError } =
    sourceLineBucketIds.length > 0
      ? await supabase
          .from("v_institutional_monthly_budget_availability")
          .select("budget_plan_month_id, org_code, account_code, account_name, month_start")
          .in("budget_plan_month_id", sourceLineBucketIds)
      : { data: [], error: null };
  if (sourceLineBucketError) throw sourceLineBucketError;
  const sourceLineBucketById = new Map(
    ((sourceLineBucketData ?? []) as Array<{
      budget_plan_month_id?: string | null;
      org_code?: string | null;
      account_code?: string | null;
      account_name?: string | null;
      month_start?: string | null;
    }>).map((row) => [row.budget_plan_month_id as string, row] as const)
  );
  const linesByVarianceId = new Map<string, VarianceRow["sourceLines"]>();
  for (const line of (sourceLineData ?? []) as Array<{
    id?: string | null;
    variance_request_id?: string | null;
    from_budget_plan_month_id?: string | null;
    to_budget_plan_month_id?: string | null;
    transfer_amount?: string | number | null;
    narrative?: string | null;
    cross_org_override?: boolean | null;
  }>) {
    const varianceRequestId = line.variance_request_id ?? "";
    const bucket = sourceLineBucketById.get(line.from_budget_plan_month_id ?? "");
    const targetBucket = sourceLineBucketById.get(line.to_budget_plan_month_id ?? "");
    const sourceLine = {
      id: line.id ?? "",
      budgetPlanMonthId: line.from_budget_plan_month_id ?? "",
      targetBudgetPlanMonthId: line.to_budget_plan_month_id ?? "",
      label: bucket
        ? [bucket.org_code, bucket.account_code, bucket.account_name, bucket.month_start ? String(bucket.month_start).slice(0, 7) : null]
            .filter(Boolean)
            .join(" | ")
        : "Source bucket",
      targetLabel: targetBucket
        ? [targetBucket.org_code, targetBucket.account_code, targetBucket.account_name, targetBucket.month_start ? String(targetBucket.month_start).slice(0, 7) : null]
            .filter(Boolean)
            .join(" | ")
        : "Target bucket",
      amount: moneyLabel(line.transfer_amount),
      narrative: line.narrative ?? null,
      crossOrgOverride: Boolean(line.cross_org_override)
    };
    if (!linesByVarianceId.has(varianceRequestId)) linesByVarianceId.set(varianceRequestId, []);
    linesByVarianceId.get(varianceRequestId)!.push(sourceLine);
  }

  const targetsByVarianceId = new Map<string, VarianceRow["targetLines"]>();
  for (const target of (targetData ?? []) as Array<{
    id?: string | null;
    variance_request_id?: string | null;
    budget_plan_month_id?: string | null;
    shortage_amount?: string | number | null;
    narrative?: string | null;
  }>) {
    const varianceRequestId = target.variance_request_id ?? "";
    const bucket = targetBucketById.get(target.budget_plan_month_id ?? "");
    const targetLine = {
      id: target.id ?? "",
      budgetPlanMonthId: target.budget_plan_month_id ?? "",
      fiscalYearId: (bucket?.fiscal_year_id as string | null | undefined) ?? null,
      organizationId: (bucket?.organization_id as string | null | undefined) ?? null,
      shortageAmount: moneyLabel(target.shortage_amount),
      narrative: target.narrative ?? null,
      currentShortage: bucket ? Math.max(0, -moneyLabel(bucket.official_available_amount)) : null,
      label: bucket
        ? [bucket.org_code, bucket.account_code, bucket.account_name, bucket.month_start ? String(bucket.month_start).slice(0, 7) : null]
            .filter(Boolean)
            .join(" | ")
        : "Target bucket"
    };
    if (!targetsByVarianceId.has(varianceRequestId)) targetsByVarianceId.set(varianceRequestId, []);
    targetsByVarianceId.get(varianceRequestId)!.push(targetLine);
  }

  const variances: VarianceRow[] = (varianceData ?? []).map((row) => {
    const fiscalYear = row.fiscal_years as { name?: string | null } | null;
    const purchase = row.purchases as { title?: string | null; projects?: { name?: string | null } | null } | null;
    const lines = (row.variance_request_lines as Array<{ id?: string }> | null) ?? [];
    const targetBucket = targetBucketById.get((row.target_budget_plan_month_id as string | null) ?? "");
    let targetLines = targetsByVarianceId.get(row.id as string) ?? [];
    if (targetLines.length === 0 && targetBucket) {
      targetLines = [
        {
          id: `${row.id as string}:target`,
          budgetPlanMonthId: (row.target_budget_plan_month_id as string | null) ?? "",
          fiscalYearId: (targetBucket.fiscal_year_id as string | null | undefined) ?? null,
          organizationId: (targetBucket.organization_id as string | null | undefined) ?? null,
          shortageAmount: Math.abs(Math.min(moneyLabel(targetBucket.official_available_amount), 0)),
          narrative: null,
          currentShortage: Math.max(0, -moneyLabel(targetBucket.official_available_amount)),
          label: [targetBucket.org_code, targetBucket.account_code, targetBucket.account_name, targetBucket.month_start ? String(targetBucket.month_start).slice(0, 7) : null]
            .filter(Boolean)
            .join(" | ")
        }
      ];
    }
    const targetShortage = targetLines.length > 0
      ? targetLines.reduce((sum, target) => sum + target.shortageAmount, 0)
      : targetBucket
      ? Math.abs(Math.min(moneyLabel(targetBucket.official_available_amount), 0))
      : moneyLabel(row.total_transfer_amount as string | number | null);
    const sourceLines = linesByVarianceId.get(row.id as string) ?? [];
    const totalSourced = sourceLines.reduce((sum, line) => sum + line.amount, 0);
    return {
      id: row.id as string,
      status: (row.status as string | null) ?? "draft",
      reason: (row.reason as string | null) ?? null,
      totalTransferAmount: moneyLabel(row.total_transfer_amount as string | number | null),
      targetShortage,
      totalSourced,
      createdAt: (row.created_at as string | null) ?? "",
      purchaseTitle: (purchase?.title as string | null | undefined) ?? null,
      legacyPurchaseDraft: Boolean(row.triggering_purchase_id),
      projectName: (purchase?.projects?.name as string | null | undefined) ?? null,
      fiscalYearName: (fiscalYear?.name as string | null | undefined) ?? null,
      targetFiscalYearId: (targetBucket?.fiscal_year_id as string | null | undefined) ?? null,
      targetOrganizationId: (targetBucket?.organization_id as string | null | undefined) ?? null,
      targetLabel: targetBucket
        ? [targetBucket.org_code, targetBucket.account_code, targetBucket.account_name, targetBucket.month_start ? String(targetBucket.month_start).slice(0, 7) : null]
            .filter(Boolean)
            .join(" | ")
        : null,
      targetLines,
      lineCount: lines.length,
      sourceLines,
      generatedFileUrl: (row.generated_file_url as string | null) ?? null
    };
  });

  type SourceCandidateRow = {
    budget_plan_month_id?: string | null;
    fiscal_year_id?: string | null;
    fiscal_year_name?: string | null;
    organization_id?: string | null;
    org_code?: string | null;
    organization_name?: string | null;
    account_code?: string | null;
    account_name?: string | null;
    month_start?: string | null;
    official_available_amount?: string | number | null;
    projected_available_amount?: string | number | null;
    open_enc_amount?: string | number | null;
  };

  let sourceQuery = supabase.from("v_monthly_variance_budget")
    .select("budget_plan_month_id,fiscal_year_id,fiscal_year_name,organization_id,org_code,organization_name,account_code,account_name,month_start,official_available_amount,projected_available_amount,open_enc_amount")
    .not("budget_plan_month_id", "is", null).eq("is_revenue", false)
    .gt("official_available_amount", 0).gt("projected_available_amount", 0).order("budget_plan_month_id");
  if (fiscalYearId && fiscalYearId !== "all") sourceQuery = sourceQuery.eq("fiscal_year_id", fiscalYearId);
  const sourceData: SourceCandidateRow[] = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await sourceQuery.range(from, from + 499);
    if (error) throw error;
    sourceData.push(...(data ?? []));
    if ((data?.length ?? 0) < 500) break;
  }
  const sourceCandidates: SourceCandidate[] = sourceData.map((row) => ({
    budgetPlanMonthId: row.budget_plan_month_id as string,
    fiscalYearId: (row.fiscal_year_id as string | null) ?? null,
    fiscalYearName: (row.fiscal_year_name as string | null) ?? null,
    organizationId: (row.organization_id as string | null) ?? null,
    orgCode: (row.org_code as string | null) ?? null,
    organizationName: (row.organization_name as string | null) ?? null,
    accountCode: (row.account_code as string | null) ?? null,
    accountName: (row.account_name as string | null) ?? null,
    monthStart: (row.month_start as string | null) ?? null,
    available: moneyLabel(row.official_available_amount as string | number | null),
    projectedAvailable: moneyLabel(row.projected_available_amount as string | number | null),
    openEnc: moneyLabel(row.open_enc_amount),
    label: [
      row.fiscal_year_name,
      row.org_code,
      row.account_code,
      row.account_name,
      row.month_start ? String(row.month_start).slice(0, 7) : null
    ]
      .filter(Boolean)
      .join(" | ")
  }));

  return (
    <section>
      <header className="sectionHeader">
        <p className="eyebrow">Institutional Budget</p>
        <h1>Variance Center</h1>
        <p className="heroSubtitle">
          Move available expense budget between any organizations, accounts, and months in the same fiscal year, then route each variance through review, approval, and posting.
        </p>
      </header>

      <article className="panel">
        <FilterToolbar label="Variance filters">
          <form method="get" className="inlineFilters">
            <label>
              Fiscal Year
              <select name="fiscalYearId" defaultValue={fiscalYearId}>
                <option value="all">All fiscal years</option>
                {fiscalYearOptions.map((fy) => (
                  <option key={fy.id} value={fy.id}>
                    {fy.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="buttonLink" type="submit">Apply</button>
          </form>
          <p className="helperText">Source search appears inside the selected variance.</p>
        </FilterToolbar>
      </article>

      <VarianceCenterClient variances={variances} sourceCandidates={sourceCandidates} canApprove={access.role === "admin"} />
    </section>
  );
}
