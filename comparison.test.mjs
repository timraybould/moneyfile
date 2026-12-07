import { applyEdit } from "./fixtures/edits.mjs";
import { change, source } from "./book/store.mjs";
import { recordActivity } from "./book/journal.mjs";
import { recordCoverage } from "./ledger.mjs";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createFixture} from "./fixtures/test-ledger.mjs";
import {compareSpending, calendarMonth, comparisonText} from "./comparison.mjs";
import {openLedger, saveSnapshot} from "./ledger.mjs";
import {readSpending} from "./spending.mjs";

const months = {period:"2026-11",baseline:"2026-10"};
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-compare-"));
  t.after(() => rmSync(dir,{recursive:true}));
  const path = join(dir,"example.sqlite");
  createFixture(path);
  return path;
}

test("reconciles both owner scopes, split receipts, refunds, excluded transfers and pending", t => {
  const path = fixture(t);
  const home = compareSpending(months,path);
  assert.equal(home.complete,true);
  assert.deepEqual(home.months.map(m=>m.total),[20000,24000]);
  assert.equal(home.delta,4000);
  assert.deepEqual(home.range,[4000,4900]);
  assert.deepEqual(home.drivers.map(d=>[d.payee,d.change]),[["Alder Market",3000],["Cedar Hardware",2000],["Elm Cinema",-1000]]);
  const business = compareSpending({...months,scope:"business"},path);
  assert.deepEqual(business.months.map(m=>m.total),[11000,16000]);
  assert.equal(business.delta,5000);
  const november = readSpending(path,calendarMonth("2026-11"));
  const split = november.entries.find(e=>e.description==="Studio tools");
  assert.ok(business.drivers.find(d=>d.payee==="Cedar Hardware").periodRefs.includes(split.ref));
  applyEdit(path,"categorize",{scope:"household"},split.ref);
  assert.equal(compareSpending(months,path).delta,8000);
  assert.equal(compareSpending({...months,scope:"business"},path).delta,1000);
});

test("coverage includes empty accounts and detects an interior gap, including an unfinished last day", t => {
  const path=fixture(t);
  const db=openLedger(path);
  try {
    const stream=db.prepare("SELECT id FROM sources WHERE account_id='studio-checking' AND primary_activity=1").get().id;
    db.exec("DELETE FROM coverage WHERE account_id='studio-checking'");
    const mutation=change(db,"fixture coverage");
    recordCoverage(db,mutation,stream,"studio-checking","2026-10-01","2026-10-18","2026-10-18T18:00:00Z");
    recordCoverage(db,mutation,stream,"studio-checking","2026-10-19","2026-11-30","2026-12-01T20:00:00Z");
  } finally {db.close();}
  const report=compareSpending(months,path);
  assert.equal(report.delta,null);
  assert.deepEqual(report.months[0].gaps,[{account:"Mercury Studio Checking",from:"2026-10-18",to:"2026-10-18"}]);
  assert.deepEqual(report.drivers,[]);
});

test("stale splits go to review; uncertain prior spending can reverse a conclusion", t => {
  const path=fixture(t);
  const db=openLedger(path);
  try {
    const original=db.prepare("SELECT * FROM latest_evidence WHERE kind='activity' AND record_key='oct-hardware'").get();
    db.exec("BEGIN IMMEDIATE");
    recordActivity(db,change(db,"sync"),original.source_id,"gold-card","oct-hardware",{...JSON.parse(original.payload),amount_cents:10000});
    db.exec("COMMIT");
  } finally {db.close();}
  const report=compareSpending(months,path);
  assert.equal(report.months[0].reviewDebit,10000);
  assert.match(comparisonText(report),/could change the conclusion/);
});

test("a second source mapping cannot import the same account twice or advance coverage", t=>{
  const path=fixture(t);
  const db=openLedger(path);
  try {
    source(db,"simplefin","second-feed","studio-checking");
    assert.throws(()=>saveSnapshot(db,{start:"2026-12-01",end:"2026-12-01",revision:1},[
      {source:"simplefin", externalId:"second-feed", id:"another", name:"Duplicate",rows:new Map()}
    ]),/secondary/);
    assert.equal(db.prepare("SELECT count(*) n FROM accounts").get().n,3);
    assert.equal(db.prepare("SELECT revision FROM sync_state").get().revision,1);
  } finally {db.close();}
});

test("empty fully fetched months are true zeroes; historic evidence can be corrected", t=>{
  const path=fixture(t);
  const db=openLedger(path);
  try {
    for (const s of db.prepare("SELECT * FROM sources WHERE primary_activity=1").all())
      recordCoverage(db,change(db,"fixture coverage"),s.id,s.account_id,"2026-08-01","2026-09-30","2026-12-01T20:00:00Z");
  } finally {db.close();}
  const empty=compareSpending({baseline:"2026-08",period:"2026-09"},path);
  assert.equal(empty.complete,true);
  assert.equal(empty.delta,0);
  const october=readSpending(path,calendarMonth("2026-10"));
  const historic=october.entries.find(e=>e.payee==="Elm Cinema");
  applyEdit(path,"categorize",{scope:"business"},historic.ref);
  assert.equal(compareSpending(months,path).months[0].total,16000);
});
