import { readLedger } from "./book/store.mjs";
import { existsSync } from "node:fs";
import { cents, ledgerFile, pacificDay } from "./ledger.mjs";
import { validDay } from "./manual.mjs";
import { money } from "./spending.mjs";

const loanFields = [
  "subtype",
  "scheduledPaymentsOnly",
  "originalPrincipal",
  "balance",
  "rate",
  "payment",
  "frequency",
  "paymentScope",
  "startDate",
];
const goalFields = ["target", "saved", "due"];

export function planningUpdate(input, today = pacificDay(new Date())) {
  const name = input.name?.trim();
  if (!name) throw new Error("Give the loan or goal a name.");
  const kind = input.kind === "mortgage" ? "loan" : input.kind;
  if (!["loan", "goal", "expected_expense"].includes(kind))
    throw new Error("Choose loan, goal or expected_expense.");
  const day = validDay(input.asOf ?? today);
  if (day > today) throw new Error("The observation date must be today or earlier.");
  if (kind === "loan" && input.monthlyPrincipalAndInterest !== undefined) {
    const { monthlyPrincipalAndInterest, ...other } = input;
    if (other.payment !== undefined || other.frequency !== undefined || other.paymentScope !== undefined)
      throw new Error("Use monthlyPrincipalAndInterest alone for a monthly principal-and-interest payment.");
    input = {
      ...other,
      payment: monthlyPrincipalAndInterest,
      frequency: "monthly",
      paymentScope: "principal and interest",
    };
  }
  const allowed = kind === "loan" ? loanFields : goalFields;
  const fields = input.kind === "mortgage" ? { subtype: "mortgage" } : {};
  const renameTo = input.renameTo?.trim();
  if (input.renameTo !== undefined && (!renameTo || kind !== "loan"))
    throw new Error("Use a new loan nickname.");
  for (const [key, raw] of Object.entries(input)) {
    if (["kind", "name", "asOf", "renameTo"].includes(key) || raw === undefined) continue;
    if (!allowed.includes(key)) throw new Error("Unexpected field for " + input.kind + ": " + key);
    if (key === "subtype") {
      if (
        !["mortgage", "auto", "unspecified"].includes(raw) ||
        (input.kind === "mortgage" && raw !== "mortgage")
      )
        throw new Error("Choose a mortgage, auto, or unspecified loan subtype.");
      fields.subtype = raw;
    } else if (key === "scheduledPaymentsOnly") {
      if (typeof raw !== "boolean") throw new Error("Use true or false for the reported payment history.");
      fields.scheduledPaymentsOnly = raw;
    } else if (["balance", "originalPrincipal", "payment", "target", "saved"].includes(key)) {
      if (typeof raw !== "string" || !/^\d+(\.\d{1,2})?$/.test(raw))
        throw new Error("Use a nonnegative USD amount for " + key + ".");
      fields[key] = cents(raw);
    } else if (key === "rate") {
      if (typeof raw !== "string" || !/^\d{1,3}(\.\d{1,8})?$/.test(raw) || Number(raw) > 100)
        throw new Error("Enter the annual loan rate as a percentage.");
      fields.rate = raw;
    } else if (key === "startDate" || key === "due") {
      // Keep the precision the user gave (college in 2035 need not have an exact day).
      if (typeof raw !== "string" || !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(raw))
        throw new Error("Enter a year, year-month, or full date.");
      validDay((raw + "-01-01").slice(0, 10));
      fields[key] = raw;
    } else {
      if (typeof raw !== "string" || !raw.trim()) throw new Error("Enter a value for " + key + ".");
      fields[key] = raw.trim();
    }
  }
  return { kind, name, day, fields, renameTo };
}

// Replay dated, partial observations so an update to the payment cannot redate
// an old principal balance. Later entries on the same day take precedence.
export function plansAt(db, day) {
  const plans = db
    .prepare(
      `SELECT v.plan_id AS identity,p.kind,v.name,v.effective_day AS day,e.change_id AS revision,
      CASE WHEN json_type(e.payload,'$.fields.target') IS NOT NULL THEN v.target_minor END AS target,
      CASE WHEN json_type(e.payload,'$.fields.due') IS NOT NULL THEN v.due_date END AS due,g.saved_minor AS saved
    FROM plan_versions v JOIN plans p ON p.id=v.plan_id JOIN latest_evidence e ON e.id=v.evidence_id
    LEFT JOIN goal_savings g ON g.evidence_id=v.evidence_id WHERE v.effective_day<=?
    ORDER BY p.kind,v.name COLLATE NOCASE,v.effective_day,v.version`,
    )
    .all(day);
  const loans = db
    .prepare(
      `SELECT a.id AS accountId,'loan' AS kind,a.name,t.effective_day AS day,e.change_id AS revision,
      json_extract(e.payload,'$.fields.subtype') AS subtype,-b.amount_minor AS balance,t.original_minor AS originalPrincipal,
      t.annual_rate_percent AS rate,t.scheduled_payment_minor AS payment,t.frequency,t.payment_scope AS paymentScope,
      t.start_date AS startDate,t.scheduled_only AS scheduledPaymentsOnly
    FROM loan_terms t JOIN accounts a ON a.id=t.account_id JOIN latest_evidence e ON e.id=t.evidence_id
    LEFT JOIN balance_observations b ON b.evidence_id=e.id AND b.basis='principal' WHERE t.effective_day<=?
    ORDER BY t.effective_day,e.change_id,t.evidence_id`,
    )
    .all(day);
  const records = new Map();
  for (const { identity, accountId, kind, name, day, revision, ...fields } of [...plans, ...loans]) {
    const key = accountId ?? identity;
    const item = records.get(key) ?? {
      kind: kind === "savings_goal" ? "goal" : kind,
      accountId,
      name,
      fields: {},
      dates: {},
      revision: 0,
    };
    for (const [field, value] of Object.entries(fields)) {
      if (value == null) continue;
      item.fields[field] = field === "scheduledPaymentsOnly" ? Boolean(value) : value;
      item.dates[field] = day;
    }
    item.revision = Math.max(item.revision, revision);
    records.set(key, item);
  }
  return [...records.values()];
}

export function planningItems(path = ledgerFile, day = pacificDay(new Date())) {
  if (!existsSync(path)) return [];
  const db = readLedger(path);
  try {
    db.exec("BEGIN");
    return plansAt(db, day);
  } finally {
    db.close();
  }
}

export function describePlan(item) {
  const f = item.fields;
  const parts = [item.name];
  if (item.kind === "loan") {
    parts.push({ mortgage: "Mortgage", auto: "Auto loan" }[f.subtype] ?? "Loan");
    if (f.originalPrincipal !== undefined) parts.push(`${money(f.originalPrincipal)} originally borrowed`);
    if (f.balance !== undefined) parts.push(`${money(f.balance)} owed as of ${item.dates.balance}`);
    if (f.rate !== undefined) parts.push(`${f.rate}% annual rate`);
    if (f.payment !== undefined)
      parts.push(`${money(f.payment)} payment${f.frequency ? " " + f.frequency : ""}`);
    else if (f.frequency) parts.push(f.frequency + " payments");
    if (f.paymentScope) parts.push(f.paymentScope);
    if (f.scheduledPaymentsOnly !== undefined)
      parts.push(
        (f.scheduledPaymentsOnly
          ? "only scheduled payments reported"
          : "reported payments differ from schedule") +
          " as of " +
          item.dates.scheduledPaymentsOnly,
      );
    if (f.startDate) parts.push("started " + f.startDate);
  } else {
    if (f.target !== undefined) parts.push(money(f.target) + " target");
    if (f.saved !== undefined) parts.push(money(f.saved) + " set aside as of " + item.dates.saved);
    if (f.saved !== undefined && f.target !== undefined)
      parts.push(money(Math.max(0, f.target - f.saved)) + " left to save");
    if (f.due) parts.push("due " + f.due);
  }
  return parts.join(" · ");
}
