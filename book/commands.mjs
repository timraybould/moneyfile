import { backupBook } from "./backup.mjs";
import { page } from "./reports.mjs";
import { periodEntries } from "../spending.mjs";
import { edits, fields, perform, required } from "./edits.mjs";
import { netWorth } from "./worth.mjs";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { change, digest, ledgerFile, openLedger, readLedger, revision } from "./store.mjs";
import { reconcile, verify } from "./checks.mjs";
import { planningItems } from "../planning.mjs";
import { monthlyLoanEstimate } from "../loan-schedule.mjs";
import { validDay } from "../manual.mjs";
import { calendarMonth } from "../comparison.mjs";

const registry = {
  "net-worth": ["Report signed account values, dates and missing prices", "net-worth --as-of 2026-11-30"],
  accounts: ["List accounts, balances, holdings and plans", "accounts"],
  spending: ["Summarize net posted spending and unresolved amounts", "spending 2026-11 --scope household"],
  compare: ["Compare spending across covered periods", "compare 2026-10 2026-11"],
  import: ["Import statement activity", "import FILE --account ID --preview"],
  sync: ["Refresh authorized bank data", "sync mercury 2026-11"],
  login: ["Authorize a bank connection", "login mercury"],
  simplefin: ["Manage a SimpleFIN connection", "simplefin connect"],
  quotes: ["Refresh public market prices", "quotes AAPL"],
  value: ["Value investments with dated local prices", "value all --as-of 2026-11-30"],
  describe: ["Discover commands and their inputs", "describe categorize"],
  explain: ["Trace a transaction and its decisions to evidence", "explain TRANSACTION_ID"],
  review: ["List movements needing classification or matching", "review"],
  verify: ["Check journal invariants and statement discrepancies", "verify"],
  statement: [
    "Record independent statement balances and an optional transaction roster",
    `statement ACCOUNT_ID --input '{"reference":"November","start":"2026-11-01","end":"2026-11-30","opening_minor":"10000","closing_minor":"9100"}'`,
  ],
  reconcile: ["Check accounts against statements", "reconcile --account ACCOUNT_ID"],
  backup: ["Create a consistent, offline-readable copy", "backup DESTINATION"],
  categorize: [
    "Assign a category or scope to one spending line",
    "categorize REF --category CATEGORY_ID --scope household --preview",
  ],
  categories: ["List categories and IDs", "categories"],
  rules: ["List current classification rules, including disabled rules", "rules"],
  category: ["Create an expense or income category", 'category --input \'{"name":"Groceries"}\''],
  rule: [
    "Preview a classification rule",
    'rule --input \'{"payee":"market","category":"expense","from_day":"2026-12-01"}\'',
  ],
  overlap: [
    "Resolve ambiguous file evidence",
    `overlap EVIDENCE_ID --input '{"decision":"duplicate","target":"TRANSACTION_ID"}'`,
  ],
  "loan-payment": [
    "Record a lender-confirmed payment allocation",
    `loan-payment REF --input '{"loan_id":"ID","principal_minor":"110000","interest_minor":"35000","fee_minor":"5000"}'`,
  ],
  receipt: [
    "Attach priced receipt lines to a transaction",
    'receipt REF --input \'{"lines":[{"description":"Supplies","amount_minor":"500","scope":"business"}]}\'',
  ],
  transfer: ["Match two observed sides of an internal transfer", "transfer FROM_REF TO_REF"],
  plan: [
    "Record a savings goal, expected expense or loan",
    'plan --input \'{"kind":"goal","name":"Roof","target":"12000.00"}\'',
  ],
  holding: [
    "Record a dated position, cash or account value",
    'holding --input \'{"kind":"position","account":"IRA","accountType":"Roth IRA","symbol":"ABC","shares":"2.5"}\'',
  ],
  loan: ["Estimate scheduled loan principal", "loan estimate LOAN_ID --payments-made 24"],
  apply: ["Commit a reviewed proposal atomically", "apply PREVIEW_TOKEN"],
};
function explain(db, ref, flags) {
  if (ref?.startsWith("report_")) {
    const query = JSON.parse(Buffer.from(ref.slice(7), "base64url").toString("utf8"));
    const book = db.prepare("SELECT book_id FROM book").get().book_id;
    if (query.book !== book || query.revision !== revision(db))
      throw new Error("revision_unavailable: rerun the report on the current book.");
    if (query.metric !== "net_posted_spending" || !["household", "business"].includes(query.scope))
      throw new Error("Unknown report reference.");
    return {
      ...query,
      periods: query.periods.map((period) => {
        const entries = periodEntries(db, validDay(period.start), validDay(period.end)).filter(
          (r) => r.label === query.scope || r.label === "review",
        );
        const result = page(entries, flags);
        return { ...period, entries: result.rows, page: result.page };
      }),
    };
  }
  const detail = db
    .prepare(
      "SELECT transaction_id FROM posting_details JOIN journal_entries ON id=entry_id WHERE ref=? ORDER BY version DESC LIMIT 1",
    )
    .get(ref);
  let tx = detail?.transaction_id ?? ref;
  const prior = db.prepare("SELECT * FROM journal_entries WHERE transaction_id=? ORDER BY version").all(tx);
  if (!prior.length) throw new Error("Unknown transaction reference.");
  const history = page(prior, flags);
  return {
    transaction_id: tx,
    book_revision: revision(db),
    page: history.page,
    revisions: history.rows.map((entry) => ({
      ...entry,
      reason: db.prepare("SELECT * FROM evidence WHERE id=?").get(entry.reason_id),
      postings: db
        .prepare("SELECT * FROM postings WHERE entry_id=? ORDER BY line_no")
        .all(entry.id)
        .map((p) => ({
          ...p,
          amount_minor: String(p.amount_minor),
          evidence: db
            .prepare(
              "SELECT e.* FROM evidence e JOIN posting_evidence pe ON pe.evidence_id=e.id WHERE pe.entry_id=? AND pe.line_no=?",
            )
            .all(entry.id, p.line_no),
          decisions: db
            .prepare("SELECT * FROM classification_decisions WHERE entry_id=? AND line_no=?")
            .all(entry.id, p.line_no),
        })),
    })),
  };
}

const counts = {
  categories: [0, 0],
  rules: [0, 0],
  describe: [0, 1],
  backup: [1, 1],
  loan: [2, 2],
  apply: [1, 1],
  review: [0, 0],
  verify: [0, 0],
  reconcile: [0, 1],
  explain: [1, 1],
  "net-worth": [0, 0],
  categorize: [1, 1],
  receipt: [1, 1],
  statement: [1, 1],
  transfer: [2, 2],
  overlap: [1, 1],
  "loan-payment": [1, 1],
  holding: [0, 0],
  plan: [0, 0],
  category: [0, 0],
  rule: [0, 0],
};
function validateArgs(cmd, args) {
  const bounds = Object.hasOwn(counts, cmd) ? counts[cmd] : null;
  if (
    bounds &&
    (args.length < bounds[0] ||
      args.length > bounds[1] ||
      args.some((a) => typeof a !== "string" || !a.length))
  )
    throw new Error("Expected arguments as in: moneyfile " + registry[cmd][1]);
}

function decodeProposal(token) {
  let op;
  try {
    op = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {}
  if (
    !op ||
    !edits.has(op.cmd) ||
    !Array.isArray(op.args) ||
    !op.input ||
    typeof op.input !== "object" ||
    Array.isArray(op.input) ||
    !Number.isSafeInteger(op.base) ||
    op.base < 0 ||
    (op.book == null ? typeof op.destination !== "string" : typeof op.book !== "string")
  )
    throw new Error("invalid_proposal: preview the change again.");
  validateArgs(op.cmd, op.args);
  return op;
}

function edit(cmd, args, input, token, path) {
  const proposal = token ? decodeProposal(token) : null;
  const exists = existsSync(path);
  if (proposal && !exists && (proposal.book != null || proposal.destination !== resolve(path)))
    throw new Error("stale_preview: preview against this book.");
  const db = token ? openLedger(path) : exists ? readLedger(path) : openLedger(":memory:");
  // Previews simulate the writer against a private snapshot below.
  let snapshot,
    working = db;
  try {
    if (!token && exists) {
      snapshot = previewSnapshot(db);
      working = snapshot.db;
    }
    working.exec("BEGIN IMMEDIATE");
    const book = working.prepare("SELECT book_id FROM book").get().book_id,
      base = revision(working);
    if (!token) {
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: working.prepare("SELECT reporting_zone FROM book").get().reporting_zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      if (cmd === "rule") input.from_day ??= today;
      if (["plan", "holding"].includes(cmd)) input.asOf ??= today;
    }
    const operation = proposal ?? {
      cmd,
      args,
      input,
      base,
      book: exists ? book : null,
      destination: exists ? null : resolve(path),
    };
    if (!edits.has(operation.cmd)) throw new Error("Invalid proposal.");
    const key = digest(operation);
    if (token) {
      const prior = working.prepare("SELECT receipt FROM changes WHERE request_key=?").get(key);
      if (prior) return JSON.parse(prior.receipt);
      if (
        (operation.book != null && operation.book !== book) ||
        (operation.book == null && operation.destination !== resolve(path)) ||
        operation.base !== base
      )
        throw new Error("stale_preview: preview this change against the current book.");
    }
    const m = change(working, operation.cmd, "user", key, key);
    const result = perform(working, m, operation.cmd, operation.args, operation.input);
    if (!token)
      return {
        status: "preview",
        base_revision: base,
        command: operation.cmd,
        input: operation.input,
        ...result,
        token: Buffer.from(JSON.stringify(operation)).toString("base64url"),
      };
    const receipt = { status: "applied", book_revision: m.id, ...result };
    working.prepare("UPDATE changes SET receipt=? WHERE id=?").run(JSON.stringify(receipt), m.id);
    working.exec("COMMIT");
    return receipt;
  } finally {
    if (working.isTransaction) working.exec("ROLLBACK");
    snapshot?.close();
    db.close();
  }
}

function previewSnapshot(db) {
  const dir = mkdtempSync(join(tmpdir(), "moneyfile-preview-")),
    path = join(dir, "book.sqlite");
  try {
    db.prepare("VACUUM INTO ?").run(path);
    const copy = openLedger(path);
    return {
      db: copy,
      close() {
        copy.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function bookCommand(cmd, args, flags, path = ledgerFile) {
  validateArgs(cmd, args);
  if (cmd === "describe") {
    if (!args.length) return { contract_version: 1, commands: Object.keys(registry) };
    const name = args[0],
      item = required(Object.hasOwn(registry, name) ? registry[name] : null, "Unknown command.");
    return {
      contract_version: 1,
      command: name,
      purpose: item[0],
      example: "moneyfile " + item[1] + (["login", "simplefin"].includes(name) ? "" : " --json"),
      fields: fields[name] ?? [],
      effect: edits.has(name)
        ? "preview then apply"
        : ({
            apply: "write",
            backup: "write new snapshot",
            import: "preview or local write",
            simplefin: "network and local state",
            sync: "network and local state",
            quotes: "network and local state",
            login: "network and local state",
          }[name] ?? "read"),
      currency: "USD",
      ...(edits.has(name)
        ? {
            input: ({
              categorize: "Pass a line reference and --category, --scope, or both.",
              transfer: "Pass the two observed transaction references.",
            })[name] ?? "Use --input with a JSON object.",
            output: { status: "preview", base_revision: "integer", token: "string for moneyfile apply" },
          }
        : {}),
      ...(name === "statement"
        ? {
            units:
              "Signed USD cents as strings. Optional members contain the primary source transaction id and signed amount_minor.",
          }
        : {}),
      ...(name === "receipt" || name === "loan-payment"
        ? { units: "Signed USD cents as strings in fields ending in _minor." }
        : {}),
      ...(["holding", "plan"].includes(name)
        ? { units: "Dollar values and fractional quantities are decimal strings. Dates use YYYY-MM-DD." }
        : {}),
      ...(["spending", "compare"].includes(name)
        ? {
            defaults: { scope: "household" },
            output: {
              currency: "USD",
              book_revision: "integer",
              ...(name === "spending"
                ? { classified_minor: "net spending in cents" }
                : { change_minor: "signed cents or null when incomplete" }),
              explain_ref: "use with explain",
            },
          }
        : {}),
      ...(name === "review"
        ? {
            output: { items: "posted lines to classify or match", held: "file evidence awaiting a decision" },
          }
        : {}),
    };
  }
  if (cmd === "backup") return backupBook(path, args[0]);
  if (edits.has(cmd)) {
    const input = flags.input ? JSON.parse(flags.input) : {};
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Supply a JSON object.");
    for (const k of ["scope", "category"]) if (flags[k] != null) input[k] = flags[k];
    return edit(cmd, args, input, null, path);
  }
  if (cmd === "apply" && args.length === 1) return edit(null, null, null, args[0], path);
  if (cmd === "loan" && args[0] === "estimate") {
    const matches = planningItems(path).filter(
      (r) =>
        r.kind === "loan" && (r.accountId === args[1] || r.name.toLowerCase() === args[1]?.toLowerCase()),
    );
    if (matches.length !== 1) throw new Error("Select a unique loan ID.");
    const loan = matches[0],
      f = loan.fields;
    const missing = ["originalPrincipal", "rate", "payment"].filter((field) => f[field] == null);
    if (flags["payments-made"] == null) missing.push("paymentsMade");
    if (f.frequency !== "monthly" || f.paymentScope !== "principal and interest")
      missing.push("monthly principal-and-interest payment");
    if (missing.length) return { status: "missing_inputs", missing, account_id: loan.accountId };
    const dollars = (cents) => BigInt(cents) / 100n + "." + String(cents % 100).padStart(2, "0");
    const inputs = {
      originalPrincipal: dollars(f.originalPrincipal),
      annualRate: f.rate,
      monthlyPrincipalAndInterest: dollars(f.payment),
      paymentsMade: Number(flags["payments-made"]),
    };
    const result = monthlyLoanEstimate(inputs);
    return {
      calculator: "fixed_monthly_v1",
      inputs,
      dates: loan.dates,
      assumptions: ["constant rate", "scheduled payments only", "half-up monthly interest"],
      estimated_minor: String(result.balanceCents),
      reported_principal_minor: f.balance == null ? null : String(f.balance),
      currency: "USD",
    };
  }
  if (!["categories", "rules", "explain", "review", "verify", "reconcile", "net-worth"].includes(cmd)) return;
  const db = readLedger(path);
  try {
    db.exec("BEGIN");
    if (cmd === "reconcile") {
      if (args[0]) calendarMonth(args[0]);
      return reconcile(db, flags.account, args[0]);
    }
    if (cmd === "net-worth") {
      const zone = db.prepare("SELECT reporting_zone FROM book").get().reporting_zone;
      const day = new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      return netWorth(db, flags["as-of"] ?? day);
    }
    if (cmd === "verify") return verify(db);
    if (cmd === "explain") return explain(db, args[0], flags);
    if (cmd === "categories" || cmd === "rules") {
      const sql =
        cmd === "categories"
          ? "SELECT * FROM categories ORDER BY kind,name,id"
          : "SELECT r.* FROM rule_versions r WHERE version=(SELECT max(version) FROM rule_versions WHERE rule_id=r.rule_id) ORDER BY priority DESC,rule_id";
      const result = page(db.prepare(sql).all(), flags);
      return { book_revision: revision(db), [cmd]: result.rows, page: result.page };
    }
    const held = page(db.prepare("SELECT * FROM open_import_holds ORDER BY day,evidence_id").all(), flags);
    const items = page(
      db
        .prepare(
          `SELECT p.transaction_id,d.ref,p.effective_day,p.payee,p.system_role AS reason,p.amount_minor
      FROM current_postings p JOIN posting_details d USING(entry_id,line_no) WHERE p.system_role IN ('unresolved','transfer_in_transit')
      ORDER BY p.effective_day DESC,p.transaction_id,p.line_no`,
        )
        .all(),
      flags,
    );
    const candidates =
      db.prepare(`SELECT DISTINCT p.transaction_id FROM current_postings p JOIN activity_observations o
      ON o.evidence_id=? AND o.account_delta_minor=p.amount_minor AND o.posted_day=p.effective_day WHERE p.account_id=? ORDER BY p.transaction_id`);
    return {
      book_revision: revision(db),
      held_page: held.page,
      items_page: items.page,
      held: held.rows.map((h) => ({
        ...h,
        candidates: candidates.all(h.evidence_id, h.account_id).map((row) => row.transaction_id),
        actions: ["overlap"],
      })),
      items: items.rows.map((r) => ({
        ...r,
        amount_minor: String(r.amount_minor),
        actions:
          r.reason === "transfer_in_transit"
            ? ["transfer", "categorize"]
            : ["categorize", "receipt", "loan-payment", "transfer"],
      })),
    };
  } finally {
    db.close();
  }
}
