import { applyEdit, previewEdit } from "./fixtures/edits.mjs";
import { bookCommand } from "./book/commands.mjs";
import { openLedger } from "./ledger.mjs";
import { createFixture } from "./fixtures/test-ledger.mjs";
import { compareSpending } from "./comparison.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountSummary } from "./accounts.mjs";
import { describePlan, planningItems, planningUpdate } from "./planning.mjs";

test("mortgage updates retain original balance date, terms and history", t => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-loan-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, "book.sqlite");
  const original = {kind:"mortgage", name:"Home", asOf:"2020-03-15",
    balance:"300000", rate:"3.375", payment:"2450.72", frequency:"monthly", paymentScope:"including escrow", startDate:"2018-01-30"};
  applyEdit(path,"plan",original);
  const update = {kind:"mortgage", name:"home", asOf:"2021-01-01", payment:"2495"};
  const stale=previewEdit(path,"plan",{...update,payment:"22"});
  applyEdit(path,"plan",update);
  const current = planningItems(path)[0];
  assert.equal(current.dates.balance, original.asOf);
  assert.equal(current.fields.rate,"3.375");
  assert.equal(current.fields.payment,249500);
  assert.equal(planningItems(path, original.asOf)[0].fields.payment,245072);
  assert.throws(() => bookCommand("apply",[stale],{},path), /stale_preview/);
  assert.match(accountSummary(path), /Loans\nHome.*300,000.00 owed as of 2020-03-15.*3.375%.*2,495.00 payment monthly.*including escrow.*2018-01-30/);
});

test("named goals accept partial targets, separate earmarks and calculate a gap only from known amounts", t => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-goals-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, "book.sqlite");
  const goal = {kind:"goal", name:"College", asOf:"2020-03-15"};
  const save=fields=>applyEdit(path,"plan",{...goal,...fields});
  save({});
  assert.match(accountSummary(path), /Savings goals\nCollege$/);
  save({target:"80000.50", due:"2035"});
  assert.doesNotMatch(accountSummary(path), /left to save/);
  save({saved:"10000.25"});
  save({name:"Wedding", saved:"0", due:"2037-06"});
  save({name:"Tax bill",target:"500",saved:"505"});
  const summary = accountSummary(path);
  assert.match(summary,/College.*70,000.25 left to save.*2035/);
  assert.match(summary,/Wedding.*0.00 set aside.*2037-06/);
  assert.match(summary,/Tax bill.*0.00 left to save/);
  assert.throws(() => planningUpdate({...goal, due:"2030-02-29"}), /valid date/);
  assert.throws(() => planningUpdate({...goal, saved:"-2"}), /nonnegative/);
  assert.throws(() => planningUpdate({...goal, balance:"12"}), /Unexpected field/);
});

test("auto and unspecified loans are liabilities with stable IDs and no spending coverage requirement", t => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-auto-"));
  t.after(() => rmSync(dir, {recursive:true}));
  const path = join(dir, "book.sqlite");
  createFixture(path);
  const months = {period:"2026-11", baseline:"2026-10"};
  const before = compareSpending(months,path);
  const save=input=>applyEdit(path,"plan",{kind:"loan",asOf:"2020-10-01",...input});
  save({name:"Car", balance:"12000"});
  const id = planningItems(path)[0].accountId;
  save({name:"Car", asOf:"2020-11-01", subtype:"auto", payment:"450", renameTo:"Honda"});
  save({name:"Honda", asOf:"2020-11-01", payment:"450"});
  save({name:"Other", balance:"200"});
  assert.throws(() => save({name:"Honda", renameTo:"Other"}), /nickname/);
  const car = planningItems(path).find(r => r.name === "Honda");
  assert.equal(car.accountId,id);
  assert.equal(car.fields.balance,1200000);
  assert.equal(car.dates.balance,"2020-10-01");
  assert.match(accountSummary(path), /Honda · Auto loan/);
  assert.deepEqual(compareSpending(months,path),before);
  const db=openLedger(path);
  try {
    assert.deepEqual(db.prepare("SELECT DISTINCT kind FROM accounts ORDER BY kind").all().map(a=>a.kind),
      ["checking","credit_card","loan"]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sources WHERE account_id=?").get(id).n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM loan_terms WHERE account_id=?").get(id).n,2);
  } finally { db.close(); }
});

test("mortgage setup preserves original borrowing and dated payment history without creating a balance", t => {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-original-"));
  t.after(() => rmSync(dir,{recursive:true}));
  const path = join(dir,"book.sqlite");
  const setup = {kind:"loan", subtype:"mortgage", name:"Home", asOf:"2025-06-01",
    originalPrincipal:"200000", startDate:"2020-06", rate:"3.0", monthlyPrincipalAndInterest:"900", scheduledPaymentsOnly:true};
  applyEdit(path,"plan",setup);
  const original = planningItems(path)[0];
  assert.equal(original.fields.balance,undefined);
  assert.equal(original.fields.frequency,"monthly");
  assert.equal(original.fields.paymentScope,"principal and interest");
  assert.equal(original.fields.payment,90000);
  assert.equal(original.fields.originalPrincipal,20000000);
  assert.match(describePlan(original), /200,000.00 originally borrowed/);
  const observed = {kind:"loan",name:"Home",balance:"175123.45",asOf:"2025-06-02"};
  applyEdit(path,"plan",observed);
  const latest = planningItems(path)[0];
  assert.equal(latest.fields.balance,17512345);
  assert.equal(latest.fields.originalPrincipal,20000000);
  assert.equal(latest.dates.balance,"2025-06-02");
  assert.equal(latest.dates.scheduledPaymentsOnly,"2025-06-01");
  assert.equal(latest.fields.scheduledPaymentsOnly,true);
});

test("existing outstanding balance survives addition of origination fields", t => {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-loan-upgrade-"));
  t.after(() => rmSync(dir,{recursive:true}));
  const path = join(dir,"book.sqlite");
  const balance = {kind:"loan",name:"Home",balance:"98765.43",asOf:"2025-04-30"};
  applyEdit(path,"plan",balance);
  const before = planningItems(path).find(item=>item.name===balance.name);
  assert.equal(before.fields.originalPrincipal,undefined);
  const add = {kind:"loan",name:"Home",originalPrincipal:"150000",asOf:"2025-05-15"};
  applyEdit(path,"plan",add);
  const after = planningItems(path).find(item=>item.name===balance.name);
  assert.equal(after.accountId,before.accountId);
  assert.equal(after.fields.balance,9876543);
  assert.equal(after.dates.balance,"2025-04-30");
  assert.equal(after.fields.originalPrincipal,15000000);
});
