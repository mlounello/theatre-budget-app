export function validateHiringBannerPosting({ date, amount, reference, expectedAmount, startDate, endDate, today }: {
  date: string; amount: string; reference: string; expectedAmount: number; startDate: string; endDate: string; today: string;
}) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
  if (!parsed || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error("Enter the actual Banner posting date.");
  if (date > today) throw new Error("The Banner posting date cannot be in the future.");
  if (date < startDate || date > endDate) throw new Error("That posting date is outside this hire's fiscal year. Review the Banner line before recording it.");
  const entered = amount.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(entered) || Number(entered) <= 0 || Math.round(Number(entered) * 100) !== Math.round(expectedAmount * 100)) {
    throw new Error("Banner's amount must match this payment. Leave partial payments or amount differences unmatched for review.");
  }
  const document = reference.trim();
  if (document.length > 120) throw new Error("Keep the Banner document or journal number to 120 characters or fewer.");
  return { date, document: document || null };
}

export function hiringPaymentPurchaseStatus(status: "planned" | "check_request_submitted" | "check_paid" | "cancelled", payroll: boolean) {
  if (status === "check_paid") return "posted";
  if (status === "cancelled") return "cancelled";
  if (status === "check_request_submitted" && !payroll) return "encumbered";
  return "requested";
}
