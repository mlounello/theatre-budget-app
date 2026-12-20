import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
async function load(name, resolve = require) {
  const source = await readFile(new URL(`../lib/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  new Function("require", "exports", outputText)(resolve, exports);
  return exports;
}
const csvParser = await load("banner-reconciliation-files");
const { applyHiringPostingEvidence, hiringReissueCandidates, prepareHiringReissue, readHiringArgosYtd, reviewHiringBannerLines, summarizeHiringBannerMonths } = await load("hiring-banner-review", (name) => name === "./banner-reconciliation-files" ? csvParser : require(name));
const header = "FISCAL_YEAR,ORGN_CODE,ACCT_CODE,DOC_CODE,TRANS_AMT,DR_CR_IND,TRANS_DATE,TRANS_DESC,VENDOR_ID";
const scope = { fiscalYear: "FY27", organization: "2AC230", account: "13100", throughMonth: "2026-11" };
const fixture = [header,
  '2027,2AC230,13100,J123,"1,000.00",+,11/10/2026,"Rivera, Emily",9000',
  '27,2AC230,13100,J124,20,-,2026-11-11,Credit,9000',
  '27,2AC230,13100,J125,5,+,2026-11-31,Invalid,',
  '27,2AC230,13200,J126,1000,+,11/10/2026,Other account,9000',
  '27,2AC200,13100,J127,1000,+,11/10/2026,Other org,9000',
  '27,2AC230,13100,J128,1000,+,12/10/2026,Other month,9000',
  '26,2AC230,13100,J129,1000,+,11/10/2025,Other fiscal year,9000'
].join("\n");

test("combined Argos detail is scoped and keeps signed credits and actual posting dates", () => {
  const out = readHiringArgosYtd(fixture, scope);
  assert.equal(out.invalidRows, 1);
  assert.deepEqual(out.lines.map((r) => [r.document, r.date, r.cents, r.description]), [["J123", "2026-11-10", 100000, "Rivera, Emily"], ["J124", "2026-11-11", -2000, "Credit"]]);
  assert.throws(() => readHiringArgosYtd(fixture, { ...scope, account: "99999" }), /No detail lines/);
  assert.throws(() => readHiringArgosYtd("ACCOUNT_CODE,TRANS_AMT\n13100,500", scope), /YTD Detail CSV/);
});

const payment = (key, patch = {}) => ({ key, id: key, kind: "installment", label: key, names: ["Emily Rivera"], vendor: "9000", cents: 100000,
  scheduledOn: "2026-11-10", status: "planned", postedDate: null, postedCents: 0, encCents: 0, payroll: true, bannerDate: null, bannerDocument: null, ...patch });

test("a YTD review includes all months by default and a cutoff includes earlier lines and app-only months", () => {
  const report = fixture + "\n27,2AC230,13100,J130,100,+,2026-07-20,Earlier posting,\n27,2AC230,13100,,50,+,2026-10-20,Missing document,";
  const all = readHiringArgosYtd(report, { ...scope, throughMonth: undefined });
  const throughNovember = readHiringArgosYtd(report, scope);
  assert.deepEqual(all.lines.map((line) => line.date), ["2026-11-10", "2026-11-11", "2026-12-10", "2026-07-20", "2026-10-20"]);
  assert.deepEqual(throughNovember.lines.map((line) => line.date), ["2026-11-10", "2026-11-11", "2026-07-20", "2026-10-20"]);
  assert.match(reviewHiringBannerLines(throughNovember.lines, []).find((line) => !line.document).reason, /No Banner document/);
  const posted = [payment("app-only", { postedDate: "2026-08-03", postedCents: 12000 }), payment("posted-nov", { postedDate: "2026-11-28", postedCents: 100000 }),
    payment("after-cutoff", { postedDate: "2026-12-24", postedCents: 100000 })];
  const totals = summarizeHiringBannerMonths(throughNovember.lines, posted, scope.throughMonth);
  assert.deepEqual(totals.map(({ month, bannerCents, appCents }) => [month, bannerCents, appCents]), [
    ["2026-07", 10000, 0], ["2026-08", 0, 12000], ["2026-10", 5000, 0], ["2026-11", 98000, 100000]
  ]);
  assert.equal(summarizeHiringBannerMonths(all.lines, posted).at(-1).month, "2026-12");
});

test("suggestions need identifying evidence; tied, partial, duplicate, and already matched lines are guarded", () => {
  const [line, credit] = readHiringArgosYtd(fixture, scope).lines;
  const one = payment("first");
  const other = payment("other", { vendor: "8000", names: ["Jo Example"] });
  assert.equal(reviewHiringBannerLines([line], [one, other])[0].suggestedKey, one.key);
  assert.equal(reviewHiringBannerLines([{ ...line, vendor: "", description: "Generic payroll journal" }], [one])[0].suggestedKey, "");
  assert.equal(reviewHiringBannerLines([line], [one, payment("tied")])[0].suggestedKey, "");
  assert.deepEqual(reviewHiringBannerLines([{ ...line, cents: 90000 }], [one])[0].choiceKeys, []);
  assert.deepEqual(reviewHiringBannerLines([credit], [one])[0].choiceKeys, []);
  assert.match(reviewHiringBannerLines([line, { ...line, row: 99 }], [one])[0].reason, /Repeated/);
  assert.equal(reviewHiringBannerLines([line], [payment("posted", { bannerDate: line.date, bannerDocument: line.document }), other])[0].reason, "Already matched");
});

test("one terminated installment can match Banner history, including a check, credit and reissue with separate dates", () => {
  const rows = [
    { row: 2, document: "CHECK1", date: "2026-09-18", cents: 100000, description: "Rivera, Emily", vendor: "9000" },
    { row: 3, document: "CREDIT", date: "2026-10-10", cents: -100000, description: "Rivera, Emily", vendor: "9000" },
    { row: 4, document: "CHECK2", date: "2026-11-12", cents: 100000, description: "Rivera, Emily", vendor: "9000" }
  ];
  const terminated = payment("terminated", { terminated: true, payroll: false });
  const other = payment("payroll", { payroll: true });
  assert.equal(reviewHiringBannerLines([rows[0]], [terminated])[0].suggestedKey, "terminated");
  assert.deepEqual(hiringReissueCandidates(rows, rows, [terminated, other]).map((entry) => entry.key), [terminated.key]);
  assert.equal(hiringReissueCandidates(rows, [...rows, { ...rows[0], row: 20 }], [terminated]).length, 0);
  assert.equal(hiringReissueCandidates([{ ...rows[0], date: "2026-11-19" }, rows[1], rows[2]], rows, [terminated]).length, 0);
  const prior = { ...terminated, bannerDate: rows[0].date, bannerDocument: rows[0].document, history: [{ kind: "payment", ...rows[0] }] };
  assert.equal(hiringReissueCandidates(rows, rows, [prior]).length, 1);
  const history = rows.map((row, index) => ({ kind: ["original","credit","reissue"][index], ...row }));
  const complete = { ...prior, bannerDate: rows[2].date, bannerDocument: rows[2].document, postedDate: rows[2].date, postedCents: 100000, history };
  assert.deepEqual(summarizeHiringBannerMonths(rows, [complete]).map((entry) => entry.appCents), [100000,-100000,100000]);
  assert.equal(reviewHiringBannerLines(rows, [complete]).filter((line) => line.reason === "Already matched").length, 3);
});

test("a repeated invoice can use only its explicitly verified later activity date, including on a re-upload", () => {
  const report = [header + ",ACTIVITY_DATE",
    '2027,2AC230,13100,INV0001,3000,+,11/10/2026 8:13:43 AM,"Artist, Test",9000,11/10/2026 8:32:02 AM',
    '2027,2AC230,13100,INV0001,3000,+,11/10/2026 11:59:59 PM,"Artist, Test",9000,12/03/2026 6:13:04 PM',
    '2027,2AC230,13100,CREDIT0001,3000,-,12/03/2026,"Artist, Test",9000,12/03/2026 6:09:04 PM'
  ].join("\n");
  const { lines } = readHiringArgosYtd(report, { ...scope, throughMonth: undefined });
  const [original, reissue, credit] = lines;
  const candidate = payment("artist", { cents: 300000, payroll: false });
  assert.equal(original.activityDate, "2026-11-10");
  assert.equal(reissue.activityDate, "2026-12-03");
  assert.match(prepareHiringReissue(lines,lines).reason, /Use activity date/);
  assert.deepEqual(reviewHiringBannerLines(lines,[candidate]).filter((line) => line.activityDateOption).map((line) => line.row), [reissue.row]);
  assert.equal(hiringReissueCandidates(lines,lines,[candidate],original.row).length, 0);
  assert.equal(hiringReissueCandidates(lines,lines,[candidate],credit.row).length, 0);
  assert.equal(hiringReissueCandidates(lines,[...lines,{ ...reissue,row: 99 }],[candidate],reissue.row).length, 0);
  assert.equal(hiringReissueCandidates(lines,lines,[candidate],reissue.row,"2026-11").length, 0);
  assert.deepEqual(hiringReissueCandidates(lines,lines,[candidate],reissue.row).map((item) => item.key), [candidate.key]);
  const recorded = { ...candidate, history: prepareHiringReissue(lines,lines,reissue.row).lines.map((line,index) => ({ kind: ["original","reissue","credit"][index],
    date: line.postingDate, transactionDate: line.date, activityDate: line.activityDate, document: line.document, cents: line.cents })) };
  const compared = applyHiringPostingEvidence(lines,[recorded]);
  assert.equal(compared[1].date,"2026-11-10");
  assert.equal(compared[1].postingDate,"2026-12-03");
  assert.equal(reviewHiringBannerLines(compared,[recorded]).filter((line) => line.reason === "Already matched").length,3);
  assert.deepEqual(summarizeHiringBannerMonths(compared,[recorded]).map(({bannerCents,appCents}) => [bannerCents,appCents]), [[300000,300000],[0,0]]);
});

test("upload preview cannot post, and manual fields remain inside a drawer", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const [actions, control, union] = await Promise.all([read("app/contracts/actions/banner-reconciliation.ts"), read("app/contracts/contract-inline-actions.tsx"), read("app/contracts/union-controls.tsx")]);
  const preview = actions.split("export async function previewHiringBannerYtd")[1].split("export async function recordHiringBannerYtdMatch")[0];
  assert.doesNotMatch(preview, /update.*StatusAction/);
  assert.match(control, /<SideDrawer[\s\S]*?<BannerPostingFields[\s\S]*?<\/SideDrawer>/);
  assert.match(union, /<SideDrawer[\s\S]*?<BannerPostingFields[\s\S]*?<\/SideDrawer>/);
});
