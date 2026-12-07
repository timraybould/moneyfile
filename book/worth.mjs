import { validDay } from "../manual.mjs";
import { coverageGaps } from "./coverage.mjs";
import { revision } from "./store.mjs";

// Sum quantities at a common scale, then round once for the account.
function parts(text) {
  const [whole, fraction = ""] = text.split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction)) throw new Error("Invalid position decimal.");
  return [BigInt(whole + fraction), fraction.length];
}
function holdingsValue(db, id, day) {
  const sets = db
    .prepare(
      `SELECT s.* FROM position_sets s JOIN latest_evidence e ON e.id=s.evidence_id WHERE account_id=?
    AND substr(as_of,1,10)<=? ORDER BY as_of,e.change_id,s.id`,
    )
    .all(id, day);
  const quantities = new Map();
  const dates = new Set();
  for (const set of sets) {
    if (set.extent === "full") quantities.clear();
    for (const p of db
      .prepare(
        "SELECT p.*,i.kind,i.symbol FROM positions p JOIN instruments i ON i.id=p.instrument_id WHERE set_id=?",
      )
      .all(set.id))
      quantities.set(p.instrument_id + "/" + p.side, { ...p, date: set.as_of });
  }
  const missing = [],
    terms = [],
    refs = [];
  for (const p of quantities.values()) {
    const [q, qs] = parts(p.quantity);
    if (!q) continue;
    dates.add(p.date.slice(0, 10));
    let quote = db
      .prepare(
        `SELECT p.* FROM price_observations p JOIN latest_evidence e ON e.id=p.evidence_id WHERE p.instrument_id=?
      AND substr(as_of,1,10)<=? ORDER BY as_of DESC,e.change_id DESC LIMIT 1`,
      )
      .get(p.instrument_id, day);
    if (!quote && p.kind === "crypto")
      quote = db
        .prepare(
          `SELECT price,as_of FROM quote_history h JOIN crypto_quote_ids i ON i.coin_id=h.instrument
      WHERE h.kind='coin' AND i.symbol=? AND substr(as_of,1,10)<=? ORDER BY as_of DESC LIMIT 1`,
        )
        .get(p.symbol, day);
    if (p.reported_nav != null && (!quote || p.date > quote.as_of))
      quote = { price: p.reported_nav, as_of: p.date, evidence_id: p.set_id };
    if (!quote || p.kind === "option") {
      missing.push(p.instrument_id);
      continue;
    }
    dates.add(quote.as_of.slice(0, 10));
    const [price, ps] = parts(quote.price);
    terms.push({ n: q * price * (p.side === "short" ? -1n : 1n), scale: qs + ps });
    refs.push({
      position_set: p.set_id,
      position_date: p.date,
      price_date: quote.as_of,
      price_ref: quote.evidence_id ?? null,
    });
  }
  const scale = Math.max(2, ...terms.map((t) => t.scale));
  const value = terms.reduce((n, t) => n + t.n * 10n ** BigInt(scale - t.scale), 0n);
  const divisor = 10n ** BigInt(scale - 2),
    abs = value < 0n ? -value : value;
  return {
    minor: ((abs + divisor / 2n) / divisor) * (value < 0n ? -1n : 1n),
    missing,
    refs,
    dates: [...dates],
    hasPositions: sets.length > 0,
    full: sets.some((s) => s.extent === "full"),
  };
}

export function netWorth(db, day) {
  validDay(day);
  const rows = [];
  let total = 0n;
  for (const a of db
    .prepare(
      "SELECT * FROM accounts WHERE (opened_day IS NULL OR opened_day<=?) AND (closed_day IS NULL OR closed_day>=?) ORDER BY id",
    )
    .all(day, day)) {
    const balances = db
      .prepare(
        `SELECT b.* FROM balance_observations b JOIN latest_evidence e ON e.id=b.evidence_id
      WHERE b.account_id=? AND substr(as_of,1,10)<=? AND basis<>'available' ORDER BY as_of DESC,e.change_id DESC`,
      )
      .all(a.id, day);
    let whole = balances.find((b) => ["account_total", "principal", "posted"].includes(b.basis));
    const statement = db
      .prepare(
        `SELECT s.* FROM statements s JOIN latest_evidence e ON e.id=s.evidence_id
      WHERE account_id=? AND start_day<=? ORDER BY start_day DESC LIMIT 1`,
      )
      .get(a.id, day);
    if (statement) {
      const closed = statement.end_day <= day;
      const as_of = closed
        ? statement.end_day
        : new Date(Date.parse(statement.start_day) - 86400000).toISOString().slice(0, 10);
      if (!whole || whole.as_of <= as_of)
        whole = {
          basis: "statement",
          as_of,
          amount_minor: closed ? statement.closing_minor : statement.opening_minor,
          evidence_id: statement.evidence_id,
        };
    }
    let minor,
      asOf,
      method,
      missing = [],
      refs = [];
    if (whole) {
      minor = BigInt(whole.amount_minor);
      asOf = whole.as_of;
      method = whole.basis;
      refs = [whole.evidence_id];
      if (method === "statement" && asOf < day) {
        const start = new Date(Date.parse(asOf) + 86400000).toISOString().slice(0, 10);
        const windows = db
          .prepare("SELECT * FROM current_coverage WHERE account_id=? ORDER BY start_day,end_day")
          .all(a.id);
        if (!coverageGaps([{ ...a, zone: a.statement_zone }], windows, { start, end: day }).length) {
          const delta = db.prepare(
            "SELECT coalesce(sum(amount_minor),0) AS n FROM current_postings WHERE account_id=? AND effective_day BETWEEN ? AND ?",
          );
          delta.setReadBigInts(true);
          minor += delta.get(a.id, start, day).n;
          asOf = day;
          method = "statement_plus_activity";
        }
      }
    } else {
      const held = holdingsValue(db, a.id, day),
        cash = balances.find((b) => b.basis === "cash_component");
      if (cash || held.hasPositions) {
        minor = held.minor + BigInt(cash?.amount_minor ?? 0);
        method = "positions_and_cash";
        missing = held.missing;
        refs = held.refs;
        if (cash) refs.push(cash.evidence_id);
        if (held.hasPositions && !held.full) missing.push("full position inventory");
        if (held.hasPositions && !cash) missing.push("cash balance");
        const dates = [...held.dates, ...(cash ? [cash.as_of] : [])].sort();
        asOf = dates[0] ?? null;
      } else missing = ["balance"];
    }
    total += minor ?? 0n;
    rows.push({
      account_id: a.id,
      name: a.name,
      method: method ?? null,
      as_of: asOf ?? null,
      freshness: asOf ? (asOf.slice(0, 10) === day ? "at_cutoff" : "older_input") : "unknown",
      amount_minor: minor == null ? null : String(minor),
      missing,
      refs,
    });
  }
  // Only confirmed paired transfers have an attributable in-transit asset.
  const transit =
    db.prepare(`SELECT coalesce(sum(amount_minor),0) AS amount FROM current_postings p WHERE system_role='transfer_in_transit'
    AND effective_day<=? AND (SELECT count(*) FROM activity_links l WHERE l.transaction_id=p.transaction_id)=2`);
  transit.setReadBigInts(true);
  const inTransit = transit.get(day).amount;
  // A dated reported balance may predate settlement. Adding transit to such
  // balances can double-count money still included in the source snapshot.
  const sameCutoff = rows.length > 0 && rows.every((r) => r.as_of?.slice(0, 10) === day);
  if (sameCutoff) total += inTransit;
  return {
    contract_version: 1,
    book_revision: revision(db),
    currency: "USD",
    as_of: day,
    known_subtotal_minor: String(total),
    complete: rows.length > 0 && rows.every((r) => !r.missing.length) && sameCutoff,
    in_transit_minor: String(inTransit),
    transit_included: sameCutoff,
    accounts: rows,
  };
}
