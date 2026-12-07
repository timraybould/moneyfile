import { localEvidence, stableId, transactionId, upsertAccount } from "./store.mjs";
import { rebuildActivity, recordReceipt, rememberLabel, linkTransfer } from "./journal.mjs";
import { recordLoan, recordManual, recordPlan } from "./observations.mjs";
import { enterStatement } from "./statements.mjs";
import { reconcile } from "./checks.mjs";
import { planningUpdate, plansAt } from "../planning.mjs";
import { observation, validDay } from "../manual.mjs";

export const edits = new Set([
  "statement",
  "categorize",
  "category",
  "rule",
  "receipt",
  "transfer",
  "overlap",
  "loan-payment",
  "plan",
  "holding",
]);
export const fields = {
  statement: ["reference", "start", "end", "opening_minor", "closing_minor", "members"],
  category: ["name", "kind"],
  categorize: ["category", "scope"],
  rule: [
    "reapply",
    "id",
    "payee",
    "account",
    "source",
    "tag",
    "category",
    "scope",
    "from_day",
    "priority",
    "enabled",
  ],
  overlap: ["decision", "target"],
  "loan-payment": ["loan_id", "principal_minor", "interest_minor", "fee_minor", "scope"],
  receipt: ["lines"],
  transfer: [],
  plan: [
    "kind",
    "name",
    "asOf",
    "target",
    "saved",
    "due",
    "balance",
    "originalPrincipal",
    "rate",
    "monthlyPrincipalAndInterest",
    "payment",
    "frequency",
    "paymentScope",
    "scheduledPaymentsOnly",
    "startDate",
    "subtype",
    "renameTo",
  ],
  holding: [
    "kind",
    "account",
    "accountType",
    "asOf",
    "asset",
    "symbol",
    "shares",
    "units",
    "balance",
    "apy",
    "accountValue",
    "totalCostBasis",
    "navPerShare",
    "reportedPricePerShare",
    "reinvestDividends",
  ],
};

export function required(value, message) {
  if (value == null || value === "") throw new Error(message);
  return value;
}
function findLine(db, ref) {
  const row = db
    .prepare(
      `SELECT p.transaction_id,d.* FROM posting_details d JOIN current_postings p USING(entry_id,line_no) WHERE d.ref=?`,
    )
    .get(ref);
  const tx = row?.transaction_id ?? ref;
  const links = db.prepare("SELECT * FROM activity_links WHERE transaction_id=?").all(tx);
  if (links.length !== 1) throw new Error("Select a single, unmatched posted transaction or receipt line.");
  const [link] = links;
  const entry = db.prepare("SELECT * FROM current_entries WHERE transaction_id=?").get(tx);
  if (!entry) throw new Error("That transaction is no longer posted.");
  return { ...link, line: row?.receipt_line ?? null, entry, mismatch: row?.split_mismatch };
}
function scope(value) {
  if (value != null && !["household", "business", "transfer", "review"].includes(value))
    throw new Error("Unknown spending scope.");
  return value;
}
function category(db, id) {
  if (id && !db.prepare("SELECT id FROM categories WHERE id=?").get(id))
    throw new Error("Unknown category ID.");
  return id ?? null;
}

export function perform(db, m, cmd, args, input) {
  if (Object.keys(input).some((k) => !fields[cmd].includes(k)))
    throw new Error("Unexpected field for " + cmd);
  if (cmd === "statement") {
    const result = enterStatement(db, m, args[0], input);
    return {
      ...result,
      reconciliation: reconcile(db, args[0]).accounts.find((s) => s.statement_ref === result.statement_ref),
    };
  }
  if (cmd === "overlap") {
    const held = required(
      db.prepare("SELECT * FROM open_import_holds WHERE evidence_id=?").get(args[0]),
      "Select open held evidence from review.",
    );
    const ev = localEvidence(db, m, "overlap_resolution", held.evidence_id, input);
    const duplicate = input.decision === "duplicate";
    if (!duplicate && input.decision !== "include") throw new Error("Choose include or duplicate.");
    const target = duplicate ? findLine(db, input.target) : null;
    if (target) {
      const leg = db
        .prepare(
          "SELECT amount_minor,effective_day FROM current_postings WHERE account_id=? AND transaction_id=?",
        )
        .get(held.account_id, target.transaction_id);
      const observed = db
        .prepare("SELECT account_delta_minor FROM activity_observations WHERE evidence_id=?")
        .get(held.evidence_id);
      if (!leg || observed.account_delta_minor !== leg.amount_minor || leg.effective_day !== held.day)
        throw new Error("Account, amount or posted date differs.");
    }
    db.prepare(
      "INSERT INTO hold_resolutions VALUES (?,?,?,?) ON CONFLICT(evidence_id) DO UPDATE SET reason_id=excluded.reason_id,decision=excluded.decision,transaction_id=excluded.transaction_id",
    ).run(held.evidence_id, ev.id, input.decision, target?.transaction_id ?? null);
    const member = target ?? { account_id: held.account_id, provider_id: held.record_key };
    rebuildActivity(db, m, member.account_id, member.provider_id, ev.id);
    return {
      evidence_id: held.evidence_id,
      decision: input.decision,
      transaction_id: transactionId(member.account_id, member.provider_id),
    };
  }
  if (cmd === "loan-payment") {
    const r = findLine(db, args[0]);
    const account = required(
      db.prepare("SELECT id FROM accounts WHERE id=? AND kind='loan'").get(input.loan_id),
      "Select an existing loan account ID.",
    );
    const amounts = ["principal_minor", "interest_minor", "fee_minor"].map((k) => {
      const raw = input[k] ?? "0";
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
        throw new Error("Use nonnegative integer minor units.");
      return Number(raw);
    });
    const debit = db
      .prepare("SELECT amount_minor FROM current_postings WHERE entry_id=? AND account_id=?")
      .get(r.entry.id, r.account_id);
    if (
      r.account_id === account.id ||
      amounts.reduce((n, v) => n + BigInt(v), 0n) !== -BigInt(debit.amount_minor)
    )
      throw new Error("Loan allocation must equal the payment from a separate account.");
    const label = input.scope ?? "household";
    if (!["household", "business"].includes(label)) throw new Error("Choose household or business scope.");
    const ev = localEvidence(db, m, "loan_allocation", r.transaction_id, {
      loan_id: account.id,
      principal: amounts[0],
      interest: amounts[1],
      fee: amounts[2],
      scope: label,
    });
    if (ev.added) rebuildActivity(db, m, r.account_id, r.provider_id, ev.id);
    return {
      transaction_id: r.transaction_id,
      loan_id: account.id,
      principal_minor: String(amounts[0]),
      expense_minor: String(amounts[1] + amounts[2]),
    };
  }
  if (cmd === "category") {
    const name = required(input.name?.trim(), "Supply a category name.");
    const kind = input.kind ?? "expense",
      id = stableId("category", kind, name.toLowerCase());
    if (!["expense", "income"].includes(kind)) throw new Error("Choose expense or income.");
    db.prepare("INSERT INTO categories VALUES (?,?,?,NULL) ON CONFLICT(id) DO NOTHING").run(id, name, kind);
    return { category_id: id, name, kind };
  }
  if (cmd === "categorize" || cmd === "receipt") {
    const r = findLine(db, args[0]);
    const details =
      db.prepare(`SELECT d.ref, p.scope_id AS scope,p.category_id AS category,p.system_role AS reason,
      d.description,cast(p.amount_minor AS TEXT) AS amount_minor FROM current_postings p JOIN posting_details d USING(entry_id,line_no)
      WHERE p.transaction_id=? ORDER BY p.line_no`);
    const before = details.all(r.transaction_id);
    if (cmd === "categorize") {
      if (!input.scope && !input.category) throw new Error("Supply a category or scope.");
      if (r.mismatch) throw new Error("Correct the receipt amounts before categorizing its lines.");
      const state = db
        .prepare(
          `SELECT p.scope_id,p.category_id FROM current_postings p JOIN posting_details d USING(entry_id,line_no)
        WHERE d.ref=?`,
        )
        .get(args[0]);
      if (!state) throw new Error("Select one spending line from the report.");
      const label = scope(input.scope);
      const ev = rememberLabel(
        db,
        m,
        r.account_id,
        r.provider_id,
        label,
        r.line,
        category(db, input.category),
      );
      if (ev.added) rebuildActivity(db, m, r.account_id, r.provider_id, ev.id);
    } else {
      if (!Array.isArray(input.lines) || !input.lines.length) throw new Error("Supply receipt lines.");
      const lines = input.lines.map((l, i) => {
        if (!/^-?\d+$/.test(l.amount_minor) || !Number.isSafeInteger(Number(l.amount_minor)))
          throw new Error("Use signed integer minor units on each receipt line.");
        return {
          line_no: i + 1,
          description: required(l.description, "A line needs a description."),
          amount_cents: Number(l.amount_minor),
          label: scope(l.scope) ?? "review",
          category_id: category(db, l.category),
        };
      });
      recordReceipt(db, m, r.account_id, r.provider_id, lines);
    }
    return { transaction_id: r.transaction_id, before, after: details.all(r.transaction_id) };
  }
  if (cmd === "rule") {
    for (const key of ["enabled", "reapply"])
      if (input[key] != null && typeof input[key] !== "boolean")
        throw new Error(key + " must be true or false.");
    const id = input.id ?? stableId("rule", input);
    const version = db
      .prepare("SELECT coalesce(max(version),0)+1 AS n FROM rule_versions WHERE rule_id=?")
      .get(id).n;
    const rule = stableId("rule_version", id, version),
      day = validDay(input.from_day ?? new Date().toISOString().slice(0, 10));
    const ev = localEvidence(db, m, "rule", id, { ...input, version });
    const label = scope(input.scope);
    if (label && !["household", "business"].includes(label))
      throw new Error("Rules assign household or business scope.");
    const payee = input.payee?.trim().normalize("NFC").toLowerCase() ?? null;
    db.prepare("INSERT INTO rule_versions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      rule,
      id,
      version,
      ev.id,
      Number(input.enabled ?? true),
      day,
      input.priority ?? 0,
      input.account ?? null,
      input.source ?? null,
      payee,
      input.tag ?? null,
      category(db, input.category),
      label ?? null,
    );
    const matches = db
      .prepare(
        `SELECT DISTINCT p.transaction_id,e.payload FROM current_postings p JOIN posting_evidence pe USING(entry_id,line_no)
      JOIN evidence e ON e.id=pe.evidence_id WHERE p.account_id IS NOT NULL AND e.kind='activity' AND p.effective_day>=?
      AND (? IS NULL OR p.account_id=?) AND (? IS NULL OR lower(trim(p.payee))=?) AND (? IS NULL OR e.source_id=?)`,
      )
      .all(
        day,
        input.account ?? null,
        input.account ?? null,
        payee,
        payee,
        input.source ?? null,
        input.source ?? null,
      )
      .filter(
        (row) =>
          !input.tag ||
          (
            JSON.parse(
              db
                .prepare("SELECT payload FROM latest_evidence WHERE kind='amex_details' AND record_key=?")
                .get(row.transaction_id)?.payload ?? "{}",
            ).details?.annotations ?? []
          )
            .flat()
            .includes(input.tag),
      );
    const changed = [];
    if (input.reapply === true)
      for (const match of matches) {
        const links = db
          .prepare("SELECT * FROM activity_links WHERE transaction_id=?")
          .all(match.transaction_id);
        if (links.length !== 1) continue;
        const before = db.prepare(
          "SELECT category_id,scope_id,system_role,amount_minor FROM current_postings WHERE transaction_id=? ORDER BY line_no",
        );
        const prior = before.all(match.transaction_id);
        rebuildActivity(db, m, links[0].account_id, links[0].provider_id, ev.id, m.id);
        const after = before.all(match.transaction_id);
        if (JSON.stringify(after) !== JSON.stringify(prior))
          changed.push({ transaction_id: match.transaction_id, before: prior, after });
      }
    return {
      rule_id: id,
      version,
      effective_from: day,
      matching_existing: matches.length,
      examples: matches.slice(0, 5).map((r) => r.transaction_id),
      application: input.reapply ? "existing and new bookings" : "new bookings",
      changed,
    };
  }
  if (cmd === "transfer") {
    const sides = args.map((ref) => findLine(db, ref));
    return linkTransfer(db, m, sides);
  }
  if (cmd === "holding") {
    const row = observation({ ...input, asOf: input.asOf ?? new Date().toISOString().slice(0, 10) });
    validDay(row.day);
    recordManual(db, m, row);
    return { account: row.account, as_of: row.day };
  }
  const update = planningUpdate(input);
  if (update.kind === "loan") {
    let account = db
      .prepare("SELECT id,name FROM accounts WHERE name=? COLLATE NOCASE AND kind='loan'")
      .get(update.name);
    if (update.renameTo && !account) throw new Error("No existing loan has that nickname.");
    if (!account) {
      account = { id: stableId("loan", update.name.toLowerCase(), m.id), name: update.name };
      upsertAccount(db, { ...account, kind: "loan" });
    }
    if (update.renameTo) {
      if (
        db
          .prepare("SELECT 1 FROM accounts WHERE id<>? AND name=? COLLATE NOCASE AND kind='loan'")
          .get(account.id, update.renameTo)
      )
        throw new Error("Another loan already has that nickname.");
      db.prepare("UPDATE accounts SET name=? WHERE id=?").run(update.renameTo, account.id);
    }
    const current = plansAt(db, update.day).find((item) => item.accountId === account.id);
    if (
      !current ||
      Object.entries(update.fields).some(
        ([key, value]) => current.fields[key] !== value || current.dates[key] !== update.day,
      )
    )
      recordLoan(db, m, account.id, update.day, update.fields);
    return { account_id: account.id };
  }
  recordPlan(db, m, update.kind, update.name, update.day, update.fields);
  return { plan_id: stableId("plan", update.kind, update.name.toLowerCase()) };
}
