import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import XLSX from "xlsx";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const require = createRequire(import.meta.url);
async function load(path) {
  const source = await read(path);
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", outputText)(require, module, module.exports);
  return module.exports;
}
const { parseBannerMonthlyRows, compareBannerMonths, reconcileBannerMonthDates, wizardTransferIssue, browseWizardSources, stagedSourceTotals } = await load("lib/month-end-variance-wizard.ts");
const november = "2026-11-01";

test("verified reissue date corrects the raw nov/dec comparison only when detail proves it", () => {
  const december = "2026-12-01";
  const monthly = [{ account:"12460", name:"Guest artists",month:november,adopted:13500,posted:14500 },
    { account:"12460",name:"Guest artists",month:december,adopted:3500,posted:-1000 }];
  const moves = [{ document:"INV0001", transactionDate:"2026-11-10", activityDate:"2026-12-03",postingDate:"2026-12-03",cents:300000 }];
  const lines = [{ document:"BASE-NOV",date:"2026-11-10",cents:1150000 },{ document:"INV0001",date:"2026-11-10",activityDate:"2026-12-03",cents:300000 },
    { document:"CREDIT",date:"2026-12-03",cents:-300000 },{ document:"BASE-DEC",date:"2026-12-14",cents:200000 }];
  assert.match(reconcileBannerMonthDates(monthly,"12460",moves).issue,/Upload/);
  assert.match(reconcileBannerMonthDates(monthly,"12460",moves,{lines:[lines[0],...lines.slice(2)],invalidRows:0}).issue,/exactly one/);
  assert.match(reconcileBannerMonthDates(monthly,"12460",moves,{lines:[...lines,{...lines[0],cents:100}],invalidRows:0}).issue,/does not tie/);
  const result = reconcileBannerMonthDates(monthly,"12460",moves,{lines,invalidRows:0});
  assert.equal(result.adjusted,true);
  assert.deepEqual(result.rows.map((row) => row.posted),[11500,2000]);
  assert.equal(reconcileBannerMonthDates(result.rows,"12460",moves,{lines,invalidRows:0}).adjusted,false);
  const compared=compareBannerMonths(result.rows,result.rows.map((row) => ({...row, adjusted:row.adopted,posted:row.posted,enc:0,payrollHold:row.month===november?5000:0,bucketId:"test"})),new Set());
  assert.deepEqual(compared.map(({difference,shortage})=>[difference,shortage]),[[null,0],[null,0]]);
});
const headers = ["FUND_CODE_TITLE","ORGN_CODE_TITLE","ACCOUNT_CODE_TITLE","PROG_CODE_TITLE","ACTV_CODE_TITLE","NOVEMBER_ADOPT_BUD","NOVEMBER_ACTV"];
const bannerData = [
  [null, null, null, "Total by ROWS"],
  headers,
  [null,null,null,null,null,"Value","Value"],
  ["U001 - Unrestricted","2AC230 - Theatre Productions","11300 - Scenic","A0 - Instruction","  -  ",675,2023.90],
  [null,null,"11305 - Costumes","A0 - Instruction","  -  ",700,null],
  [null,null,"63104 - Ticket Sales","A0 - Instruction","  -  ",30,10693],
  ["Total by COLUMNS",null,null,null,null,1405,12716.9],
];
const app = [
  { account:"11300", name:"Scenic", month:november, bucketId:"scenic", adopted:675, adjusted:725, posted:2023.90, enc:175 },
  { account:"11305", name:"Costumes", month:november, bucketId:"costumes", adopted:700, adjusted:700, posted:74, enc:0 },
  { account:"11990", name:"Other", month:november, bucketId:"other", adopted:0, adjusted:0, posted:15, enc:0 }
];

test("Banner layout compares adopted and posted independently; missing is not zero", () => {
  const banner = parseBannerMonthlyRows(bannerData, "2AC230", [november]);
  const rows = compareBannerMonths(banner, app, new Set(["63104"]));
  assert.equal(rows.length, 3);
  const scenic = rows.find((row) => row.account === "11300");
  assert.equal(scenic.difference, null);
  assert.equal(scenic.shortage, 1298.90);
  assert.equal(scenic.app.enc, 175);
  assert.match(rows.find((row) => row.account === "11305").difference, /blank is not zero/);
  assert.match(rows.find((row) => row.account === "11990").difference, /Missing Banner/);
  const wrongApp = [{ ...app[0], adopted: 675.01, posted: 2023.89 }];
  assert.match(compareBannerMonths(banner, wrongApp, new Set())[0].difference, /Adopted budget and Posted actuals/);
  assert.throws(() => parseBannerMonthlyRows(bannerData, "SJ5000", [november]), /No Banner account rows/);
  assert.throws(() => parseBannerMonthlyRows([...bannerData, bannerData[3]], "2AC230", [november]), /repeated Banner rows/);
});

test("two sources may fund a matched target, but mismatch, insufficient funds and missing narrative are blocked", () => {
  const review = compareBannerMonths(parseBannerMonthlyRows(bannerData,"2AC230",[november]), app, new Set(["63104"]));
  const sources = [{id:"a",label:"Source A",available:1000,enc:0},{id:"b",label:"Source B",available:400,enc:200}];
  const target = {targetId:"scenic",narrative:"Cover November scenic spending.",lines:[{sourceId:"a",amount:"1000",note:""},{sourceId:"b",amount:"298.90",note:""}]};
  assert.equal(wizardTransferIssue([target], review, sources, true), null);
  assert.match(wizardTransferIssue([{...target,targetId:"costumes"}], review, sources, true), /no longer a matched/);
  assert.match(wizardTransferIssue([{...target,narrative:""}], review, sources, true), /Add a narrative/);
  assert.match(wizardTransferIssue([target], review, [{...sources[0],available:999},sources[1]], true), /exceed the available/);
});

test("source browsing ranks nearby same-org/account months and keeps other organizations searchable", () => {
  const target = { organizationId: "theatre", account: "11300", month: november };
  const bucket = (id, organizationId, orgCode, account, month, available) => ({ id, organizationId, orgCode, account, month, available, enc: 0, accountName: "Scenic", label: `${orgCode} ${account} Scenic ${month.slice(0,7)}` });
  const sameNear = bucket("nov-minus-one", "theatre", "2AC230", "11300", "2026-10-01", 1000);
  const sameFar = bucket("nov-minus-two", "theatre", "2AC230", "11300", "2026-09-01", 2000);
  const otherAccount = bucket("other-account", "theatre", "2AC230", "11308", "2026-10-01", 3000);
  const otherOrg = bucket("other-org", "events", "SJ5000", "11300", "2026-12-01", 5000);
  const sources = [otherOrg, otherAccount, sameFar, sameNear];
  const all = { query: "", month: "", organizationId: "", sort: "recommended", showDepleted: false };
  const browse = (filters, used = new Map(), excluded = new Set()) => browseWizardSources(sources, target, used, excluded, { ...all, ...filters });
  assert.deepEqual(browse({}).map((row) => row.id), [sameNear.id, sameFar.id, otherAccount.id, otherOrg.id]);
  assert.deepEqual(browse({ query: "scenic sj5000 dec 11300" }).map((row) => row.id), [otherOrg.id]);
  assert.deepEqual(browse({ organizationId: "theatre", month: "2026-10-01", sort: "remaining" }).map((row) => row.id), [otherAccount.id, sameNear.id]);
  assert.equal(browse({ sort: "remaining" })[0].id, otherOrg.id);
  assert.equal(browse({}, new Map(), new Set([sameNear.id])).some((row) => row.id === sameNear.id), false);
});

test("picker spends a $1,000 source only once across multiple targets and releases edited allocations", () => {
  const source = { id: "scenic-oct", organizationId: "theatre", orgCode: "2AC230", account: "11300", accountName: "Scenic", month: "2026-10-01", label: "Scenic October", available: 1000, enc: 14 };
  const target = { organizationId: "theatre", account: "11300", month: november };
  const filters = { query: "", month: "", organizationId: "", sort: "recommended", showDepleted: false };
  const line = (amount) => ({ sourceId: source.id, amount, note: "" });
  const first = { targetId: "nov-sc", narrative: "", lines: [line("650.01")] };
  const second = { targetId: "dec-sc", narrative: "", lines: [line("349.99")] };
  const browse = (transfers, filter = {}, omit) => browseWizardSources([source], target, stagedSourceTotals(transfers, omit), new Set(), { ...filters, ...filter });
  assert.equal(browse([first])[0].remainingCents, 34999);
  assert.equal(browse([first])[0].enc, 14);
  assert.deepEqual(browse([first, second]), []);
  assert.equal(browse([first, second], { showDepleted: true })[0].remainingCents, 0);
  assert.equal(browse([first, second], {}, { targetId: first.targetId, index: 0 })[0].remainingCents, 65001);
  assert.equal(browse([first, { ...second, lines: [line("100.00")] }])[0].remainingCents, 24999);
  assert.equal(browse([first, { ...second, lines: [line("-100.00")] }])[0].remainingCents, 34999);
});

test("existing Finance template can carry the target narrative and split funding in separate blocks", async () => {
  const { generateVarianceWorkbook } = await load("lib/variance-workbook.ts");
  const line = { requestor:"Reviewer", approvedBy:"", date:"2026-12-15", fromFund:"", fromFundDescription:"",
    fromOrg:"2AC230", fromOrgDescription:"Theatre Productions", fromAccount:"11301", fromAccountDescription:"Lighting",
    fromAmountMonth:1000, fromMonthStart:"2026-12-01", toFund:"", toFundDescription:"", toOrg:"2AC230",
    toOrgDescription:"Theatre Productions", toAccount:"11300", toAccountDescription:"Scenic", toAmountMonth:1000,
    toMonthStart:november, narrative:"Cover November Scenic." };
  const buffer=await generateVarianceWorkbook([line,{...line,fromAccount:"11308",fromAmountMonth:298.90,toAmountMonth:298.90,narrative:"Cover November Scenic. — Supplies contribution."}]);
  const sheet=XLSX.read(buffer,{type:"buffer"}).Sheets.Template;
  assert.equal(sheet.F11.v,"Cover November Scenic.");
  assert.match(sheet.F17.v,/Supplies contribution/);
  assert.equal(sheet.T10.v,1000);
  assert.equal(sheet.T16.v,298.90);
});
