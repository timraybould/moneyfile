// Exercise the runtime SQLite constraints directly in a fresh in-memory book.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const schema = readFileSync(new URL("../book/001.sql", import.meta.url), "utf8");
const november = "2026-11-30";
const december = "2026-12-01";

function book(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
  db.exec(schema);
  db.exec(`
    INSERT INTO book VALUES (1, 'demo', 'USD', 'America/New_York');
    INSERT INTO changes VALUES (1, '2026-12-02T12:00:00Z', 'user', 'manual', 'example', 'example', '{}');
    INSERT INTO scopes VALUES ('home','Household','household'), ('studio','Studio','business');
    INSERT INTO accounts (id, name, default_scope_id, kind) VALUES
      ('checking','Checking','home','checking'), ('card','Card','home','credit_card'),
      ('loan','Car loan','home','loan');
    INSERT INTO connections VALUES ('local','manual','Manual entries');
    INSERT INTO sources (id, connection_id, external_key) VALUES ('user','local','assertions');
    INSERT INTO evidence VALUES ('note','user','manual','example',1,1,'2026-12-02T12:00:00Z','{}');
    INSERT INTO categories (id, name, kind) VALUES ('supplies','Supplies','expense'),
      ('tools','Tools','expense'), ('interest','Interest','expense'), ('fees','Fees','expense');
  `);
  return db;
}

function enter(db, transactionId, version, lines, reason = "note") {
  const entryId = transactionId + "-v" + version;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (version === 1) db.prepare("INSERT INTO transactions VALUES (?)").run(transactionId);
    const insert = db.prepare(`INSERT INTO postings
      (entry_id, line_no, effective_day, amount_minor, account_id, category_id, system_role, scope_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [index, line] of lines.entries()) {
      insert.run(entryId, index + 1, line.day ?? november, line.amount, line.account ?? null,
        line.category ?? null, line.role ?? null, line.scope ?? null);
      if (line.evidence) {
        db.prepare("INSERT INTO posting_evidence VALUES (?, ?, ?)").run(entryId, index + 1, line.evidence);
      }
    }
    db.prepare(`INSERT INTO journal_entries (id, transaction_id, version, change_id, reason_id, state)
      VALUES (?, ?, ?, 1, ?, ?)`).run(entryId, transactionId, version, reason, lines.length ? "booked" : "void");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return entryId;
}

function spending(db, scope) {
  return db.prepare("SELECT coalesce(sum(amount_minor), 0) AS total FROM spending_lines WHERE scope_id = ?")
    .get(scope).total;
}

test("receipt splits and a refund count exactly once in their respective scopes", t => {
  const db = book(t);
  enter(db, "hardware", 1, [
    { account: "card", amount: -12000 }, { category: "supplies", scope: "home", amount: 8000 },
    { category: "tools", scope: "studio", amount: 4000 }
  ]);
  enter(db, "refund", 1, [
    { account: "card", amount: 2000 }, { category: "supplies", scope: "home", amount: -2000 }
  ]);
  assert.equal(spending(db, "home"), 6000);
  assert.equal(spending(db, "studio"), 4000);
});

test("one posting can explain its category by rule and its scope by an individual correction", t => {
  const db = book(t);
  db.exec(`INSERT INTO rule_versions
    (id,rule_id,version,evidence_id,enabled,from_day,priority,match_payee,category_id)
    VALUES ('hardware-1','hardware',1,'note',1,'2026-11-01',10,'cedar hardware','tools')`);
  const purchase = enter(db, "purchase", 1, [
    { account: "card", amount: -3000 }, { category: "tools", scope: "studio", amount: 3000 }
  ]);
  const classify = db.prepare("INSERT INTO classification_decisions VALUES (?,2,?,?,?,?)");
  classify.run(purchase, "category", "rule", "note", "hardware-1");
  classify.run(purchase, "scope", "user", "note", null);
  db.exec(`INSERT INTO rule_versions
    (id,rule_id,version,evidence_id,enabled,from_day,priority,match_payee,category_id)
    VALUES ('hardware-2','hardware',2,'note',1,'2026-12-01',10,'cedar hardware','supplies')`);
  const decision = db.prepare(`SELECT p.category_id, d.rule_version_id FROM current_postings p
    JOIN classification_decisions d USING (entry_id,line_no) WHERE d.field='category'`).get();
  assert.equal(decision.category_id, "tools");
  assert.equal(decision.rule_version_id, "hardware-1");
  assert.equal(spending(db, "studio"), 3000);
});

test("one transfer balances daily and agrees with both accounts' statement cutoffs", t => {
  const db = book(t);
  db.exec(`INSERT INTO evidence VALUES
    ('checking-stmt','user','statement','checking-nov',1,1,'2026-12-02T12:00:00Z','{}'),
    ('card-stmt','user','statement','card-dec-1',1,1,'2026-12-02T12:00:00Z','{}')`);
  enter(db, "payment", 1, [
    { account: "checking", amount: -10000, evidence: "checking-stmt" }, { role: "transfer_in_transit", amount: 10000 },
    { role: "transfer_in_transit", day: december, amount: -10000 },
    { account: "card", day: december, amount: 10000, evidence: "card-stmt" }
  ]);
  db.exec(`INSERT INTO statements VALUES
    ('checking-stmt', 'checking', '2026-11-01', '2026-11-30', 120000, 110000),
    ('card-stmt', 'card', '2026-12-01', '2026-12-01', -28000, -18000)`);
  const differences = db.prepare(`SELECT s.closing_minor - s.opening_minor -
    coalesce(sum(p.amount_minor),0) AS amount FROM statements s LEFT JOIN current_postings p
    ON p.account_id = s.account_id AND p.effective_day BETWEEN s.start_day AND s.end_day
    GROUP BY s.evidence_id`).all();
  assert.deepEqual(differences.map(row => row.amount), [0, 0]);
  const through = db.prepare(`SELECT coalesce(sum(amount_minor),0) AS cents FROM current_postings
    WHERE system_role = 'transfer_in_transit' AND effective_day <= ?`);
  assert.equal(through.get(november).cents, 10000);
  assert.equal(through.get(december).cents, 0);
  const card = db.prepare(`SELECT coalesce(sum(amount_minor),0) AS cents FROM current_postings
    WHERE account_id = 'card' AND effective_day <= ?`);
  assert.equal(card.get(november).cents, 0);
  assert.equal(card.get(december).cents, 10000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM spending_lines").get().n, 0);
});

test("a corrected movement retains its source history and counts only the revised amount", t => {
  const db = book(t);
  db.exec(`
    INSERT INTO sources VALUES ('bank-card','local','card-feed','card',1);
    INSERT INTO evidence VALUES ('auth','bank-card','activity','123',1,1,'2026-11-28T12:00:00Z','{"amount":"10.00"}');
    INSERT INTO activity_observations VALUES ('auth','pending',NULL,NULL,-1000,'Cafe',NULL,'auth');
  `);
  assert.equal(spending(db, "home"), 0);
  const observation = db.prepare(`INSERT INTO evidence
    VALUES (?, 'bank-card', 'activity', '123', ?, 1, '2026-12-02T12:00:00Z', ?)`);
  for (const [id, version, cents] of [["posted", 2, 1000], ["corrected", 3, 1200]]) {
    observation.run(id, version, JSON.stringify({ amount_minor: cents }));
    db.prepare("INSERT INTO activity_observations VALUES (?, 'posted', NULL, ?, ?, 'Cafe', NULL, 'sale')")
      .run(id, november, -cents);
    enter(db, "cafe", version - 1, [
      { account: "card", amount: -cents, evidence: id }, { category: "supplies", scope: "home", amount: cents }
    ], id);
  }
  assert.throws(() => observation.run("repeat", 3, "{}"), /UNIQUE/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM activity_observations").get().n, 3);
  assert.equal(db.prepare("SELECT id FROM latest_evidence WHERE source_id = 'bank-card'").get().id, "corrected");
  assert.equal(spending(db, "home"), 1200);
  assert.equal(db.prepare(`SELECT evidence_id FROM posting_evidence
    JOIN current_postings USING (entry_id, line_no) WHERE transaction_id = 'cafe'`).get().evidence_id, "corrected");
  assert.equal(db.prepare("SELECT evidence_id FROM posting_evidence WHERE entry_id = 'cafe-v1'").get().evidence_id, "posted");
});

test("lender evidence resolves one cash payment into principal, interest and fee", t => {
  const db = book(t);
  db.exec(`INSERT INTO evidence VALUES
    ('lender','user','statement','loan-nov',1,1,'2026-12-02T12:00:00Z','{"principal_paid":"1100.00"}')`);
  enter(db, "loan-payment", 1, [{ account: "checking", amount: -150000 }, { role: "unresolved", amount: 150000 }]);
  assert.equal(spending(db, "home"), 0);
  enter(db, "loan-payment", 2, [
    { account: "checking", amount: -150000 }, { account: "loan", amount: 110000, evidence: "lender" },
    { category: "interest", scope: "home", amount: 35000 }, { category: "fees", scope: "home", amount: 5000 }
  ], "lender");
  assert.equal(spending(db, "home"), 40000);
  assert.equal(db.prepare("SELECT sum(amount_minor) AS cents FROM current_postings WHERE account_id='checking'").get().cents, -150000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM current_postings WHERE system_role='unresolved'").get().n, 0);
});

test("a position, two valuation dates and a funded forecast require no money movements", t => {
  const db = book(t);
  db.exec(`
    INSERT INTO accounts (id, name, kind) VALUES ('ira','Retirement','retirement');
    INSERT INTO instruments VALUES ('fund','Example fund','EXM','fund');
    INSERT INTO position_sets VALUES ('initial','note','ira','2026-11-15','fund','partial');
    INSERT INTO positions (set_id,instrument_id,side,quantity) VALUES ('initial','fund','long','2.5');
    INSERT INTO evidence VALUES
      ('nov-price','user','quote','nov',1,1,'2026-12-01T12:00:00Z','{}'),
      ('dec-price','user','quote','dec',1,1,'2026-12-02T12:00:00Z','{}');
    INSERT INTO price_observations VALUES
      ('nov-price','fund','120.25','USD','2026-11-30','close'),
      ('dec-price','fund','140.50','USD','2026-12-01','close');
    INSERT INTO plans VALUES ('roof','expected_expense');
    INSERT INTO plan_versions VALUES ('roof',1,'note','2026-11-01','Roof','home',1200000,'2028','active',NULL);
    INSERT INTO goal_savings VALUES ('note','roof','2026-11-20',400000);
  `);
  const atNovemberEnd = db.prepare(`SELECT price FROM price_observations WHERE instrument_id = ?
    AND as_of <= ? ORDER BY as_of DESC LIMIT 1`).get("fund", november);
  assert.equal(atNovemberEnd.price, "120.25");
  const roof = db.prepare(`SELECT v.target_minor - s.saved_minor AS gap, v.due_date FROM plan_versions v
    JOIN goal_savings s USING (plan_id) WHERE v.plan_id = 'roof'`).get();
  assert.equal(roof.gap, 800000);
  assert.equal(roof.due_date, "2028");
  assert.equal(db.prepare("SELECT count(*) AS n FROM current_postings").get().n, 0);
});

test("partial writes roll back, closed entries retain history and voids remove current effects", t => {
  const db = book(t);
  const debit = { account: "checking", amount: -100 };
  const expense = { category: "supplies", scope: "home", amount: 100 };
  assert.throws(() => enter(db, "wrong", 1, [debit, { ...expense, amount: 99 }]), /balance/);
  assert.throws(() => enter(db, "wrong", 1, [debit, { ...expense, day: december }]), /balance/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM transactions").get().n, 0);
  enter(db, "good", 1, [debit, expense]);
  assert.throws(() => db.exec("UPDATE postings SET amount_minor=1"), /append/);
  assert.throws(() => db.exec("DELETE FROM journal_entries"), /append/);
  assert.throws(() => db.exec(`INSERT INTO postings (entry_id,line_no,effective_day,amount_minor,account_id)
    VALUES ('good-v1',3,'2026-11-30',20,'checking')`), /append/);
  assert.throws(() => enter(db, "good", 3, []), /version/);
  enter(db, "good", 2, []);
  assert.equal(spending(db, "home"), 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM postings").get().n, 2);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
