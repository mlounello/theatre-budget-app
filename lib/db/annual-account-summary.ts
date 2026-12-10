import { summarizeAnnualAccounts } from "@/lib/annual-account-summary";
import { asNumber } from "@/lib/db/shared";
import { getSupabaseServerClient } from "@/lib/supabase-server";

async function readAll<T>(fetchPage: (from: number, to: number) => PromiseLike<{
  data: T[] | null;
  error: unknown;
}>): Promise<T[]> {
  const result: T[] = [];
  // Stay below PostgREST's response limit, including across monthly plan buckets.
  const size = 500;
  for (let from = 0; ; from += size) {
    const { data, error } = await fetchPage(from, from + size - 1);
    if (error) throw error;
    if (!data?.length) return result;
    result.push(...data);
    if (data.length < size) return result;
  }
}

export async function getAnnualAccountSummary(fiscalYearId: string, organizationIds: string[]) {
  if (!fiscalYearId || organizationIds.length === 0) return [];
  const supabase = await getSupabaseServerClient();
  const [accounts, plans, variances, actuals, unallocated] = await Promise.all([
    readAll((from, to) => supabase.from("account_codes").select("id, code, name, is_revenue")
      .order("id").range(from, to)),
    readAll((from, to) => supabase.from("budget_plans").select("id, organization_id, account_code_id, annual_amount")
      .eq("fiscal_year_id", fiscalYearId).in("organization_id", organizationIds).order("id").range(from, to)),
    readAll((from, to) => supabase.from("v_institutional_monthly_budget_availability")
      .select("budget_plan_month_id, organization_id, account_code_id, approved_incoming_variance_amount, approved_outgoing_variance_amount")
      .eq("fiscal_year_id", fiscalYearId).in("organization_id", organizationIds)
      .order("budget_plan_month_id").range(from, to)),
    readAll((from, to) => supabase.from("v_actuals_by_banner_code")
      .select("organization_id, banner_account_code, posted_total, enc_total")
      .eq("fiscal_year_id", fiscalYearId).in("organization_id", organizationIds)
      .order("organization_id").order("project_id").order("banner_account_code").range(from, to)),
    // The Banner view tracks allocation children. Include direct/legacy purchases
    // only when no allocation exists so a split is never also counted at the parent.
    readAll((from, to) => supabase.from("purchases")
      .select("id, organization_id, banner_account_code_id, status, posted_amount, encumbered_amount, purchase_allocations(id)")
      .eq("fiscal_year_id", fiscalYearId).in("organization_id", organizationIds)
      .eq("budget_tracked", true).in("status", ["posted", "encumbered"])
      .is("purchase_allocations", null).order("id").range(from, to))
  ]);
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const accountByCode = new Map(accounts.map((account) => [account.code, account]));
  const rows = summarizeAnnualAccounts([
    ...plans.flatMap((plan) => {
      const account = accountById.get(plan.account_code_id);
      return account && !account.is_revenue ? [{
        organizationId: plan.organization_id, accountCode: account.code, budget: asNumber(plan.annual_amount)
      }] : [];
    }),
    ...variances.flatMap((variance) => {
      const account = accountById.get(variance.account_code_id ?? "");
      return variance.organization_id && account && !account.is_revenue ? [{
        organizationId: variance.organization_id, accountCode: account.code,
        variance: asNumber(variance.approved_incoming_variance_amount) - asNumber(variance.approved_outgoing_variance_amount)
      }] : [];
    }),
    ...actuals.flatMap((actual) => actual.organization_id && actual.banner_account_code &&
      !accountByCode.get(actual.banner_account_code)?.is_revenue ? [{
        organizationId: actual.organization_id, accountCode: actual.banner_account_code,
        ytd: asNumber(actual.posted_total), enc: asNumber(actual.enc_total)
      }] : []),
    ...unallocated.flatMap((purchase) => {
      const account = accountById.get(purchase.banner_account_code_id ?? "");
      return purchase.organization_id && !account?.is_revenue ? [{
        organizationId: purchase.organization_id, accountCode: account?.code ?? "UNASSIGNED",
        ytd: purchase.status === "posted" ? asNumber(purchase.posted_amount) : 0,
        enc: purchase.status === "encumbered" ? asNumber(purchase.encumbered_amount) : 0
      }] : [];
    })
  ]);
  return rows.filter((row) => row.hasPlan || row.ytd || row.enc || row.variance)
    .map((row) => ({ ...row, accountName: accountByCode.get(row.accountCode)?.name ?? "Unassigned" }));
}
