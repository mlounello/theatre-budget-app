import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../lib/annual-account-summary.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
});
const { summarizeAnnualAccounts } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

test("keeps each department and account separate, and applies posted, ENC, and approved variance once", () => {
  const rows = summarizeAnnualAccounts([
    { organizationId: "theatre", accountCode: "11308", budget: 1000 },
    { organizationId: "theatre", accountCode: "11308", variance: 40.12 },
    { organizationId: "theatre", accountCode: "11308", ytd: 120.11, enc: 30.22 },
    { organizationId: "theatre", accountCode: "11308", ytd: -5.03, enc: 19.15 },
    { organizationId: "events", accountCode: "11308", budget: 250, variance: -40.12, enc: 36 },
    { organizationId: "theatre", accountCode: "11302", ytd: 80 },
    { organizationId: "events", accountCode: "11302", budget: 0 }
  ]);
  assert.deepEqual(rows.map(({ organizationId, accountCode, budget, variance, ytd, enc, remaining, hasPlan }) =>
    [organizationId, accountCode, budget, variance, ytd, enc, remaining, hasPlan]), [
    ["theatre", "11308", 1000, 40.12, 115.08, 49.37, 875.67, true],
    ["events", "11308", 250, -40.12, 0, 36, 173.88, true],
    ["theatre", "11302", 0, 0, 80, 0, -80, false],
    ["events", "11302", 0, 0, 0, 0, 0, true]
  ]);
});
