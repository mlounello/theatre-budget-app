import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const module = ts.transpileModule(await read("lib/monthly-variance-review.ts"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const { draftCleanupLabel, draftHasWork, postedVarianceTargetError } = await import(
  `data:text/javascript;base64,${Buffer.from(module).toString("base64")}`
);

test("bulk requests can split funding but a balanced total cannot hide an underfunded target", () => {
  const targets = [{ id: "a", expected: 150, current: 150 }, { id: "b", expected: 75, current: 75 }];
  assert.equal(postedVarianceTargetError(targets, [
    { targetId: "a", amount: 100 }, { targetId: "a", amount: 50 }, { targetId: "b", amount: 75 }
  ]), null);
  assert.match(postedVarianceTargetError(targets, [{ targetId: "a", amount: 225 }]), /each monthly target/);
  assert.match(postedVarianceTargetError([{ ...targets[0], current: 100 }], [{ targetId: "a", amount: 150 }]), /changed/);
});

test("cleanup preview distinguishes empty old drafts, work in progress, and protected statuses", () => {
  const empty = { status: "draft", legacyPurchaseDraft: true, lineCount: 0, generatedFileUrl: null, targetLines: [{ currentShortage: 0 }] };
  assert.equal(draftCleanupLabel(empty, false), "No current posted shortage");
  assert.equal(draftHasWork(empty), false);
  assert.equal(draftHasWork({ ...empty, lineCount: 1 }), true);
  assert.equal(draftHasWork({ ...empty, generatedFileUrl: "/file.xlsx" }), true);
  assert.equal(draftCleanupLabel({ ...empty, status: "submitted" }, true), null);
  assert.equal(draftCleanupLabel({ ...empty, targetLines: [{ currentShortage: 40 }] }, true), "Overlapping monthly target");
});

test("monthly transfer creation is explicit, isolated from purchase sync, and checks active targets", async () => {
  const sql = await read("supabase/migrations/20261220190000_monthly_posted_variances.sql");
  assert.match(sql, /adjusted_budget - n\.posted_actual end/);
  assert.match(sql, /t\.voided_at is null/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /a selected month already has an active variance/i);
  assert.doesNotMatch(await read("lib/institutional-budget.ts"), /createDraftVarianceRequest|\.from\("variance_requests"\)/);
});
