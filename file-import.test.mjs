import { applyEdit } from "./fixtures/edits.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { amexTransactions } from "./amex-excel.mjs";
import { parseExport } from "./bank-export.mjs";
import { commitImport, planImport, runFileImport } from "./file-import.mjs";
import { openLedger, saveSnapshot, syncedAccountSummary } from "./ledger.mjs";
import { breakdown, readSpending } from "./spending.mjs";

const parse = (text, ext=".csv") => parseExport(Buffer.from(text),ext);
const statement = `<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>
<CURDEF>USD<CCACCTFROM><ACCTID>12345678</CCACCTFROM>
<BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261101120000.000[-5:EST]
<TRNAMT>-3.40<FITID>0001<NAME>Arts &amp; Crafts</STMTTRN></BANKTRANLIST>
</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
const newAccount = {id:"file:demo",name:"Demo",kind:"credit_card",scope:"household",source:"file",isNew:true};
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-import-"));
  const path = join(dir,"book.sqlite"), db = openLedger(path);
  t.after(() => {db.close(); rmSync(dir,{recursive:true,force:true});});
  return {dir,path,db};
}

test("interactive CSV import twice, cancellation, overlapping exports, identical genuine purchases and local spending",async t => {
  const {dir,path,db} = fixture(t);
  const file = join(dir,"My Card.csv");
  const csv = '\uFEFFDate,Description,Amount,Status\r\n11/2/2026,"Cafe, Inc",4.20,Posted\r\n11/2/2026,"Cafe, Inc",4.20,Posted\r\n11/3/2026,Refund,(1.00),Cleared\r\n11/4/2026,Gas,3,Pending\r\n';
  writeFileSync(file,csv);
  let newAccount = true, approve = false, preview = "";
  const ui = {
    input:async () => "Demo",
    select:async (prompt,items) => {
      if (prompt.includes("export from")) return newAccount ? items.at(-1) : items[0];
      if (prompt === "Account type") return "Credit card";
      if (prompt.startsWith("Whose")) return "Household";
      return "Spending is positive";
    },
    confirm:async (_title,body) => { preview = body; return approve; },
  };
  const run = () => runFileImport("My Card.csv", {cwd:dir, ui, ledgerPath:path});
  assert.equal((await run()).status, "cancelled");
  assert.match(preview,/3 new.*1 pending skipped/);
  assert.match(preview,/Cafe, Inc · \$4.20 out/);
  assert.equal(db.prepare("SELECT count(*) n FROM accounts").get().n,0);
  approve = true;
  assert.match((await run()).message,/3 transactions imported/);
  newAccount = false;
  assert.match((await run()).message,/0 new · 3 already imported/);
  const rev = () => db.prepare("SELECT revision FROM sync_state").get().revision;
  assert.equal(rev(),1);
  writeFileSync(file,csv+'11/4/2026,Grocery,3.00,Posted\n');
  await run();
  assert.match(preview,/1 new · 3 already imported/);
  assert.equal(rev(),2);
  assert.match(syncedAccountSummary(path),/Demo · 4 transactions/);
  assert.equal(readSpending(path).end,"2026-11-04");
  assert.match(breakdown(readSpending(path,{start:"2026-11-01",end:"2026-11-30"})),/\$10.40/);
  assert.equal(db.prepare("SELECT count(*) n FROM current_coverage").get().n,0);
});

test("OFX SGML and QFX XML share account and FITID, reject changed IDs and incompatible accounts", t => {
  const {db} = fixture(t);
  const first = parse(statement,".ofx");
  const xml = statement.replace(/<(CURDEF|ACCTID|TRNTYPE|DTPOSTED|TRNAMT|FITID|NAME)>([^<]+)/g,
    (_,tag,value) => "<"+tag+">"+value.trim()+"</"+tag+">");
  const later = parse(xml,".qfx");
  assert.deepEqual(later,first);
  assert.equal(first.rows[0].name,"Arts & Crafts");
  commitImport(db,planImport(db,newAccount,first));
  const account = {...newAccount,isNew:false};
  assert.equal(planImport(db,account,later).duplicate,1);
  assert.throws(() => planImport(db,account,parse(xml.replace("-3.40","-4.40"),".qfx")),/changed/);
  assert.throws(() => planImport(db,{...account,id:"other"},later),/another recorded account/);
  assert.throws(() => planImport(db,account,parse(xml.replace("12345678","11111"),".ofx")),/different OFX account/);
  assert.equal(planImport(db,account,parse("Date,Description,Debit,Credit\n2026-11-01,Arts & Crafts,3.40,")).differentFormat,1);
});

test("linked account backfill respects coverage, preserves pending rows, and later complete sync takes precedence",t => {
  const {db} = fixture(t);
  const account = {id:"gold-card",name:"My Card",kind:"credit_card",source:"robinhood"};
  const tx = (key,day,status) => [key,{date:day+"T18:00:00Z",type:"PURCHASE",status,amount:"10",merchant:"Shop"}];
  const sync = (start,rows) => saveSnapshot(db,{start,end:"2026-11-30",revision:db.prepare("SELECT revision FROM sync_state").get().revision},
    [{...account,rows:new Map(rows)}]);
  sync("2026-11-01",[tx("auth","2026-11-20","PENDING")]);
  const parsed = parse("Date,Description,Debit,Credit\n2026-10-01,Shop,10,\n2026-11-01,Shop,10,");
  const plan = planImport(db,account,parsed);
  assert.equal(plan.feed,1);
  assert.equal(plan.rows.length,1);
  commitImport(db,plan);
  assert.equal(db.prepare("SELECT status FROM current_activity WHERE record_key='auth'").get().status,"pending");
  assert.throws(() => commitImport(db,plan),/ledger changed/);
  assert.equal(planImport(db,account,parsed).duplicate,1);
  sync("2026-10-01",[tx("actual","2026-10-01","POSTED")]);
  assert.equal(db.prepare("SELECT count(*) n FROM current_activity WHERE status='posted' AND import_decision IS NULL").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM current_activity WHERE import_decision='hold' AND evidence_id IN (SELECT evidence_id FROM import_holds WHERE reason='feed_replacement')").get().n,1);
});

test("malformed dates, amounts, quoting, unsupported currency and incomplete or multi-account OFX fail",() => {
  for (const line of ["2026-02-30,Shop,22","2026-02-01,Shop,1.001",'2026-02-01,"Shop,12'])
    assert.throws(() => parse("Date,Description,Amount\n"+line));
  assert.throws(() => parse("Date,Description,Debit,Credit\n2026-11-01,Shop,1,2"),/debit or credit/);
  assert.throws(() => parse("Date,Description,Amount,Currency\n2026-11-01,Shop,2,CAD"),/USD/);
  assert.throws(() => parse("Date,Description,Amount,Account\n2026-11-01,Shop,2,one\n2026-11-01,Shop,2,two"),/one account/);
  assert.throws(() => parse(statement.replace("</STMTTRN>",""),".ofx"),/Incomplete/);
  assert.throws(() => parse(statement+statement,".qfx"),/one bank or credit card/);
  assert.throws(() => parse(statement.replace("USD","EUR"),".ofx"),/USD/);
});

test("SimpleFIN sparse history reserves its rolling window and imports older dated debits",t => {
  const {db} = fixture(t);
  const account = {id:"bridge",name:"Savings",kind:"savings",source:"simplefin"};
  saveSnapshot(db,{start:"2026-10-22",end:"2026-12-05",revision:0},
    [{...account,rows:new Map(),postedOnly:true,confirmedCoverage:false}]);
  const csv = parse("Date,Description,Withdrawals,Deposits\n10/19/2026,Transfer,34.57,\n11/01/2026,Deposit,,100");
  const plan = planImport(db,account,csv,false,new Date("2026-12-05T12:00:00Z"));
  assert.equal(plan.rows.length,1);
  assert.equal(plan.feed,1);
  commitImport(db,plan);
  assert.equal(db.prepare("SELECT account_delta_minor FROM current_activity ORDER BY observed_day").get().account_delta_minor,-3457);
  assert.equal(db.prepare("SELECT count(*) n FROM current_coverage").get().n,0);
});

const amexHeader = ["Date","Description","Amount","Reference","Account #","Category","Extended Details","Project"];
const purchase = ["11/01/2026","Arts and Crafts",3.40,"000000000000000001","-00001","Supplies","Craft store","Studio"];
const amexQfx = statement.replace("<OFX>","<OFX><FI><ORG>AMEX<FID>3101</FI>")
  .replace("<FITID>0001","<FITID>"+purchase[3]);

test("a stored file key keeps its account and spending reference across application renames", async t => {
  const {db,dir,path} = fixture(t);
  const workbook = amexTransactions([amexHeader,purchase]);
  const first = planImport(db,newAccount,workbook);
  const storedKey = "original:" + first.rows[0].key;
  first.rows[0].key = storedKey;
  first.detailsUpdates[0].key = storedKey;
  commitImport(db,first);
  const period = {start:"2026-11-01",end:"2026-11-30"};
  const original = readSpending(path,period).entries[0].ref;

  writeFileSync(join(dir,"repeat.qfx"),amexQfx);
  const preview = await runFileImport("repeat.qfx", {
    cwd:dir, ledgerPath:path, ui:{}, options:{preview:true},
  });
  assert.equal(preview.account,newAccount.name);
  assert.equal(preview.alreadyImported,1);
  const updated = amexTransactions([amexHeader,purchase.with(7,"Updated tag")]);
  const enrichment = planImport(db,{...newAccount,isNew:false},updated);
  assert.equal(enrichment.rows.length,0);
  assert.equal(enrichment.detailsUpdates[0].key,storedKey);
  commitImport(db,enrichment);
  const [entry] = readSpending(path,period).entries;
  assert.equal(entry.ref,original);
  assert.ok(entry.amex.annotations.some(([,value]) => value === "Updated tag"));
});

test("an existing ledger supports read-only preview, commit and retry", t => {
  const {db,path} = fixture(t);
  const account = {id:"amex",name:"Card",kind:"credit_card",source:"simplefin"};
  saveSnapshot(db,{start:"2026-12-01",end:"2026-12-05",revision:0},
    [{...account,rows:new Map(),postedOnly:true,confirmedCoverage:false}]);
  const file = amexTransactions([amexHeader,purchase.with(0,"09/01/2026")]);
  const now = new Date("2026-12-05T12:00:00Z");
  const changes = () => db.prepare("SELECT count(*) n FROM changes").get().n;
  const initial = changes();
  assert.equal(changes(),initial);
  const reader = new DatabaseSync(path,{readOnly:true});
  let plan;
  try { plan = planImport(reader,account,file,false,now); }
  finally { reader.close(); }
  assert.equal(plan.rows.length,1);
  assert.equal(changes(),initial);
  commitImport(db,plan);
  assert.equal(changes(),initial+1);
  assert.equal(db.prepare("SELECT count(*) n FROM latest_evidence WHERE kind='amex_details'").get().n,1);
  const retry = planImport(db,account,file,false,now);
  assert.equal(retry.duplicate,1);
  commitImport(db,retry);
  assert.equal(db.prepare("SELECT count(*) n FROM transactions").get().n,1);
});

test("Amex Excel alone and Quicken in either order share IDs, preserve labels and expose source details",t => {
  for (const first of ["excel","quicken"]) {
    const {path,db} = fixture(t);
    const excel = amexTransactions([["Transaction Details"],amexHeader,purchase]);
    const quicken = parse(amexQfx,".qfx");
    const account = {...newAccount,isNew:false};
    commitImport(db,planImport(db,newAccount,first === "excel" ? excel : quicken));
    const period = {start:"2026-11-01",end:"2026-11-30"};
    const report = () => readSpending(path,period);
    const original = report().entries[0];
    applyEdit(path,"categorize",{scope:"business"},original.ref);
    const next = planImport(db,account,first === "excel" ? quicken : excel);
    assert.equal(next.rows.length,0);
    assert.equal(next.enriched,first === "excel" ? 0 : 1);
    commitImport(db,next);
    const repeat = planImport(db,account,excel);
    assert.equal(repeat.duplicate,1);
    assert.equal(repeat.detailsUpdates.length,0);
    assert.equal(report().entries.length,1);
    const [row] = report().entries;
    assert.equal(row.ref,original.ref);
    assert.equal(row.cents,340);
    assert.equal(row.label,"business");
    assert.equal(row.payee,"Arts and Crafts");
    assert.equal(row.amex.category,"Supplies");
    assert.equal(row.amex.extended,"Craft store");
    assert.ok(row.amex.annotations.some(([key,value])=>value==="Studio"));
    assert.throws(() => planImport(db,account,amexTransactions([amexHeader,purchase.with(2,3.41)])),/has changed/);
    assert.equal(db.prepare("SELECT count(*) n FROM current_coverage").get().n,0);
  }
});

test("Amex Excel rejects rounded references, invalid dates, ambiguous schemas and unsupported currencies",() => {
  assert.throws(() => amexTransactions([amexHeader,purchase.with(3,123456789012345678)]),/Reference stored as text/);
  assert.throws(() => amexTransactions([amexHeader,purchase.with(0,"02/31/2026")]),/valid/);
  assert.throws(() => amexTransactions([amexHeader.concat("Amount"),purchase]),/distinct/);
  assert.throws(() => amexTransactions([amexHeader.concat("Currency"),purchase.concat("CAD")]),/USD/);
  assert.throws(() => amexTransactions([["Date","Amount"]]),/Amex activity export/);
  const dates = amexTransactions([amexHeader,purchase.with(0,new Date("2026-11-01T00:00:00Z"))]);
  assert.equal(dates.rows[0].day,"2026-11-01");
});
