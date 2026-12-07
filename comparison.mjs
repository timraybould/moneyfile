import { reportIdentity, safeAdd } from "./book/reports.mjs";
import { ledgerFile, readLedger } from "./book/store.mjs";
import { coverageInputs, coverageGaps, heldInPeriod } from "./book/coverage.mjs";
import { existsSync } from "node:fs";
import { money, periodEntries } from "./spending.mjs";

const DAY = 86400000;
export function calendarMonth(month) {
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Use a calendar month in YYYY-MM format.");
  const start = month + "-01";
  const next = new Date(start + "T00:00:00Z");
  next.setUTCMonth(next.getUTCMonth() + 1);
  return {month, start, end:new Date(next.getTime() - DAY).toISOString().slice(0,10)};
}

function summarize(entries, scope) {
  let total = 0, reviewDebit = 0, reviewCredit = 0;
  const merchants = new Map();
  const unresolved = [];
  for (const entry of entries) {
    if (entry.label === "review") {
      unresolved.push({payee:entry.payee, cents:entry.cents, ref:entry.ref});
      if (entry.cents > 0) reviewDebit = safeAdd(reviewDebit,entry.cents);
      else reviewCredit = safeAdd(reviewCredit,entry.cents);
    }
    if (entry.label !== scope) continue;
    total = safeAdd(total,entry.cents);
    const merchant = merchants.get(entry.payee) ?? {cents:0, refs:[]};
    merchant.cents = safeAdd(merchant.cents,entry.cents);
    merchant.refs.push(entry.ref);
    merchants.set(entry.payee, merchant);
  }
  return {total, reviewDebit, reviewCredit, merchants, unresolved:unresolved.sort((a,b)=>Math.abs(b.cents)-Math.abs(a.cents)).slice(0,3)};
}

export function compareSpending({period, baseline, scope = "household", contract = false}, path = ledgerFile) {
  if (!["household","business"].includes(scope)) throw new Error("Choose household or business spending.");
  const now = calendarMonth(period), before = calendarMonth(baseline);
  if (baseline >= period) throw new Error("The baseline month must precede the comparison month.");
  if (!existsSync(path)) throw new Error("Import a transaction file or sync an account first.");
  const db = readLedger(path);
  try {
    db.exec("BEGIN");
    const {accounts,windows}=coverageInputs(db,before.start,now.end);
    const months = [before, now].map(month => {
      const summary = summarize(periodEntries(db, month.start, month.end), scope);
      return {...month,...summary,held:heldInPeriod(db,month),gaps:coverageGaps(accounts, windows, month)};
    });
    const [a, b] = months;
    const covered = !a.gaps.length && !b.gaps.length;
    const complete = covered && !a.held.length && !b.held.length;
    const delta = safeAdd(b.total,-a.total);
    const minimum = safeAdd(safeAdd(delta,b.reviewCredit),-a.reviewDebit);
    const maximum = safeAdd(safeAdd(delta,b.reviewDebit),-a.reviewCredit);
    const drivers = [];
    for (const payee of new Set([...a.merchants.keys(), ...b.merchants.keys()])) {
      const earlier = a.merchants.get(payee), later = b.merchants.get(payee);
      const change = (later?.cents ?? 0) - (earlier?.cents ?? 0);
      if (change) drivers.push({payee, change, earlier:earlier?.cents ?? 0, later:later?.cents ?? 0, baselineRefs:earlier?.refs ?? [], periodRefs:later?.refs ?? []});
    }
    drivers.sort((x,y) => Math.abs(y.change) - Math.abs(x.change) || x.payee.localeCompare(y.payee));
    const metadata=contract?{...reportIdentity(db,"net_posted_spending",[before,now],scope),
      baseline:{month:before.month,classified_minor:String(a.total)},period:{month:now.month,classified_minor:String(b.total)},
      coverage:{status:covered?"complete":"partial",gaps:[...a.gaps,...b.gaps]},change_minor:complete?String(delta):null,
      change_range_minor:complete?[String(minimum),String(maximum)]:null}: {};
    return {...metadata,scope, accounts:accounts.map(a=>a.name), months:months.map(({merchants,...m})=>m), complete,
      delta:complete ? delta : null, range:complete ? [minimum,maximum] : null, drivers:complete ? drivers : []};
  } finally { db.close(); }
}

export function comparisonText(report) {
  const lines = [`Posted ${report.scope} spending in USD, net of refunds. Accounts: ${report.accounts.join(", ")}.`];
  for (const m of report.months) {
    const unknown = [];
    if (m.reviewDebit) unknown.push(money(m.reviewDebit) + " unclassified outflows");
    if (m.reviewCredit) unknown.push(money(Math.abs(m.reviewCredit)) + " unclassified credits");
    lines.push(`${m.month}: ${money(m.total)} classified (after refunds); ${unknown.join(", ") || "no unclassified items"}.`);
    if (m.unresolved.length) lines.push("Largest unclassified: " + m.unresolved.map(r => r.payee + " " + money(r.cents)).join(", ") + ".");
    if (m.held.length) lines.push(m.held.length+" overlapping file records awaiting review.");
    for (const gap of m.gaps) lines.push(`Missing confirmed coverage: ${gap.account}, ${gap.from} through ${gap.to}.`);
  }
  if (!report.complete) return [...lines, "Incomplete coverage or unresolved overlap. The amounts are observed subtotals; a month-to-month conclusion is unavailable."].join("\n");
  const direction = report.delta > 0 ? "increase" : report.delta < 0 ? "decrease" : "change";
  const earlierTotal = report.months[0].total;
  const percent = earlierTotal > 0 ? " (" + (Math.abs(report.delta) * 100 / earlierTotal).toFixed(1) + "%)" : "";
  lines.push(`Both periods covered. Classified change: ${money(Math.abs(report.delta))} ${direction}${percent}.`);
  const [low, high] = report.range;
  if (low !== high) {
    lines.push(`Possible change after classifying outstanding items: ${money(low)} to ${money(high)}.`);
    if (low <= 0 && high >= 0) lines.push("Unresolved activity could change the conclusion.");
  }
  for (const d of report.drivers.slice(0,5)) {
    lines.push(`${d.payee}: ${money(d.earlier)} → ${money(d.later)} (${money(d.change)} change).`);
  }
  return lines.join("\n");
}
