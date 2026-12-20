import { parseCsv } from "./banner-reconciliation-files";

export type HiringBannerLine = { row: number; document: string; date: string; description: string; vendor: string; cents: number };
export type HiringBannerCandidate = {
  key: string; kind: "installment" | "union"; id: string; label: string; names: string[]; vendor: string | null;
  scheduledOn: string | null; cents: number; status: string; bannerDate: string | null; bannerDocument: string | null;
  postedDate: string | null; postedCents: number; encCents: number; payroll: boolean;
  terminated?: boolean;
  history?: { kind: string; date: string; document: string; cents: number }[];
};

const normalize = (value: string) => value.toUpperCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const identity = (document: string, date: string, cents: number) => `${document.trim().toUpperCase()}|${date}|${cents}`;

type GroupCandidate = Pick<HiringBannerCandidate, "key" | "kind" | "payroll" | "cents" | "status" | "history" | "bannerDate" | "bannerDocument">;
function postingKeys(payment: GroupCandidate) {
  return payment.history?.length ? payment.history.map((line) => identity(line.document,line.date,line.cents))
    : payment.bannerDate && payment.bannerDocument ? [identity(payment.bannerDocument,payment.bannerDate,payment.cents)] : [];
}

export function hiringReissueCandidates<T extends GroupCandidate>(group: HiringBannerLine[], reportLines: HiringBannerLine[], payments: T[]) {
  if (group.length !== 3) return [];
  const positives = group.filter((line) => line.cents > 0).sort((a,b) => a.date.localeCompare(b.date));
  const credit = group.find((line) => line.cents < 0);
  if (positives.length !== 2 || !credit || positives[0].cents !== positives[1].cents || positives[0].cents !== -credit.cents ||
      credit.date < positives[0].date || credit.date > positives[1].date || group.some((line) => !line.document || line.document.length > 120)) return [];
  const keys = group.map((line) => identity(line.document,line.date,line.cents));
  if (new Set(keys).size !== 3 || keys.some((key) => reportLines.filter((line) => identity(line.document,line.date,line.cents) === key).length !== 1)) return [];
  const occupied = new Map(payments.flatMap((payment) => postingKeys(payment).map((key) => [key,payment.key] as const)));
  return payments.filter((payment) => payment.kind === "installment" && !payment.payroll && payment.cents === positives[0].cents &&
    payment.status !== "cancelled" && (payment.history?.length ?? 0) < 3 && keys.every((key) => !occupied.has(key) || occupied.get(key) === payment.key) &&
    (!payment.bannerDate || positives.some((line) => payment.bannerDate === line.date && (!payment.bannerDocument || payment.bannerDocument.toUpperCase() === line.document))));
}
const yearKey = (value: string) => value.trim().match(/^(?:FY\s*)?(?:20)?(\d{2})$/i)?.[1];

function dateValue(raw: string) {
  const iso = raw.match(/^(\d{4})-(\d\d)-(\d\d)(?:$|[T ])/);
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:$| )/);
  const date = iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : us ? `${us[3].length === 2 ? `20${us[3]}` : us[3]}-${us[1].padStart(2,"0")}-${us[2].padStart(2,"0")}` : "";
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10) === date ? date : "";
}

export function readHiringArgosYtd(text: string, scope: { fiscalYear: string; organization: string; account: string; throughMonth?: string }) {
  const [header, ...rows] = parseCsv(text);
  const columns = (header ?? []).map((cell) => cell.replace(/^\uFEFF/, "").trim().toUpperCase());
  const required = ["FISCAL_YEAR", "ORGN_CODE", "ACCT_CODE", "DOC_CODE", "TRANS_AMT", "TRANS_DATE"];
  if (!required.every((column) => columns.includes(column))) throw new Error("Upload the Argos YTD Detail CSV, not the ENC or YTD by Month report.");
  if (rows.length > 20000) throw new Error("Use a YTD Detail CSV with 20,000 rows or fewer.");
  const report: HiringBannerLine[] = [];
  let scopeRows = 0;
  let invalidRows = 0;
  const fy = yearKey(scope.fiscalYear);
  if (!fy) throw new Error("Could not recognize the selected fiscal year.");
  for (const [index, row] of rows.entries()) {
    const get = (key: string) => row[columns.indexOf(key)]?.trim() ?? "";
    if (get("ORGN_CODE").toUpperCase() !== scope.organization || get("ACCT_CODE").toUpperCase() !== scope.account || yearKey(get("FISCAL_YEAR")) !== fy) continue;
    const document = get("DOC_CODE").toUpperCase();
    if (!document && !get("TRANS_DATE") && !get("TRANS_AMT")) continue;
    scopeRows++;
    const date = dateValue(get("TRANS_DATE"));
    if (!date) { invalidRows++; continue; }
    if (scope.throughMonth && date.slice(0,7) > scope.throughMonth) continue;
    const raw = get("TRANS_AMT").replace(/[$,\s]/g, "").replace(/^\((.+)\)$/, "-$1");
    if (!/^[+-]?\d+(\.\d+)?$/.test(raw) || !Number.isSafeInteger(Math.round(Number(raw) * 100))) { invalidRows++; continue; }
    const unsigned = Math.round(Number(raw) * 100);
    const cents = get("DR_CR_IND") === "-" ? -Math.abs(unsigned) : unsigned;
    report.push({ row: index + 2, document, date, description: get("TRANS_DESC") || get("VENDOR_NAME"),
      vendor: get("VENDOR_ID") || get("VEND_CODE") || get("VENDOR_CODE"), cents });
  }
  if (!scopeRows) throw new Error("No detail lines match the fiscal year, organization, and account selected.");
  return { lines: report, invalidRows };
}

export function summarizeHiringBannerMonths(lines: HiringBannerLine[], payments: HiringBannerCandidate[], throughMonth?: string) {
  const months = new Map<string, { month: string; bannerCents: number; appCents: number; bannerRows: number; appRows: number }>();
  function monthTotals(date: string) {
    const month = date.slice(0, 7);
    let total = months.get(month);
    if (!total) {
      total = { month, bannerCents: 0, appCents: 0, bannerRows: 0, appRows: 0 };
      months.set(month, total);
    }
    return total;
  }
  for (const line of lines) {
    if (throughMonth && line.date.slice(0, 7) > throughMonth) continue;
    const month = monthTotals(line.date);
    month.bannerCents += line.cents;
    month.bannerRows++;
  }
  for (const payment of payments) {
    if (payment.history?.length) {
      for (const posting of payment.history) {
        if (throughMonth && posting.date.slice(0, 7) > throughMonth) continue;
        const month = monthTotals(posting.date);
        month.appCents += posting.cents;
        month.appRows++;
      }
      continue;
    }
    if (!payment.postedDate || (throughMonth && payment.postedDate.slice(0, 7) > throughMonth)) continue;
    const month = monthTotals(payment.postedDate);
    month.appCents += payment.postedCents;
    month.appRows++;
  }
  return [...months.values()].sort((a,b) => a.month.localeCompare(b.month));
}

export function reviewHiringBannerLines(lines: HiringBannerLine[], payments: HiringBannerCandidate[]) {
  const seen = new Map<string, number>();
  for (const line of lines) {
    const key = identity(line.document, line.date, line.cents);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const confirmed = new Set(payments.flatMap(postingKeys));
  const availableByAmount = new Map<number, HiringBannerCandidate[]>();
  for (const payment of payments) {
    if (payment.bannerDate || payment.status === "cancelled") continue;
    const sameAmount = availableByAmount.get(payment.cents) ?? [];
    sameAmount.push(payment);
    availableByAmount.set(payment.cents, sameAmount);
  }
  return lines.map((line) => {
    const key = identity(line.document, line.date, line.cents);
    const reason = (seen.get(key) ?? 0) > 1 ? "Repeated document, date, and amount — review separately"
      : confirmed.has(key) ? "Already matched" : line.cents <= 0 ? "Credit or zero amount — review separately"
      : !line.document ? "No Banner document number — review separately" : line.document.length > 120 ? "Document number too long — review separately" : null;
    const details = ` ${normalize(line.description)} `;
    const choices = reason ? [] : (availableByAmount.get(line.cents) ?? []).map((p) => {
      const vendor = Boolean(line.vendor && p.vendor && normalize(line.vendor) === normalize(p.vendor));
      const named = p.names.some((name) => {
        const parts = normalize(name).split(" ");
        return parts.length > 1 && parts.every((part) => details.includes(` ${part} `));
      });
      const exactDate = p.scheduledOn === line.date;
      return { key: p.key, score: (vendor ? 8 : 0) + (named ? 4 : 0) + (exactDate ? 1 : 0) };
    }).sort((a,b) => b.score - a.score || a.key.localeCompare(b.key));
    const suggestedKey = choices[0]?.score >= 4 && choices[0].score > (choices[1]?.score ?? 0) ? choices[0].key : "";
    return { ...line, choiceKeys: choices.map((choice) => choice.key), suggestedKey,
      reason: reason ?? (!choices.length ? "No unmatched payment for this exact amount" : null) };
  });
}
