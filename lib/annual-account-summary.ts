type AccountActivity = {
  organizationId: string;
  accountCode: string;
  budget?: number;
  variance?: number;
  ytd?: number;
  enc?: number;
};

export function summarizeAnnualAccounts(activity: AccountActivity[]) {
  const rows = new Map<string, {
    key: string; organizationId: string; accountCode: string;
    budget: number; variance: number; ytd: number; enc: number; hasPlan: boolean;
  }>();
  for (const item of activity) {
    const key = JSON.stringify([item.organizationId, item.accountCode]);
    const row = rows.get(key) ?? {
      key, organizationId: item.organizationId, accountCode: item.accountCode,
      budget: 0, variance: 0, ytd: 0, enc: 0, hasPlan: false
    };
    row.hasPlan ||= item.budget !== undefined;
    row.budget += Math.round((item.budget ?? 0) * 100);
    row.variance += Math.round((item.variance ?? 0) * 100);
    row.ytd += Math.round((item.ytd ?? 0) * 100);
    row.enc += Math.round((item.enc ?? 0) * 100);
    rows.set(key, row);
  }
  return [...rows.values()].map((row) => ({
    ...row,
    budget: row.budget / 100,
    variance: row.variance / 100,
    ytd: row.ytd / 100,
    enc: row.enc / 100,
    remaining: (row.budget + row.variance - row.ytd - row.enc) / 100
  }));
}
