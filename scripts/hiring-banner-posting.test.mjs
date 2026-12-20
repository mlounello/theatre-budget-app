import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../lib/hiring-banner-posting.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
const exports = {};
new Function("exports", compiled.outputText)(exports);
const { hiringPaymentPurchaseStatus, validateHiringBannerPosting } = exports;

test("payroll does not encumber while AP check requests still do", () => {
  assert.equal(hiringPaymentPurchaseStatus("planned", true), "requested");
  assert.equal(hiringPaymentPurchaseStatus("check_request_submitted", true), "requested");
  assert.equal(hiringPaymentPurchaseStatus("check_request_submitted", false), "encumbered");
  assert.equal(hiringPaymentPurchaseStatus("check_paid", true), "posted");
  assert.equal(hiringPaymentPurchaseStatus("check_paid", false), "posted");
});

test("a Banner match accepts a prior posting month but not a wrong date, FY, or amount", () => {
  const match = { date: "2026-11-12", amount: "250.00", expectedAmount: 250, reference: " J001234 ",
    startDate: "2026-06-01", endDate: "2027-05-31", today: "2026-12-20" };
  assert.deepEqual(validateHiringBannerPosting(match), { date: "2026-11-12", document: "J001234" });
  assert.throws(() => validateHiringBannerPosting({ ...match, date: "2026-11-31" }), /actual Banner posting date/);
  assert.throws(() => validateHiringBannerPosting({ ...match, date: "2026-05-31" }), /outside/);
  assert.throws(() => validateHiringBannerPosting({ ...match, date: "2026-12-21" }), /future/);
  assert.throws(() => validateHiringBannerPosting({ ...match, amount: "249.99" }), /must match/);
});
