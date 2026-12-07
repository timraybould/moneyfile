import { applyEdit, previewEdit } from "./fixtures/edits.mjs";
import { bookCommand } from "./book/commands.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openLedger, saveSnapshot, syncWindow, syncedAccountSummary } from "./ledger.mjs";
import { readLedger } from "./book/store.mjs";
import { breakdown, readSpending } from "./spending.mjs";
import { snapshot } from "./robinhood.mjs";

test("readers and writers reject another application's version-one database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-format-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "other.sqlite");
  const other = new DatabaseSync(path);
  other.exec(
    "PRAGMA user_version=1; CREATE TABLE example(value TEXT); INSERT INTO example VALUES ('original')",
  );
  other.close();
  for (const open of [readLedger, openLedger])
    assert.throws(() => open(path), /Unsupported moneyfile book format/);
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT value FROM example").get().value, "original");
    assert.equal(check.prepare("SELECT count(*) AS n FROM sqlite_schema").get().n, 1);
  } finally {
    check.close();
  }
});

test("source evidence retains declined, failed and pending purchases while only posted purchases enter the journal", () => {
  const db = openLedger(":memory:");
  try {
    const day = "2026-03-10";
    const statuses = ["DECLINED", "FAILED", "PENDING", "POSTED"];
    const rows = new Map(
      statuses.map((status) => [
        status,
        {
          date: day + "T17:00:00Z",
          type: "PURCHASE",
          merchant: status,
          status,
          amount: "10.00",
        },
      ]),
    );
    saveSnapshot(db, { start: day, end: day, revision: 0 }, [{ id: "gold-card", name: "Card", rows }]);
    const evidence = db
      .prepare(
        "SELECT json_extract(payload,'$.status') AS status FROM latest_evidence WHERE kind='activity' ORDER BY status",
      )
      .all();
    assert.deepEqual(
      evidence.map((row) => row.status),
      statuses,
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_activity").get().n, 4);
    assert.equal(db.prepare("SELECT count(*) AS n FROM current_entries").get().n, 1);
    assert.equal(db.prepare("SELECT amount_minor FROM spending_lines").get().amount_minor, 1000);
  } finally {
    db.close();
  }
});

test("repeated sync, changed tips, replaced pending IDs, and atomic rollback", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-test-"));
  const db = openLedger(join(dir, "book.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  const row = {
    id: "auth",
    date: "2026-12-04T17:25:18-08:00",
    status: "PENDING",
    type: "PURCHASE",
    merchant: "Restaurant",
    amount: "48.76",
  };
  const save = (rows) =>
    saveSnapshot(db, syncWindow(db, new Date("2026-12-05T18:00:00Z")), [
      { id: "card", name: "Card", rows: new Map(rows.map((r) => [r.id, r])) },
    ])[0];
  assert.equal(save([row]).added, 1);
  assert.deepEqual(save([row]), { name: "Card", added: 0, updated: 0, removed: 0 });
  assert.equal(save([{ ...row, amount: "57.00", status: "POSTED" }]).updated, 1);
  const stored = () =>
    db
      .prepare(
        "SELECT record_key,source_amount_minor FROM current_activity WHERE status<>'withdrawn' ORDER BY record_key",
      )
      .all();
  assert.deepEqual(
    stored().map((r) => r.source_amount_minor),
    [5700],
  );

  // Two purchases at the same merchant must remain distinct even with identical amounts.
  const other = { ...row, id: "other" };
  save([other]);
  assert.equal(save([{ ...other, id: "replacement", amount: "55.50", status: "POSTED" }]).removed, 1);
  assert.deepEqual(
    stored().map((r) => r.record_key),
    ["auth", "replacement"],
  );
  const revision = () => db.prepare("SELECT revision FROM sync_state").get().revision;
  const before = revision();
  assert.throws(() => save([other, { ...other, id: "bad", amount: "unknown" }]), /invalid USD/);
  assert.equal(revision(), before);
  assert.equal(stored().length, 2);
});

test("deposit account discovery and pagination through empty and overlapping pages", async () => {
  const row = { id: "tx1" };
  const accounts = await snapshot(
    async (tool, args) => {
      if (tool === "get_bank_accounts")
        return {
          bank_accounts: [
            { id: "checking", name: "Checking", account_type: "CHECKING" },
            { id: "savings", name: "Savings", account_type: "SAVINGS" },
          ],
        };
      if (tool === "get_credit_card_account") return { credit_account: {} };
      if (tool === "get_banking_transactions" && args.account_id === "savings") {
        assert.equal(args.start_date, "2026-01-01");
        return { status: "ok", transactions: [] };
      }
      switch (args.cursor) {
        case undefined:
          return { status: "ok", transactions: [], next: "A" };
        case "A":
          return { status: "ok", transactions: [row], next: "B" };
        case "B":
          return { status: "ok", transactions: [row, { id: "tx2" }] };
        default:
          assert.fail("Unexpected cursor");
      }
    },
    { start: "2026-11-06", end: "2026-12-05", historyStart: "2026-01-01", coveredIds: new Set(["checking"]) },
  );
  assert.deepEqual(
    accounts.map((a) => [a.id, a.rows.size]),
    [
      ["checking:checking", 2],
      ["savings:savings", 0],
      ["gold-card", 2],
    ],
  );
});

test("spending reconciles posted purchases and remembers a correction across sync and reopen", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-spending-"));
  const path = join(dir, "book.sqlite");
  t.after(() => rmSync(dir, { recursive: true }));
  const db = openLedger(path);
  const now = new Date();
  const row = (id, type, amount, status = "POSTED") => [
    id,
    { id, type, amount, status, merchant: "Example", date: now.toISOString() },
  ];
  const accounts = [
    {
      id: "gold-card",
      name: "Gold Card",
      rows: new Map([
        row("a", "PURCHASE", "25.00"),
        row("b", "REFUND", "-3.00"),
        row("c", "PAYMENT", "-25.00"),
        row("d", "PURCHASE", "7.00", "PENDING"),
      ]),
    },
    {
      id: "checking:demo",
      name: "Checking",
      rows: new Map([
        row("e", "CREDIT_CARD_PAYMENT", "-25.00"),
        row("f", "ACH", "-10.00"),
        row("g", "DEBIT_CARD", "-6.00"),
      ]),
    },
  ];
  try {
    saveSnapshot(db, syncWindow(db, now), accounts);
    const before = readSpending(path);
    assert.match(breakdown(before), /net of card refunds\)  \$28.00/);
    const purchase = before.entries.find((e) => e.type === "PURCHASE");
    const stale = previewEdit(path, "categorize", { scope: "transfer" }, purchase.ref);
    applyEdit(path, "categorize", { scope: "business" }, purchase.ref);
    assert.throws(() => bookCommand("apply", [stale], {}, path), /stale_preview/);
    saveSnapshot(db, syncWindow(db, now), accounts);
  } finally {
    db.close();
  }
  const report = breakdown(readSpending(path));
  assert.match(report, /net of card refunds\)  \$3.00/);
  assert.match(report, /Business  \$25.00.*Needs review  \$10.00/);
});

test("savings balance is available offline even without transactions and refreshes in place", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-deposits-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "book.sqlite");
  const db = openLedger(path);
  try {
    const now = new Date("2026-12-05T18:00:00Z");
    const account = {
      id: "savings:one",
      externalId: "one",
      name: "Joint Savings",
      kind: "savings",
      rows: new Map(),
      currentBalance: "0",
      observedAt: now.toISOString(),
    };
    const sync = () => saveSnapshot(db, syncWindow(db, now), [account]);
    sync();
    assert.match(syncedAccountSummary(path), /Joint Savings · \$0.00 balance as of/);
    account.currentBalance = "108007.9";
    sync();
    assert.match(syncedAccountSummary(path), /Joint Savings · \$108,007.90 balance as of/);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM balance_observations b JOIN latest_evidence e ON e.id=b.evidence_id WHERE b.basis='posted'",
        )
        .get().n,
      1,
    );
    assert.equal(db.prepare("SELECT kind FROM accounts").get().kind, "savings");
    assert.ok(syncWindow(db, now).coveredIds.has("one"));
  } finally {
    db.close();
  }
});
