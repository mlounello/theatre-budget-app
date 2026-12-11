import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const nativeRequire = createRequire(import.meta.url);
async function load(path, require = nativeRequire) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  const exports = {};
  new Function("require", "exports", outputText)(require, exports);
  return exports;
}
const csv = await load("lib/banner-reconciliation-files.ts");
const { parseUnimarketOrderLines, buildUnimarketMatcher } = await load("lib/unimarket-po-suggestions.ts", (name) =>
  name === "./banner-reconciliation-files" ? csv : nativeRequire(name));

const header = "FY,OrderNumber,LineNumber,OrderLineAmount,AcctCodeFormat,AcctPart3,AcctPart4,SplitPercentage,ProductName,ReceivingState";
const orderLine = (po, line, amount, { year = 2027, org = "2AC230", account = "11305", split = 100 } = {}) =>
  `${year},${po},${line},${amount},FOAPAL,${org},${account},${split},"Item, description",Closed`;
const bannerLine = (amount, description = "Amazon", key = 1) =>
  ({ sourceLineKey: String(key), documentNumber: "I0548663", description, amount });
const candidate = (poNumber, organizationCode = "2AC230", accountCode = "11305", suffix = "") =>
  ({ poNumber, purchaseAllocationId: poNumber + suffix, organizationCode, accountCode });
const scope = { fiscalYear: "FY27", organizationCode: "2AC230", accountCode: "11305" };
const matcher = (lines, candidates) => buildUnimarketMatcher(parseUnimarketOrderLines([header, ...lines].join("\n")), candidates, scope);

test("matches a whole Costumes document with repeated order-line amounts, not just its total", () => {
  const cents = [9.60, 11.99, 19.99, 9.99, 39.99, 9.99, 59.79, 14.99, 14.99];
  const lines = cents.map((amount, i) => orderLine("EP023698", i + 1, amount));
  const review = matcher([...lines, orderLine("EP023699", 1, 191.32)],
    [candidate("EP023698"), candidate("EP023699")]);
  const document = cents.map((amount, i) => bannerLine(amount, "Amazon", i));
  assert.equal(review.document(document)?.po, "EP023698");
  assert.equal(review.document(document)?.evidence, "All 9 line amounts match the order in this account.");
  assert.equal(review.line(document[3], document), null);
  assert.equal(review.line(document[0], document)?.po, "EP023698");
});

test("scopes line suggestions and leaves credits, split charges and competing orders unresolved", () => {
  const lines = [
    orderLine("EP023698", 1, 23.99),
    orderLine("EP023699", 1, 23.99),
    orderLine("EP023698", 2, 41),
    orderLine("EP023699", 2, 33, { split: 50 }),
    orderLine("EP023700", 1, 41, { org: "SJ5000" }),
    orderLine("EP023701", 1, 41, { account: "11308" }),
    orderLine("EP023702", 1, 41, { year: 2026 })
  ];
  const review = matcher(lines, [candidate("EP023698"), candidate("EP023699"), candidate("EP023700", "SJ5000")]);
  const single = (amount, description) => {
    const row = bannerLine(amount, description);
    return review.line(row, [row]);
  };
  assert.equal(single(23.99), null);
  assert.equal(single(-23.99), null);
  assert.equal(single(33), null);
  assert.equal(single(41)?.po, "EP023698");
  assert.equal(single(41, "Reference EP023700"), null);
  assert.equal(single(-23.99, "Reference EP023699")?.po, "EP023699");
  assert.equal(single(41, "Reference EP023698 and EP023699"), null);
});

test("never selects among multiple matching orders or allocations", () => {
  const lines = [orderLine("EP023698", 1, 9), orderLine("EP023699", 1, 9)];
  const rows = [bannerLine(9)];
  assert.equal(matcher(lines, [candidate("EP023698")]).document(rows), null);
  assert.equal(matcher(lines.slice(0, 1), [candidate("EP023698"), candidate("EP023698", "2AC230", "11305", "b")]).document(rows), null);
  assert.equal(matcher(lines.slice(0, 1), [candidate("EP023698")]).document(rows)?.allocationId, "EP023698");
});
