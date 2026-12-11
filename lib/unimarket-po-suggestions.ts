import { parseCsv } from "./banner-reconciliation-files";

type OrderLine = {
  po: string;
  line: string;
  description: string;
  fiscalYear: string;
  organizationCode: string;
  accountCode: string;
  cents: number;
  split: boolean;
};

type BannerLine = { sourceLineKey: string; documentNumber: string; description: string; amount: number };
type Candidate = { poNumber: string; purchaseAllocationId: string; organizationCode: string; accountCode: string };
type Scope = { fiscalYear: string; organizationCode: string; accountCode: string };
type Suggestion = { allocationId: string; po: string; evidence: string };

function normalizeYear(value: string) {
  const match = value.trim().match(/^(?:FY\s*)?(?:20)?(\d{2})$/i);
  return match?.[1] ?? "";
}

export function parseUnimarketOrderLines(text: string): OrderLine[] {
  const [header, ...rows] = parseCsv(text);
  const columns = (header ?? []).map((cell) => cell.trim().replace(/^\uFEFF/, "").toUpperCase());
  const required = ["ORDERNUMBER", "LINENUMBER", "ORDERLINEAMOUNT", "ACCTCODEFORMAT", "ACCTPART3", "ACCTPART4", "FY", "SPLITPERCENTAGE"];
  if (required.some((column) => !columns.includes(column))) {
    throw new Error("Choose the Unimarket Order Line Export CSV with its FY, line amounts, and FOAPAL columns.");
  }
  const result: OrderLine[] = [];
  for (const cells of rows) {
    const get = (key: string) => cells[columns.indexOf(key)]?.trim() ?? "";
    if (get("ACCTCODEFORMAT").toUpperCase() !== "FOAPAL") continue;
    const po = get("ORDERNUMBER").toUpperCase();
    const line = get("LINENUMBER");
    const organizationCode = get("ACCTPART3").toUpperCase();
    const accountCode = get("ACCTPART4").toUpperCase();
    const fiscalYear = normalizeYear(get("FY"));
    const amount = get("ORDERLINEAMOUNT").replace(/[$,]/g, "");
    if (!/^[A-Z][A-Z0-9-]*\d$/.test(po) || !line || !fiscalYear || !organizationCode || !accountCode ||
        !/^-?\d+(?:\.\d+)?$/.test(amount)) continue;
    result.push({
      po, line, organizationCode, accountCode, fiscalYear,
      cents: Math.round(Number(amount) * 100),
      description: get("PRODUCTNAME"),
      // The export's line amount is not necessarily the amount charged to one split.
      split: Number(get("SPLITPERCENTAGE").replace(/%$/, "")) !== 100
    });
  }
  if (!result.length) throw new Error("No usable FOAPAL order lines were found in the Unimarket export.");
  return result;
}

export function buildUnimarketMatcher(orderLines: OrderLine[], candidates: Candidate[], scope: Scope) {
  const year = normalizeYear(scope.fiscalYear);
  const scopedLines = orderLines.filter((line) => line.fiscalYear === year &&
    line.organizationCode === scope.organizationCode && line.accountCode === scope.accountCode);
  const byPo = new Map<string, OrderLine[]>();
  const byCents = new Map<number, OrderLine[]>();
  for (const line of scopedLines) {
    const order = byPo.get(line.po) ?? [];
    order.push(line);
    byPo.set(line.po, order);
    const priced = byCents.get(line.cents) ?? [];
    priced.push(line);
    byCents.set(line.cents, priced);
  }
  const scopedCandidates = candidates.filter((candidate) => candidate.organizationCode === scope.organizationCode && candidate.accountCode === scope.accountCode);
  const knownPoNumbers = new Set([...orderLines.map((line) => line.po), ...candidates.map((candidate) => candidate.poNumber.trim().toUpperCase())]);
  function suggest(po: string, evidence: string): Suggestion | null {
    if (!byPo.has(po)) return null;
    const matches = scopedCandidates.filter((candidate) => candidate.poNumber.trim().toUpperCase() === po);
    if (matches.length !== 1) return null;
    return { po, allocationId: matches[0].purchaseAllocationId, evidence };
  }
  function explicitPo(rows: BannerLine[]) {
    const refs = new Set(rows.flatMap((row) => {
      const document = row.documentNumber.toUpperCase();
      return [document, ...(row.description.toUpperCase().match(/\b[A-Z][A-Z0-9-]*\d\b/g) ?? [])].filter((ref) => knownPoNumbers.has(ref));
    }));
    return [...refs];
  }
  const amountsKey = (amounts: number[]) => amounts.sort((a, b) => a - b).join(",");

  return {
    lineCount: scopedLines.length,
    document(rows: BannerLine[]) {
      if (!rows.length) return null;
      // Only a reference on every line is enough to suggest a PO without a full amount match.
      const referenced = rows.map((row) => explicitPo([row]));
      if (referenced[0].length === 1 && referenced.every((refs) => refs.length === 1 && refs[0] === referenced[0][0])) {
        return suggest(referenced[0][0], "Every Banner line references this PO.");
      }
      if (referenced.some((refs) => refs.length > 0)) return null;
      const amounts = rows.map((row) => Math.round(row.amount * 100));
      if (amounts.some((amount) => amount <= 0)) return null;
      const target = amountsKey(amounts);
      const matches = [...byPo].filter(([, lines]) => lines.length === rows.length &&
        new Set(lines.map((line) => line.line)).size === lines.length &&
        amountsKey(lines.map((line) => line.cents)) === target);
      if (matches.length !== 1 || matches[0][1].some((line) => line.split)) return null;
      return suggest(matches[0][0], rows.length === 1
        ? "The single line amount matches the order in this account."
        : `All ${rows.length} line amounts match the order in this account.`);
    },
    line(row: BannerLine, documentRows: BannerLine[]) {
      const refs = explicitPo([row]);
      if (refs.length === 1) return suggest(refs[0], "Banner references this PO.");
      const cents = Math.round(row.amount * 100);
      if (refs.length > 1 || cents <= 0 ||
          documentRows.filter((entry) => Math.round(entry.amount * 100) === cents).length !== 1) return null;
      const matches = byCents.get(cents) ?? [];
      if (matches.length !== 1 || matches[0].split) return null;
      const match = matches[0];
      return suggest(match.po, `Unique amount match · Unimarket line ${match.line}${match.description ? `: ${match.description}` : ""}.`);
    }
  };
}
