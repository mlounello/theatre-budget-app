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
const { parseBannerMonthlyRows, compareBannerMonths, wizardTransferIssue } = await load("lib/month-end-variance-wizard.ts");
const november = "2026-11-01";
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
