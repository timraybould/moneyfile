import { change, readLedger } from "./book/store.mjs";
import { recordBrokerage } from "./book/observations.mjs";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

function decimal(value) {
  if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value))
    throw new Error("Robinhood returned an invalid holdings amount.");
  return value;
}

async function pages(read, tool, args, field) {
  const rows = [],
    seen = new Set();
  let cursor;
  do {
    const data = await read(tool, cursor ? { ...args, cursor } : args);
    if (!Array.isArray(data[field])) throw new Error("Missing Robinhood holdings in " + tool + ".");
    rows.push(...data[field]);
    cursor = data.next;
    if (cursor && (typeof cursor !== "string" || seen.has(cursor)))
      throw new Error("Invalid Robinhood holdings cursor.");
    seen.add(cursor);
  } while (cursor);
  return rows;
}

const categories = {
  equity_value: "Equities",
  options_value: "Options",
  crypto_value: "Crypto",
  futures_value: "Futures",
  event_contracts_value: "Event contracts",
  mutual_funds_value: "Mutual funds",
  fixed_income_value: "Fixed income",
  pending_deposits: "Pending deposits",
};

export async function brokerageSnapshot(read) {
  const accounts = await pages(read, "get_accounts", {}, "accounts");
  const result = [];
  for (const a of accounts.filter((a) => !a.deactivated && !a.permanently_deactivated)) {
    if (!a.account_number) throw new Error("Missing Robinhood brokerage account identifier.");
    const args = { account_number: a.account_number };
    const p = await read("get_portfolio", args);
    if (p.currency !== "USD") throw new Error("Expected a Robinhood portfolio in USD.");
    const breakdown = Object.fromEntries(
      Object.entries(categories)
        .filter(([key]) => p[key] != null)
        .map(([key, label]) => [label, decimal(p[key])]),
    );
    const positions = [];
    for (const r of await pages(read, "get_equity_positions", { ...args, nonzero: true }, "positions")) {
      positions.push({
        kind: "equity",
        instrument: r.symbol,
        label: r.symbol,
        side: r.type || "long",
        quantity: decimal(r.quantity),
        average: r.average_buy_price == null ? null : decimal(r.average_buy_price),
      });
    }
    for (const r of await pages(read, "get_option_positions", { ...args, nonzero: true }, "positions")) {
      const label = [r.chain_symbol, r.expiration_date, r.strike_price, r.option_type]
        .filter(Boolean)
        .join(" ");
      positions.push({
        kind: "option",
        instrument: r.option_id,
        label: label || r.option_id,
        side: r.type || "long",
        quantity: decimal(r.quantity),
        average: null,
      });
    }
    if (a.rhs_account_number) {
      for (const r of await pages(
        read,
        "get_crypto_positions",
        { rhs_account_number: a.rhs_account_number },
        "results",
      )) {
        positions.push({
          kind: "crypto",
          instrument: r.currency?.code,
          label: r.currency?.code,
          side: "long",
          quantity: decimal(r.quantity),
          average: null,
        });
      }
    } else if (Number(p.crypto_value))
      throw new Error("Missing account identifier for Robinhood crypto holdings.");
    if (positions.some((r) => !r.instrument || !r.label))
      throw new Error("Missing Robinhood holding identifier.");
    const type = [a.brokerage_account_type, a.type].filter(Boolean).join(" ").replaceAll("_", " ");
    let name = a.agentic_allowed ? "Robinhood Agent" : "Robinhood Brokerage";
    name += " · " + (type || "brokerage");
    const key = createHash("sha256")
      .update("robinhood:" + a.account_number)
      .digest("hex");
    result.push({
      key,
      name,
      suffix: a.account_number.slice(-4),
      total: decimal(p.total_value),
      cash: decimal(p.cash),
      currency: p.currency,
      breakdown,
      positions,
    });
  }
  const names = result.map((a) => a.name);
  for (const a of result) if (names.indexOf(a.name) !== names.lastIndexOf(a.name)) a.name += " ••" + a.suffix;
  return result;
}

// Called inside the same SQLite transaction as the checking and card import.
export function storeBrokerage(db, day, fetchedAt, accounts, mutation) {
  if (mutation) return recordBrokerage(db, mutation, day, fetchedAt, accounts);
  db.exec("BEGIN IMMEDIATE");
  try {
    recordBrokerage(db, change(db, "brokerage snapshot"), day, fetchedAt, accounts);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const unitCost = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 8,
});
// A full roster bounds the inventory at the requested cutoff, including a
// provider response that contains no active brokerage accounts.
export function brokerageAt(db, cutoff) {
  const roster = db
    .prepare(
      `SELECT record_key AS day,payload FROM latest_evidence
    WHERE kind='brokerage_roster' AND (? IS NULL OR record_key<=?) ORDER BY record_key DESC LIMIT 1`,
    )
    .get(cutoff, cutoff);
  if (!roster) return null;
  const snapshots = db
    .prepare(
      `SELECT e.id AS evidence_id,e.payload,s.as_of AS day,a.name
    FROM position_sets s JOIN latest_evidence e ON e.id=s.evidence_id JOIN accounts a ON a.id=s.account_id
    WHERE e.kind='brokerage_snapshot' AND s.as_of=? AND json_extract(e.payload,'$.key') IN (SELECT value FROM json_each(?,'$.keys'))
    ORDER BY a.name,json_extract(e.payload,'$.key')`,
    )
    .all(roster.day, roster.payload);
  const positions =
    db.prepare(`SELECT i.kind,i.symbol AS instrument,i.name AS label,p.side,p.quantity,p.average_paid AS average_buy_price
    FROM positions p JOIN instruments i ON i.id=p.instrument_id WHERE p.set_id=? ORDER BY i.kind,i.name,i.symbol`);
  return {
    day: roster.day,
    accounts: snapshots.map((snapshot) => {
      const data = JSON.parse(snapshot.payload);
      return {
        day: snapshot.day,
        account_key: data.key,
        name: snapshot.name,
        currency: data.currency,
        total_value: data.total,
        cash: data.cash,
        breakdown: data.breakdown,
        positions: positions
          .all(snapshot.evidence_id)
          .map((p) => ({ day: snapshot.day, account_key: data.key, ...p })),
      };
    }),
  };
}

export function brokerageAccounts(path) {
  if (!existsSync(path)) return null;
  const db = readLedger(path);
  try {
    db.exec("BEGIN");
    const inventory = brokerageAt(db, null);
    inventory?.accounts.sort(
      (a, b) => Number(a.name.startsWith("Robinhood Agent")) - Number(b.name.startsWith("Robinhood Agent")),
    );
    return inventory;
  } finally {
    db.close();
  }
}

export function brokerageSummary(path) {
  return brokerageText(brokerageAccounts(path));
}

export function brokerageText(result) {
  if (!result) return "";
  const { day, accounts } = result;
  const lines = ["Robinhood brokerage holdings · " + day];
  for (const a of accounts) {
    lines.push(a.name + " · " + dollars.format(a.total_value) + " account value");
    const values = Object.entries(a.breakdown)
      .filter(([, v]) => Number(v) !== 0)
      .map(([label, v]) => label + " " + dollars.format(v));
    lines.push("  " + [...values, "Cash " + dollars.format(a.cash)].join(" · "));
    for (const r of a.positions) {
      const unit = { equity: "shares", option: "contracts", crypto: "units" }[r.kind];
      const quantity = r.quantity.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
      lines.push(
        "  " +
          r.label +
          " · " +
          quantity +
          " " +
          unit +
          (r.side === "long" ? "" : " " + r.side) +
          (r.average_buy_price == null
            ? ""
            : " · avg buy " + unitCost.format(r.average_buy_price) + "/share"),
      );
    }
  }
  if (!accounts.length) lines.push("No active brokerage accounts.");
  return lines.join("\n");
}
