export const bannerMonths = ["JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER", "JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY"] as const;

export type BannerMonthRow = {
  account: string;
  name: string;
  month: string;
  adopted: number | null;
  posted: number | null;
};
export type AppMonthRow = {
  account: string; name: string; month: string; bucketId: string | null;
  adopted: number; adjusted: number; posted: number; enc: number;
};
export type MonthComparison = {
  key: string; account: string; name: string; month: string; bucketId: string | null;
  adoptedBanner: number | null; postedBanner: number | null; app: AppMonthRow | null;
  difference: string | null; shortage: number;
};
export type WizardSource = { id: string; label: string; available: number; enc: number };
export type WizardTransfer = { targetId: string; narrative: string; lines: { sourceId: string; amount: string; note: string }[] };
export const toCents = (amount: number) => Math.round(amount * 100);

export function wizardMonthStarts(startDate: string) {
  const [year, month] = startDate.split("-").map(Number);
  return Array.from({ length: 12 }, (_, index) => new Date(Date.UTC(year, month - 1 + index, 1)).toISOString().slice(0, 10));
}

function readMoney(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? toCents(value) : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim().replace(/[\s,$]/g, "").replace(/^\((.+)\)$/, "-$1");
  return /^-?\d+(\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? toCents(Number(text)) : null;
}

export function parseBannerMonthlyRows(matrix: unknown[][], organizationCode: string, selectedMonths: string[]): BannerMonthRow[] {
  const normalized = (value: unknown) => String(value ?? "").trim().toUpperCase();
  const code = (value: unknown) => normalized(value).split(/\s+[-–—]\s+|\s+/)[0] ?? "";
  const headerIndex = matrix.findIndex((row) => row.some((cell) => normalized(cell) === "ACCOUNT_CODE_TITLE") &&
    row.some((cell) => normalized(cell) === "ORGN_CODE_TITLE"));
  if (headerIndex === -1) throw new Error("Use the Banner YTD by Month export with organization, account, ADOPT_BUD and ACTV columns.");
  const headers = matrix[headerIndex].map(normalized);
  const col = (name: string) => headers.indexOf(name);
  const accountColumn = col("ACCOUNT_CODE_TITLE");
  const orgColumn = col("ORGN_CODE_TITLE");
  const monthCols = selectedMonths.map((month) => {
    const monthNumber = Number(month.slice(5, 7));
    const name = bannerMonths[(monthNumber + 6) % 12];
    return { month, adopted: col(`${name}_ADOPT_BUD`), posted: col(`${name}_ACTV`) };
  });
  if (!monthCols.length || monthCols.some((month) => month.adopted < 0 || month.posted < 0)) {
    throw new Error("The export is missing an ADOPT_BUD or ACTV column for a selected month.");
  }
  let activeOrg = "";
  let activeFund = "";
  const dimensions = new Set<string>();
  const totals = new Map<string, BannerMonthRow>();
  for (const row of matrix.slice(headerIndex + 1)) {
    const fund = code(row[col("FUND_CODE_TITLE")]);
    if (fund && fund !== activeFund && /^[A-Z0-9]+$/.test(fund) && fund !== "TOTAL") {
      activeFund = fund;
      activeOrg = "";
    }
    if (row[orgColumn]) activeOrg = code(row[orgColumn]);
    const account = code(row[accountColumn]);
    if (activeOrg !== organizationCode || !/^\d{3,}$/.test(account)) continue;
    const dimension = JSON.stringify([activeFund, account, normalized(row[col("PROG_CODE_TITLE")]), normalized(row[col("ACTV_CODE_TITLE")])]);
    if (dimensions.has(dimension)) throw new Error(`Account ${account} has repeated Banner rows for the same fund, program, and activity. Review the export before continuing.`);
    dimensions.add(dimension);
    const name = String(row[accountColumn] ?? "").replace(/^\d+\s*[-–—]?\s*/, "");
    for (const columns of monthCols) {
      const key = `${account}:${columns.month}`;
      const entry = totals.get(key) ?? { account, name, month: columns.month, adopted: 0, posted: 0 };
      const adopted = readMoney(row[columns.adopted]);
      const posted = readMoney(row[columns.posted]);
      entry.adopted = adopted === null || entry.adopted === null ? null : entry.adopted + adopted;
      entry.posted = posted === null || entry.posted === null ? null : entry.posted + posted;
      totals.set(key, entry);
    }
  }
  if (!totals.size) throw new Error(`No Banner account rows were found for ${organizationCode}.`);
  return [...totals.values()].map((row) => ({
    ...row, adopted: row.adopted === null ? null : row.adopted / 100, posted: row.posted === null ? null : row.posted / 100
  }));
}

export function compareBannerMonths(banner: BannerMonthRow[], app: AppMonthRow[], revenueCodes: Set<string>): MonthComparison[] {
  const keyFor = (row: Pick<BannerMonthRow, "account" | "month">) => `${row.account}:${row.month}`;
  const byBanner = new Map(banner.map((row) => [keyFor(row), row]));
  const byApp = new Map(app.map((row) => [keyFor(row), row]));
  const keys = new Set([...byBanner.keys(), ...app.filter((row) => row.adopted !== 0 || row.posted !== 0 || row.adjusted !== 0).map(keyFor)]);
  return [...keys].flatMap((key) => {
    const expected = byBanner.get(key);
    const current = byApp.get(key) ?? null;
    const row = expected ?? current!;
    if (revenueCodes.has(row.account)) return [];
    let difference: string | null = null;
    if (!expected || expected.adopted === null || expected.posted === null) difference = "Missing Banner budget or actuals (blank is not zero).";
    else if (!current) difference = "Missing app account/month.";
    else {
      const mismatches = [
        toCents(expected.adopted) !== toCents(current.adopted) && "Adopted budget",
        toCents(expected.posted) !== toCents(current.posted) && "Posted actuals"
      ].filter(Boolean);
      if (mismatches.length) difference = `${mismatches.join(" and ")} do not match.`;
    }
    const shortage = current ? Math.max(0, toCents(current.posted) - toCents(current.adjusted)) / 100 : 0;
    return [{ key, account: row.account, name: row.name, month: row.month, bucketId: current?.bucketId ?? null,
      adoptedBanner: expected?.adopted ?? null, postedBanner: expected?.posted ?? null, app: current, difference, shortage }];
  }).sort((a, b) => a.month.localeCompare(b.month) || a.account.localeCompare(b.account));
}

export function wizardTransferIssue(transfers: WizardTransfer[], review: MonthComparison[], sources: WizardSource[], requireNarrative: boolean) {
  if (!transfers.length) return "Select at least one matched shortage.";
  const byTarget = new Map(review.filter((row) => row.bucketId && !row.difference && row.shortage > 0).map((row) => [row.bucketId, row]));
  const bySource = new Map(sources.map((row) => [row.id, row]));
  const used = new Map<string, number>();
  const targets = new Set(transfers.map((target) => target.targetId));
  if (targets.size !== transfers.length || transfers.length > 100) return "Choose up to 100 different monthly targets.";
  for (const target of transfers) {
    const current = byTarget.get(target.targetId);
    if (!current) return "A selected target is no longer a matched posted shortage. Recheck the report.";
    if (requireNarrative && !target.narrative.trim()) return `Add a narrative for ${current.account} · ${current.month}.`;
    if (target.narrative.length > 1000) return "Keep each target narrative to 1,000 characters or fewer.";
    let funded = 0;
    const lineSources = new Set<string>();
    for (const line of target.lines) {
      const source = bySource.get(line.sourceId);
      const amount = /^\d+(\.\d{1,2})?$/.test(line.amount.trim()) ? toCents(Number(line.amount)) : 0;
      if (!source || targets.has(line.sourceId) || lineSources.has(line.sourceId) || !(amount > 0) || !Number.isSafeInteger(amount)) {
        return `Choose distinct eligible source accounts/months and positive amounts for ${current.account}.`;
      }
      lineSources.add(line.sourceId);
      funded += amount;
      const next = (used.get(source.id) ?? 0) + amount;
      used.set(source.id, next);
      if (next > toCents(source.available)) return `Sources exceed the available balance in ${source.label}.`;
    }
    if (funded !== toCents(current.shortage)) return `Fund ${current.account} · ${current.month} exactly before continuing.`;
  }
  return null;
}
