import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger, saveSnapshot, syncWindow } from "./ledger.mjs";
import { brokerageSnapshot, brokerageSummary } from "./brokerage.mjs";

test("brokerage uses account-specific identifiers and replaces complete snapshots atomically", async t => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-holdings-"));
  const path = join(dir, "test.sqlite");
  const db = openLedger(path);
  t.after(() => { db.close(); rmSync(dir, {recursive:true}); });
  async function read(tool, args) {
    if (tool === "get_accounts") return {accounts:[{account_number:"account", rhs_account_number:"securities", type:"cash"}]};
    if (tool === "get_crypto_positions") {
      assert.equal(args.rhs_account_number, "securities");
      return {results:[{currency:{code:"BTC"}, quantity:"0.02"}]};
    }
    assert.equal(args.account_number, "account");
    if (tool === "get_portfolio") return {total_value:"103.123", cash:"2.25", currency:"USD"};
    assert.equal(args.nonzero, true);
    if (tool === "get_option_positions") return {positions:[]};
    assert.equal(tool, "get_equity_positions");
    return args.cursor ? {positions:[{symbol:"XYZ", quantity:"0.123456789", average_buy_price:"3.45"}]} :
      {positions:[], next:"next-page"};
  }
  const accounts = await brokerageSnapshot(read);
  const save = data => saveSnapshot(db, syncWindow(db, new Date()), [], undefined, data);
  save(accounts);
  save(accounts);
  assert.equal(db.prepare("SELECT count(*) AS n FROM positions p JOIN latest_evidence e ON e.id=p.set_id WHERE e.kind='brokerage_snapshot'").get().n, 2);
  const before = brokerageSummary(path);
  assert.match(before,/XYZ · 0.123456789 shares · avg buy \$3.45\/share/);
  assert.match(before,/\$103\.12 account value/);
  assert.match(before,/BTC · 0.02 units/);
  assert.throws(() => save([accounts[0],accounts[0]]));
  assert.equal(brokerageSummary(path), before);
  save([{...accounts[0],positions:[]}]);
  assert.doesNotMatch(brokerageSummary(path),/XYZ|BTC/);
});
