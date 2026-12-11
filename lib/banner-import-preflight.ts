type Posting = { documentNumber: string; transactionDate: string; amount: number; ruleClassCode?: string | null };

export function isLegacyBannerPosting(sourceLineKey: string | null) {
  return !sourceLineKey?.startsWith("banner|");
}

/** Historical Banner keys used amounts like "25.0"; current exports use "25".
 * Preserve every other field, especially the occurrence for legitimate repeats. */
export function canonicalBannerSourceKey(key: string): string {
  const parts = key.split("|");
  if (parts.length !== 14 || parts[0] !== "banner" || !/^-?\d+(?:\.\d+)?$/.test(parts[10])) return key;
  parts[10] = parts[10].includes(".") ? parts[10].replace(/0+$/, "").replace(/\.$/, "") : parts[10];
  return parts.join("|");
}

export function bannerPostingIdentity(row: Posting) {
  return JSON.stringify([row.documentNumber.trim().toUpperCase(), row.transactionDate, Math.round(row.amount * 100)]);
}

// An exact source key handles repeat imports. A matching unkeyed transaction
// needs review: it may already be posted, even if it belongs to a different PO.
export function findLegacyBannerPostings<T extends Posting>(existing: T[], row: Posting): T[] {
  const key = bannerPostingIdentity(row);
  return existing.filter((entry) => bannerPostingIdentity(entry) === key && (
    !entry.ruleClassCode || !row.ruleClassCode || entry.ruleClassCode.toUpperCase() === row.ruleClassCode.toUpperCase()
  ));
}

export function projectBannerEncumbrance(current: number, lines: Array<{ amount: number; relievesEncumbrance: boolean }>) {
  const netRelief = lines.reduce((sum, row) => sum + (row.relievesEncumbrance ? Math.round(row.amount * 100) : 0), 0);
  return Math.max(0, Math.round(current * 100) - netRelief) / 100;
}

/** Only an unambiguous, opposite-signed line in Banner ENC overrides an AD rule. */
export function hasBannerEncAdjustmentEvidence(row: Posting, ytd: Posting[], enc: Posting[]) {
  const rule = row.ruleClassCode?.toUpperCase();
  if (!rule?.startsWith("AD") || !row.amount) return false;
  const matching = (a: Posting, b: Posting) => bannerPostingIdentity(a) === bannerPostingIdentity(b) &&
    a.ruleClassCode?.toUpperCase() === b.ruleClassCode?.toUpperCase();
  return ytd.filter((entry) => matching(entry, row)).length === 1 &&
    enc.filter((entry) => matching(entry, { ...row, amount: -row.amount })).length === 1;
}
