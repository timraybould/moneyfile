import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openLedger } from "./ledger.mjs";
import { calendarMonth } from "./comparison.mjs";
import { mercuryMonth, requireReadOnly, saveMercuryMonth } from "./mercury.mjs";

test("Mercury month matches statement IDs and balances before committing either business", async t => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-mercury-"));
  const db = openLedger(join(dir, "test.sqlite"));
  t.after(() => { db.close(); rmSync(dir, {recursive: true}); });
  const period = calendarMonth("2026-11");
  const snapshot = async (id, statementTx = "sale") => mercuryMonth(async tool => {
    if (tool === "getAccounts") return {page: {}, accounts: [{id, legalBusinessName: id, kind: "checking"}]};
    if (tool === "getAccountStatements") return {page: {}, statements: [
      {id: "nov", startDate: period.start, endDate: period.end, endingBalance: 9.99, transactions: [{id: statementTx}]},
      {id: "oct", startDate: "2026-10-01", endDate: "2026-10-31", endingBalance: 10},
    ]};
    assert.equal(tool, "listTransactions");
    return {page: {}, transactions: [{id: "sale", accountId: id, postedAt: "2026-11-01T00:05:00Z",
      amount: -0.01, kind: "debitCardTransaction"}]};
  }, period);
  await assert.rejects(snapshot("A", "different-id"), /IDs differ/);
  const [a] = await snapshot("A");
  const [b] = await snapshot("B");
  const save = accounts => saveMercuryMonth(db, {...period, ...db.prepare("SELECT revision FROM sync_state").get()}, accounts);
  assert.throws(() => save([a, a]), /same account/);
  assert.throws(() => save([a, {...b, statement: {...b.statement, closing: 998}}]), /Local ledger differs/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM accounts").get().n, 0);
  assert.deepEqual(save([a, b]).map(r => r.added), [1, 1]);
  assert.deepEqual(save([a, b]).map(r => [r.added, r.updated]), [[0, 0], [0, 0]]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM statements").get().n, 2);
});

test("Mercury rejects grants with missing or broader permissions", () => {
  requireReadOnly("read offline_access");
  for (const scope of [undefined, "offline_access", "read write"]) assert.throws(() => requireReadOnly(scope), /permission/);
});

test("only the account opening month can reconcile without a preceding statement", async () => {
  const period = calendarMonth("2026-03");
  const load = createdAt => mercuryMonth(async tool => {
    if (tool === "getAccounts") return {page: {}, accounts: [{id: "new", legalBusinessName: "Business", kind: "checking", createdAt}]};
    if (tool === "getAccountStatements") return {page: {}, statements: [
      {id: "first", startDate: period.start, endDate: period.end, endingBalance: 0, transactions: []},
    ]};
    return {page: {}, transactions: []};
  }, period);
  const [account] = await load("2026-03-11");
  assert.equal(account.statement.priorId, null);
  assert.equal(account.statement.opening, 0);
  await assert.rejects(load("2026-02-28"), /complete Mercury statement for 2026-02/);
});
