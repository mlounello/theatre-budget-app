"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getAccessContext } from "@/lib/access";
import { getSupabaseServerClient } from "@/lib/supabase-server";

async function createMonthlyVariance(ids: FormDataEntryValue[], returnTo: FormDataEntryValue | null) {
  const access = await getAccessContext();
  if (!access.userId || !["admin", "project_manager"].includes(access.role)) {
    throw new Error("Only Admin or Project Manager can create variance drafts.");
  }
  const selected = [...new Set(ids.map(String).map((id) => id.trim()).filter(Boolean))];
  const rawReturn = String(returnTo ?? "");
  const returnParams = new URLSearchParams(rawReturn);
  const bounce = (message: string) => {
    returnParams.set("varianceError", message);
    redirect(`/institutional-budget?${returnParams}`);
  };
  if (!selected.length) return bounce("Select at least one posted monthly shortage.");
  const supabase = await getSupabaseServerClient();
  const { data, error } = await supabase.rpc("create_monthly_variance", { p_bucket_ids: selected });
  if (error || !data) return bounce(error?.message ?? "Could not create the variance.");
  revalidatePath("/institutional-budget");
  revalidatePath("/variance");
  revalidatePath("/");
  const fiscalYear = returnParams.get("fiscalYearId");
  redirect(`/variance?${new URLSearchParams({ varianceId: data, ...(fiscalYear ? { fiscalYearId: fiscalYear } : {}) })}`);
}

export async function createVarianceFromBucketAction(form: FormData) {
  const id = form.get("singleBudgetPlanMonthId");
  return createMonthlyVariance(id ? [id] : [], form.get("returnParams"));
}

export async function createBulkVarianceFromBucketsAction(form: FormData) {
  return createMonthlyVariance(form.getAll("budgetPlanMonthId"), form.get("returnParams"));
}
