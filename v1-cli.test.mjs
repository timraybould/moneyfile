import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFixture } from "./fixtures/test-ledger.mjs";
import { openLedger, saveSnapshot, syncWindow } from "./ledger.mjs";
import { change } from "./book/store.mjs";
import { recordPrice } from "./book/observations.mjs";

const binary = fileURLToPath(new URL("./bin/moneyfile.mjs", import.meta.url));
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-v1-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "book.sqlite");
  const env = { ...process.env, MONEYFILE_LEDGER_PATH: path };
  const invoke = (...args) =>
    spawnSync(process.execPath, [binary, ...args, "--json"], { env, encoding: "utf8" });
  const run = (...args) => {
    const r = invoke(...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const apply = (...args) => run("apply", run(...args).token);
  return { path, dir, run, invoke, env, apply };
}
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("standalone preview is read-only, competing applies serialize, receipts replay and report references expire", async (t) => {
  const { path, run, env, invoke } = setup(t);
  createFixture(path);
  const before = hash(path);
  const report = run("compare", "2026-10", "2026-11");
  const rows = run("explain", report.explain_ref);
  assert.equal(report.change_minor, "4000");
  assert.deepEqual(report.change_range_minor, ["4000", "4900"]);
  assert.equal(rows.periods.length, 2);
  assert.deepEqual(
    rows.periods.map((period) => {
      const split = period.entries.find((line) => line.payee === "Cedar Hardware");
      return [split.cents, split.transaction_total_minor];
    }),
    [
      [6000, "8000"],
      [8000, "12000"],
    ],
  );
  const check = run("review").items.find((r) => r.payee === "Check awaiting classification");
  const home = run("categorize", check.ref, "--scope", "household"),
    studio = run("categorize", check.ref, "--scope", "business");
  assert.equal(hash(path), before);
  const tokens = [home.token, studio.token];
  const children = tokens.map((token) =>
    spawn(process.execPath, [binary, "apply", token, "--json"], { env, stdio: "ignore" }),
  );
  const statuses = await Promise.all(children.map((child) => once(child, "exit").then(([code]) => code)));
  assert.deepEqual([...statuses].sort(), [0, 1]);
  const receipt = run("apply", tokens[statuses.indexOf(0)]);
  assert.deepEqual(run("apply", tokens[statuses.indexOf(0)]), receipt);
  assert.match(invoke("apply", tokens[statuses.indexOf(1)]).stderr, /stale_preview/);
  assert.match(invoke("explain", report.explain_ref).stderr, /revision_unavailable/);
  assert.equal(run("explain", check.ref).revisions.length, 2);
  assert.equal(run("verify").ok, true);
});

test("transfer matching survives resync and reopens the observed sides on a contradictory correction", (t) => {
  const { path, run, apply } = setup(t);
  createFixture(path);
  const items = run("review").items.filter((r) => r.effective_day === "2026-11-27");
  const [a, b] = items;
  const result = apply("transfer", a.ref, b.ref);
  const last = run("explain", result.transaction_id).revisions.at(-1);
  assert.equal(last.postings.length, 2);
  assert.equal(run("verify").ok, true);
  const db = openLedger(path);
  try {
    const row = {
      date: "2026-11-27T12:00:00-08:00",
      type: "PAYMENT",
      status: "POSTED",
      amount: "-279.00",
      merchant: "Payment",
    };
    saveSnapshot(db, { start: "2026-11-27", end: "2026-11-27", revision: 1 }, [
      { id: "gold-card", name: "Card", rows: new Map([["nov-payment", row]]) },
    ]);
  } finally {
    db.close();
  }
  assert.equal(run("verify").ok, true);
  assert.equal(run("review").items.filter((r) => r.effective_day === "2026-11-27").length, 2);
});

test("scoped rules, receipt splits, expected expenses, lender allocations and offline valuation use one book", (t) => {
  const { path, dir, run, apply } = setup(t);
  createFixture(path);
  const category = apply("category", "--input", JSON.stringify({ name: "Supplies" })).category_id;
  apply(
    "rule",
    "--input",
    JSON.stringify({ payee: "Example Store", category, scope: "business", from_day: "2020-01-01" }),
  );
  const file = join(dir, "card.csv");
  writeFileSync(file, "Date,Description,Amount\n2026-11-15,Example Store,54.00");
  run(
    "import",
    file,
    "--account",
    "Second card",
    "--kind",
    "credit_card",
    "--spending-sign",
    "positive",
    "--apply",
  );
  const purchase = run("spending", "2026-11").entries.find((r) => r.payee === "Example Store");
  assert.equal(purchase.label, "business");
  const reason = run("explain", purchase.ref).revisions.at(-1);
  assert.ok(reason.postings.some((p) => p.decisions.some((d) => d.origin === "rule")));
  apply(
    "receipt",
    purchase.ref,
    "--input",
    JSON.stringify({
      lines: [
        { description: "Home", amount_minor: "3000", scope: "household" },
        { description: "Studio", amount_minor: "2400", scope: "business" },
      ],
    }),
  );
  assert.equal(run("spending", "2026-11").classified_minor, "27000");
  apply(
    "plan",
    "--input",
    JSON.stringify({ kind: "expected_expense", name: "Roof", target: "12000", saved: "4000", due: "2028" }),
  );
  const loan = apply(
    "plan",
    "--input",
    JSON.stringify({
      kind: "loan",
      name: "Car",
      balance: "1000",
      originalPrincipal: "1000",
      monthlyPrincipalAndInterest: "100",
      rate: "0",
    }),
  );
  const check = run("review").items.find((r) => r.payee === "Check awaiting classification");
  apply(
    "loan-payment",
    check.ref,
    "--input",
    JSON.stringify({ loan_id: loan.account_id, principal_minor: "700", interest_minor: "200" }),
  );
  assert.equal(run("loan", "estimate", loan.account_id, "--payments-made", "2").estimated_minor, "80000");
  assert.equal(run("spending", "2026-11").classified_minor, "27200");
  assert.equal(run("verify").ok, true);
  apply(
    "holding",
    "--input",
    JSON.stringify({
      kind: "position",
      account: "IRA",
      accountType: "Roth IRA",
      symbol: "ABC",
      shares: "2",
      asOf: "2026-11-01",
    }),
  );
  const db = openLedger(path);
  try {
    for (const [day, price] of [
      ["2026-11-30", "10.25"],
      ["2026-12-01", "20.25"],
    ])
      recordPrice(db, change(db, "quote fixture"), "stock", "ABC", { as_of: day, price }, Date.parse(day));
  } finally {
    db.close();
  }
  assert.equal(run("value", "roth", "--as-of", "2026-11-30").cents, 2050);
  assert.equal(run("value", "roth", "--as-of", "2026-10-31").complete, false);
});

test("a backup preserves the book identity, revision and report evidence and refuses to overwrite",t=>{
  const {path,dir,run,invoke,env}=setup(t);
  createFixture(path);
  const backup=join(dir,"snapshot.sqlite");
  const source=run("compare","2026-10","2026-11");
  assert.equal(run("backup",backup).ok,true);
  const copy=spawnSync(process.execPath,[binary,"compare","2026-10","2026-11","--json"],
    {env:{...env,MONEYFILE_LEDGER_PATH:backup},encoding:"utf8"});
  assert.equal(copy.status,0,copy.stderr);
  assert.deepEqual(JSON.parse(copy.stdout),source);
  assert.equal(invoke("backup",backup).status,1);
});

test("an independent statement can expose wrong IDs or offsetting amounts while its closing balance ties", (t) => {
  const { path, run, apply, invoke } = setup(t);
  createFixture(path);
  const stmt = {
    reference: "Nov checking",
    start: "2026-11-01",
    end: "2026-11-30",
    opening_minor: "40000",
    closing_minor: "11100",
  };
  const check = (members) =>
    apply(
      "statement",
      "home-checking",
      "--input",
      JSON.stringify({ ...stmt, ...(members ? { members } : {}) }),
    ).reconciliation;
  assert.equal(check().status, "balance_agrees");
  const mismatch = check([
    { id: "nov-check", amount_minor: "-1000" },
    { id: "nov-pay", amount_minor: "-27900" },
  ]);
  assert.equal(mismatch.difference_minor, "0");
  assert.equal(mismatch.amount_mismatches.length, 2);
  assert.equal(invoke("verify").status, 1);
  const identities = check([{ id: "nov-pay" }, { id: "wrong-check" }]);
  assert.deepEqual(identities.missing, ["wrong-check"]);
  assert.deepEqual(identities.unexpected, ["nov-check"]);
  assert.equal(
    check([
      { id: "nov-check", amount_minor: "-900" },
      { id: "nov-pay", amount_minor: "-28000" },
    ]).status,
    "reconciled",
  );
  assert.equal(run("verify").ok, true);
});

test("an ambiguous file row can corroborate a purchase and returns to review if the bank corrects it", (t) => {
  const { path, dir, run, apply } = setup(t);
  createFixture(path);
  const file = join(dir, "export.csv");
  writeFileSync(file, "Date,Description,Amount\n2026-11-05,Alder Market,150.00\n");
  run("import", file, "--account", "gold-card", "--spending-sign", "positive", "--apply");
  const held = run("review").held[0];
  const purchase = run("spending", "2026-11").entries.find(
    (r) => r.payee === "Alder Market" && r.cents === 15000,
  );
  assert.equal(run("compare", "2026-10", "2026-11").change_minor, null);
  apply(
    "overlap",
    held.evidence_id,
    "--input",
    JSON.stringify({ decision: "duplicate", target: purchase.ref }),
  );
  assert.equal(run("compare", "2026-10", "2026-11").change_minor, "4000");
  assert.equal(run("verify").ok, true);
  const db = openLedger(path);
  try {
    saveSnapshot(
      db,
      { start: "2026-11-05", end: "2026-11-05", revision: syncWindow(db, new Date()).revision },
      [
        {
          id: "gold-card",
          name: "Card",
          rows: new Map([
            [
              "nov-market",
              {
                date: "2026-11-05T12:00:00-08:00",
                type: "PURCHASE",
                status: "POSTED",
                amount: "160.00",
                merchant: "Alder Market",
              },
            ],
          ]),
        },
      ],
    );
  } finally {
    db.close();
  }
  assert.equal(run("review").held[0].evidence_id, held.evidence_id);
  assert.equal(run("verify").ok, true);
  apply("overlap", held.evidence_id, "--input", JSON.stringify({ decision: "include" }));
  assert.equal(run("compare", "2026-10", "2026-11").change_minor, "20000");
  assert.equal(run("verify").ok, true);
});
