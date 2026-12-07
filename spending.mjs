import { reportIdentity, safeAdd } from "./book/reports.mjs";
import { coverageInputs, coverageGaps, heldInPeriod } from "./book/coverage.mjs";
import { readLedger } from "./book/store.mjs";
import { existsSync } from "node:fs";
import { lastFileImport, ledgerFile, pacificDay } from "./ledger.mjs";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const money = (cents) => usd.format(cents / 100);

function load(db, period) {
  const state = db.prepare("SELECT last_sync FROM sync_state").get();
  const asOf = state.last_sync ?? lastFileImport(db);
  if (!asOf) throw new Error("Import a transaction file or sync an account first.");
  if (period) return { ...period, asOf, entries: periodEntries(db, period.start, period.end) };
  const end = state.last_sync
    ? pacificDay(new Date(asOf))
    : db
        .prepare(
          "SELECT max(posted_day) AS day FROM current_activity WHERE status='posted' AND coalesce(import_decision,'include')='include'",
        )
        .get().day;
  const startDate = new Date(end + "T12:00:00Z");
  startDate.setUTCDate(startDate.getUTCDate() - 29);
  const start = startDate.toISOString().slice(0, 10);
  return { start, end, asOf, entries: periodEntries(db, start, end) };
}

// Shared by the rolling overview and calendar comparisons. Monetary values here
// use one convention: an expense is positive and a refund is negative.
export function periodEntries(db, start, end) {
  return db
    .prepare(
      `SELECT d.ref,p.transaction_id AS 'transaction',p.effective_day AS date,a.name AS account,p.payee,
      o.source_type AS type,p.amount_minor AS cents,coalesce(p.scope_id,CASE p.system_role WHEN 'unresolved' THEN 'review' ELSE 'transfer' END) AS label,
      d.receipt_line AS line,d.description,-o.account_delta_minor AS transaction_minor,d.split_mismatch AS mismatch,json_extract(x.payload,'$.details') AS amex,
      EXISTS(SELECT 1 FROM classification_decisions c WHERE c.entry_id=p.entry_id AND c.line_no=p.line_no AND c.origin='user') AS corrected
      FROM current_postings p JOIN posting_details d USING(entry_id,line_no)
      JOIN posting_evidence pe USING(entry_id,line_no) JOIN activity_observations o ON o.evidence_id=pe.evidence_id
      JOIN evidence e ON e.id=o.evidence_id JOIN sources s ON s.id=e.source_id JOIN accounts a ON a.id=s.account_id
      LEFT JOIN latest_evidence x ON x.kind='amex_details' AND x.record_key=p.transaction_id
      LEFT JOIN categories cat ON cat.id=p.category_id
      WHERE p.effective_day BETWEEN ? AND ? AND (cat.kind IS NULL OR cat.kind='expense')
      AND (a.kind='credit_card' OR p.amount_minor>0 OR p.system_role IS NOT 'unresolved' OR d.receipt_line IS NOT NULL OR corrected)
      ORDER BY o.occurred_at DESC,a.id,e.record_key,p.line_no`,
    )
    .all(start, end)
    .map(({ line, description, transaction_minor, mismatch, corrected, amex, ...row }) => ({
      ...row,
      ...(line == null ? {} : { line, description, transaction_total_minor: String(transaction_minor) }),
      ...(amex ? { amex: JSON.parse(amex) } : {}),
      ...(mismatch ? { splitMismatch: true } : {}),
      corrected: Boolean(corrected),
    }));
}

export function readSpending(path = ledgerFile, period, scope = "household") {
  if (!existsSync(path)) throw new Error("Import a transaction file or sync an account first.");
  const db = readLedger(path);
  try {
    db.exec("BEGIN");
    const report = load(db, period);
    const { accounts, windows } = coverageInputs(db, report.start, report.end);
    const gaps = coverageGaps(accounts, windows, report);
    report.held = heldInPeriod(db, report);
    report.coverage = { status: gaps.length ? "partial" : "complete", gaps };
    Object.assign(
      report,
      reportIdentity(db, "net_posted_spending", [{ start: report.start, end: report.end }], scope),
    );
    return report;
  } finally {
    db.close();
  }
}

export function spendingTotals(report) {
  const totals = { household: 0, business: 0, review: 0 };
  const merchants = new Map();
  const unresolved = [];
  for (const entry of report.entries) {
    if (entry.label === "transfer") continue;
    totals[entry.label] = safeAdd(totals[entry.label], entry.cents);
    if (entry.label === "review") unresolved.push(entry);
    if (entry.label === "household") {
      const group = merchants.get(entry.payee) ?? { transactions: new Set(), cents: 0 };
      group.transactions.add(entry.transaction ?? entry.ref ?? entry);
      group.cents = safeAdd(group.cents, entry.cents);
      merchants.set(entry.payee, group);
    }
  }
  const top = [...merchants].sort((a, b) => b[1].cents - a[1].cents || a[0].localeCompare(b[0])).slice(0, 5);
  return {
    totalsCents: totals,
    topPayees: top.map(([name, g]) => ({ name, cents: g.cents, count: g.transactions.size })),
    needsReview: unresolved.sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents)).slice(0, 3),
  };
}

export function breakdown(report, summary = spendingTotals(report)) {
  const { totalsCents: totals, topPayees, needsReview } = summary;
  return [
    `Spending activity · ${report.start} through ${report.end}`,
    `Posted household spending (net of card refunds)  ${money(totals.household)}`,
    `Business  ${money(totals.business)}   ·   Needs review  ${money(totals.review)}`,
    "Largest household payees (grouped by full payee name)",
    ...topPayees.map((row) => `${row.name}  ${money(row.cents)} · ${row.count} posted`),
    ...needsReview.map((row) => `Needs review · ${row.date} · ${row.payee} · ${money(row.cents)}`),
    "Card payments, transfers and pending charges are outside the household total.",
  ].join("\n");
}
