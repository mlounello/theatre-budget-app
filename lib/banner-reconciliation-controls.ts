import type { ArgosEncControl, ArgosYtdControl, BannerFinanceEncReport } from "./banner-reconciliation-files";

export const bannerAmountsMatch = (left: number, right: number) =>
  Number.isFinite(left) && Number.isFinite(right) && Math.round(left * 100) === Math.round(right * 100);

export function resolveBannerReconciliationControls({
  ytd, encControl, encDetail, zeroYtd, zeroEnc, organizationCode, accountCode, asOfDate
}: {
  ytd: ArgosYtdControl | null;
  encControl: ArgosEncControl | null;
  encDetail: BannerFinanceEncReport | null;
  zeroYtd: boolean;
  zeroEnc: boolean;
  organizationCode?: string;
  accountCode?: string;
  asOfDate?: string;
}) {
  const invalid = (error: string) => ({ ok: false as const, error });
  if ((ytd && (!ytd.organizationCode || !ytd.accountCode || !ytd.fiscalYear)) ||
      (encDetail && (!encDetail.organizationCode || !encDetail.accountCode || !encDetail.fiscalYear))) {
    return invalid("The Banner report is missing its organization, account or fiscal year.");
  }
  const reports = [ytd, encControl, encDetail].filter((report) => report !== null);
  const uniqueValues = (values: (string | undefined)[]) => [...new Set(
    values.map((value) => value?.trim().toUpperCase() ?? "").filter(Boolean)
  )];
  const orgs = uniqueValues([organizationCode, ...reports.map((report) => report.organizationCode)]);
  const accounts = uniqueValues([accountCode, ...reports.map((report) => report.accountCode)]);
  const years = uniqueValues(reports.map((report) => report.fiscalYear));
  if (orgs.length > 1 || accounts.length > 1 || years.length > 1) {
    return invalid("The reports are not for the same organization, account and fiscal year.");
  }
  if (!ytd && !zeroYtd) return invalid("Upload the Argos YTD report or confirm there was no YTD activity in Banner.");
  if (zeroYtd && ytd) return invalid("Use the uploaded YTD report instead of confirming a missing report.");
  const missingEncSource = !encControl || !encDetail;
  const availableEncNonzero = (encControl && !bannerAmountsMatch(encControl.total, 0)) ||
    (encDetail && !bannerAmountsMatch(encDetail.total, 0));
  if (missingEncSource && !zeroEnc) return invalid(availableEncNonzero
    ? "The available ENC report has a nonzero balance. Upload the missing ENC report."
    : "Upload both ENC reports or confirm the missing ENC balance is zero in Banner.");
  if (zeroEnc && (!missingEncSource || availableEncNonzero)) {
    return invalid("Confirm zero ENC only when a report is missing and any available ENC report shows a zero balance.");
  }
  if (encDetail && encDetail.reportedTotal !== null && !bannerAmountsMatch(encDetail.reportedTotal, encDetail.total)) {
    return invalid("The Banner Finance ENC detail does not match the total printed on the workbook.");
  }
  if (encControl && encDetail && !bannerAmountsMatch(encControl.total, encDetail.total)) {
    return invalid("The Banner Finance ENC detail and the Argos ENC control do not match.");
  }
  if (!orgs[0] || !accounts[0] || !/^[A-Z0-9]+$/.test(orgs[0]) || !/^[A-Z0-9]+$/.test(accounts[0])) {
    return invalid("Choose the Banner organization and account for this reconciliation.");
  }
  const date = encDetail ? encDetail.asOfDate : asOfDate;
  const dateTime = date ? new Date(`${date}T00:00:00Z`) : null;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !dateTime ||
      !Number.isFinite(dateTime.getTime()) || dateTime.toISOString().slice(0, 10) !== date) {
    return invalid(encDetail ? "The Banner Finance ENC workbook is missing its as-of date." : "Enter the as-of date you verified in Banner.");
  }
  return {
    ok: true as const,
    organizationCode: orgs[0],
    accountCode: accounts[0],
    fiscalYear: years[0] ?? "",
    asOfDate: date,
    expectedYtd: ytd?.total ?? 0,
    expectedEnc: encControl?.total ?? encDetail?.total ?? 0,
    encDetailTotal: encDetail?.total ?? 0,
    zeroYtd,
    zeroEnc
  };
}
