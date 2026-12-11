import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { readDirSources } from "./_db-source.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("historical Scenic amount formats match current imports without merging distinct lines", async () => {
  const { outputText } = ts.transpileModule(await read("lib/banner-import-preflight.ts"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  });
  const { canonicalBannerSourceKey } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  const key = (document, amount, occurrence = 1, program = "A0") =>
    `banner|2027|2AC230|U001|11300|${program}|${document}|10/14/2026 3:04:09 PM|10/18/2026 2:48:04 PM|INEI|${amount}|+|VENDOR|${occurrence}`;
  for (const [document, amount] of [["I0547509", 25], ["I0547888", 45]]) {
    assert.equal(canonicalBannerSourceKey(key(document, `${amount}.0`)), key(document, amount));
    assert.equal(canonicalBannerSourceKey(key(document, `${amount}.00`)), key(document, amount));
    assert.notEqual(canonicalBannerSourceKey(key(document, `${amount}.00`, 2)), key(document, amount));
    assert.notEqual(canonicalBannerSourceKey(key(document, `${amount}.00`, 1, "B1")), key(document, amount));
  }
  assert.notEqual(canonicalBannerSourceKey(key("I0547509", "25.01")), key("I0547509", 25));
  const actions = await read("app/procurement/actions/invoices.ts");
  assert.equal([...actions.matchAll(/await existingBannerSourceKeys\(supabase, rows\)/g)].length, 2);
  assert.match(await read("app/procurement/banner-account-reconciliation.tsx"), /canonicalBannerSourceKey\(item.sourceLineKey\)/);
});

test("Costumes preflight catches legacy credits and distinguishes two identical adjustment amounts", async () => {
  const { outputText } = ts.transpileModule(await read("lib/banner-import-preflight.ts"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  });
  const { findLegacyBannerPostings, hasBannerEncAdjustmentEvidence, projectBannerEncumbrance } =
    await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  const credit = { documentNumber: "I0548250", transactionDate: "2026-11-03", amount: -23.99, ruleClassCode: "INEC" };
  assert.equal(findLegacyBannerPostings([{ ...credit, ruleClassCode: null }], credit).length, 1);
  assert.equal(findLegacyBannerPostings([{ ...credit, transactionDate: "2026-11-04" }], credit).length, 0);
  const expense = { documentNumber: "I0548403", transactionDate: "2026-11-06", amount: 9.99, ruleClassCode: "ADEI" };
  const previous = { ...expense, documentNumber: "I0548137", transactionDate: "2026-10-30" };
  const actual = [{ ...expense, amount: -9.99 }, { ...previous, amount: 0 }];
  assert.equal(hasBannerEncAdjustmentEvidence(expense, [expense, previous], actual), true);
  assert.equal(hasBannerEncAdjustmentEvidence(previous, [expense, previous], actual), false);
  assert.equal(hasBannerEncAdjustmentEvidence(expense, [expense, expense], actual), false);
  assert.equal(projectBannerEncumbrance(104.94, [-29.98, -25.98, 12.99, 19.99, 9.99].map((amount) => ({ amount, relievesEncumbrance: true }))), 117.93);
});

test("month-end reconciliation stores dated account snapshots without changing financial lines", async () => {
  const migration = await read("supabase/migrations/20261104120000_banner_month_end_reconciliation.sql");
  assert.match(migration, /create table if not exists app_theatre_budget\.banner_reconciliation_periods/);
  assert.match(migration, /unique \(fiscal_year_id, organization_id, account_code_id, as_of_date\)/);
  assert.match(migration, /ytd_control_total numeric\(12, 2\) not null/);
  assert.match(migration, /enc_control_total numeric\(12, 2\) not null/);
  assert.match(migration, /enc_detail_total numeric\(12, 2\) not null/);
  assert.doesNotMatch(migration, /(?:insert|update|delete)\s+(?:into\s+)?app_theatre_budget\.purchase_invoice_transactions/i);
});
test("reconciliation accepts Banner Finance XLS and Argos ENC controls", async () => {
  const parser = await read("lib/banner-reconciliation-files.ts");
  assert.match(parser, /parseBannerFinanceEncWorkbook/);
  assert.match(parser, /parseArgosEncControlCsv/);
  assert.match(parser, /transaction date/);
  assert.match(parser, /report total/i);
  assert.match(parser, /sheet_to_json/);
});

test("missing Banner reports require explicit, scoped zero confirmation and exact cent comparisons", async () => {
  const { outputText } = ts.transpileModule(await read("lib/banner-reconciliation-controls.ts"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  });
  const { resolveBannerReconciliationControls: resolve, bannerAmountsMatch: match } =
    await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  const scope = { fiscalYear: "2027", organizationCode: "2AC230", accountCode: "11300" };
  const ytd = { ...scope, total: 3009.84, rowCount: 69 };
  const encControl = { ...scope, total: 474.43 };
  const encDetail = { ...encControl, asOfDate: "2026-12-11", reportedTotal: 474.43, rows: [], documents: [] };
  const full = { ytd, encControl, encDetail, zeroYtd: false, zeroEnc: false };
  assert.equal(resolve(full).ok, true);
  assert.equal(resolve({ ...full, ytd: null }).ok, false);
  assert.equal(resolve({ ...full, ytd: null, zeroYtd: true }).expectedYtd, 0);
  assert.equal(resolve({ ...full, zeroYtd: true }).ok, false);
  assert.equal(resolve({ ...full, encControl: null, encDetail: null }).ok, false);
  assert.equal(resolve({ ...full, encControl: null, encDetail: null, zeroEnc: true }).ok, false);
  const missingEnc = { ...full, encControl: null, encDetail: null, zeroEnc: true, asOfDate: "2026-12-11" };
  assert.equal(resolve(missingEnc).expectedEnc, 0);
  assert.equal(resolve({ ...missingEnc, asOfDate: "2027-02-30" }).ok, false);
  assert.equal(resolve({ ...missingEnc, encControl }).ok, false);
  assert.equal(resolve({ ...missingEnc, encControl: { ...encControl, total: 0 } }).ok, true);
  assert.equal(resolve({ ...full, encControl: null, zeroEnc: true, encDetail: { ...encDetail, total: 0, reportedTotal: 0 } }).ok, true);
  assert.equal(resolve({ ...missingEnc, organizationCode: "SJ5000" }).ok, false);
  assert.equal(resolve({ ...missingEnc, ytd: null, zeroYtd: true }).ok, false);
  assert.equal(resolve({ ...missingEnc, ytd: null, zeroYtd: true, organizationCode: "2AC230", accountCode: "11300" }).ok, true);
  assert.equal(match(0.01, 0), false);
  assert.equal(match(474.42, 474.43), false);
  assert.equal(match(0.1 + 0.2, 0.3), true);
});

test("the account drawer groups YTD lines by document and validates YTD and ENC totals", async () => {
  const reconciliation = await read("app/procurement/banner-account-reconciliation.tsx");
  assert.match(reconciliation, /Assign entire document/);
  assert.match(reconciliation, /Argos ENC control/);
  assert.match(reconciliation, /Banner Finance ENC detail/);
  assert.match(reconciliation, /Save reconciled period/);
  assert.match(reconciliation, /Unresolved ENC documents/);
});

test("server finalization independently compares current app totals before closing", async () => {
  const actions = await readDirSources("app/procurement/actions");
  assert.match(actions, /finalizeBannerReconciliationAction/);
  assert.match(actions, /v_actuals_by_banner_code/);
  assert.match(actions, /banner_reconciliation_periods/);
  assert.match(actions, /The account cannot be marked reconciled/);
});

test("Argos journal rows with EX references are card activity, not PO lines", async () => {
  const source = await read("lib/banner-expense-reference.ts");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  });
  const { getBannerExpenseReference } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
  const classify = (documentNumber, description) => getBannerExpenseReference({ documentNumber, description });
  assert.equal(classify("X000802", "EX006957"), "EX006957");
  assert.equal(classify("X000966", "Card payment (ex007183)"), "EX007183");
  assert.equal(classify("EC002753", "Card payment"), "EC002753");
  assert.equal(classify("I0548663", "Amazon Capital Services"), null);
  assert.equal(classify("X000802", "Adjustment TEX006957 or EX0069578"), null);

  const drawer = await read("app/procurement/banner-account-reconciliation.tsx");
  assert.match(drawer, /if \(entry.expenseLine\) continue/);
  assert.match(drawer, /Card expenses — no PO needed/);
  const actions = await read("app/procurement/actions/invoices.ts");
  assert.match(actions, /if \(expenseReference\) return err/);
});

test("organization exports split into independent controls without losing quoted descriptions or credits", async () => {
  const source = await read("lib/banner-reconciliation-files.ts");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  const exports = {};
  new Function("require", "exports", outputText)(createRequire(import.meta.url), exports);
  const { splitArgosCsvByAccount, parseArgosYtdControlCsv, parseArgosEncControlCsv } = exports;
  const ytd = [
    "FISCAL_YEAR,ORGN_CODE,ACCT_CODE,DOC_CODE,TRANS_AMT,DR_CR_IND,TRANS_DATE,TRANS_DESC",
    '27,2AC230,11305,X000802,148.10,+,10/8/2026,"EX006957, card journal"',
    '27,2AC230,11308,I0548663,20,+,10/8/2026,"Vendor ""A"""',
    "27,2AC230,11305,I0548250,23.99,-,11/3/2026,Credit"
  ].join("\n");
  const enc = "ACCOUNT_CODE,TRANS_AMT\n11305,130.92\n11308,0\n11305,-12.99";
  const ytdParts = splitArgosCsvByAccount(ytd, "ytd");
  const encParts = splitArgosCsvByAccount(enc, "enc");
  assert.deepEqual([...ytdParts.keys()], ["11305", "11308"]);
  assert.match(ytdParts.get("11305"), /"EX006957, card journal"/);
  assert.match(ytdParts.get("11308"), /"Vendor ""A"""/);
  assert.deepEqual(parseArgosYtdControlCsv(ytdParts.get("11305")), {
    fiscalYear: "27", organizationCode: "2AC230", accountCode: "11305", total: 124.11, rowCount: 2
  });
  assert.equal(parseArgosYtdControlCsv(ytdParts.get("11308")).total, 20);
  assert.equal(parseArgosEncControlCsv(encParts.get("11305")).total, 117.93);
  assert.equal(parseArgosEncControlCsv(encParts.get("11308")).total, 0);
  assert.throws(() => parseArgosYtdControlCsv(ytd), /multiple accounts/);
  assert.throws(() => parseArgosEncControlCsv(enc), /one account/);
  assert.throws(() => splitArgosCsvByAccount(ytd + "\n27,SJ5000,11305,I123,5,+,11/3/2026,Other org", "ytd"), /one organization/);
  assert.throws(() => splitArgosCsvByAccount(enc + "\n,117.93", "enc"), /account code/);
});
