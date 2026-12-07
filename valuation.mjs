import { brokerageAt } from "./brokerage.mjs";
import { existsSync } from "node:fs";
import { readLedger, revision } from "./book/store.mjs";
import { ledgerFile, pacificDay } from "./ledger.mjs";
import { manualAccounts, validDay } from "./manual.mjs";
import { storedQuotes } from "./quotes.mjs";
import { money } from "./spending.mjs";

// A holding can be worth a fraction of a cent. Round after summing the account.
function decimalParts(text) {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!parts) throw new Error("Invalid valuation amount.");
  return {
    integer: BigInt(parts[1] + parts[2] + (parts[3] || "")),
    scale: (parts[3]?.length || 0) - Number(parts[4] || 0),
  };
}

function safeCents(value) {
  const cents = Number(value);
  if (!Number.isSafeInteger(cents)) throw new Error("Value exceeds supported USD precision.");
  return cents;
}

function productOf(quantity, price) {
  const a = decimalParts(quantity),
    b = decimalParts(price);
  return { integer: a.integer * b.integer, scale: a.scale + b.scale };
}

function roundedCents({ integer: product, scale: decimalScale }) {
  const scale = decimalScale - 2;
  if (scale <= 0) return safeCents(product * 10n ** BigInt(-scale));
  const divisor = 10n ** BigInt(scale);
  const magnitude = product < 0n ? -product : product;
  const rounded = (magnitude + divisor / 2n) / divisor;
  return safeCents(product < 0n ? -rounded : rounded);
}

function positionTotal(positions) {
  const amounts = positions
    .filter((p) => p.cents != null)
    .map((p) => (p.price ? productOf(p.quantity, p.price) : { integer: BigInt(p.cents), scale: 2 }));
  const scale = Math.max(2, ...amounts.map((a) => a.scale));
  const integer = amounts.reduce((n, a) => n + a.integer * 10n ** BigInt(scale - a.scale), 0n);
  return roundedCents({ integer, scale });
}

function manualInvestments(day, path, db) {
  const groups = new Map();
  for (const row of manualAccounts(day, path, db)) {
    if (!groups.has(row.account))
      groups.set(row.account, {
        name: row.account,
        type: row.account_type,
        positions: [],
        balance: null,
        source: "Manually reported",
      });
    const account = groups.get(row.account);
    if (row.total_cents != null) {
      account.balance = { cents: row.total_cents, date: row.day };
    } else if (row.cash_cents != null) {
      account.positions.push({ symbol: "USD cash", kind: "cash", cents: row.cash_cents, date: row.day });
    } else {
      const crypto = row.asset.startsWith("crypto/");
      account.positions.push({
        symbol: crypto ? row.asset.slice(7) : row.asset,
        kind: crypto ? "crypto" : "stock",
        quantity: row.quantity,
        date: row.day,
        reportedPrice: row.nav_per_share,
      });
    }
  }
  return [...groups.values()];
}

function brokerageInvestments(day, db) {
  if (!db) return [];
  const snapshot = brokerageAt(db, day);
  if (!snapshot) return [];
  const latest = snapshot.day;
  return snapshot.accounts.map((a) => {
    if (a.currency !== "USD") throw new Error("Unsupported brokerage currency.");
    const positions = a.positions.map((p) => ({
      symbol: p.label,
      kind: p.kind === "equity" ? "stock" : p.kind,
      quantity: p.side === "short" ? "-" + p.quantity.replace(/^-/, "") : p.quantity,
      date: latest,
    }));
    positions.push({
      symbol: "USD cash",
      kind: "cash",
      cents: roundedCents(decimalParts(a.cash)),
      date: latest,
    });
    return {
      name: a.name,
      type: a.name.split(" · ")[1] ?? "brokerage",
      source: "Robinhood",
      balance: { cents: roundedCents(decimalParts(a.total_value)), date: latest },
      positions,
    };
  });
}

function inScope(account, scope) {
  const type = account.type.toLowerCase();
  const retirement =
    !/\bnon[- ]?retirement\b/.test(type) &&
    /\b(ira|retirement|roth|pension|tsp|keogh)\b|\b(401|403|457)(?:\s*\(?[abk])?\b/.test(type);
  if (scope === "retirement") return retirement;
  if (scope === "roth")
    return (
      retirement && /\broth\b/.test(type) && !/\b(mixed|traditional|pre[- ]?tax|non[- ]?roth)\b/.test(type)
    );
  return (
    retirement ||
    account.source === "Robinhood" ||
    account.positions.some((p) => p.kind !== "cash") ||
    /\b(brokerage|investment|investments|crypto|digital assets)\b/.test(type)
  );
}

function quoteKey(p) {
  return p.kind + ":" + p.symbol;
}

function valuePosition(p, quotes) {
  if (p.kind === "cash") return { ...p, source: "Reported cash" };
  if (decimalParts(p.quantity).integer === 0n) return { ...p, cents: 0, source: "Closed position" };
  const q = quotes.get(quoteKey(p));
  let price = q?.price,
    priceDate = q?.as_of,
    source = q?.source;
  if (p.reportedPrice != null && (!price || p.date > priceDate.slice(0, 10))) {
    price = p.reportedPrice;
    priceDate = p.date;
    source = "Reported fund price";
  } else if (q?.status === "last known") source += " (last known)";
  if (!price) return { ...p, cents: null, reason: q?.message ?? "No supported quote" };
  return { ...p, cents: roundedCents(productOf(p.quantity, price)), price, priceDate, source };
}

export async function valuation(input = {}, options = {}) {
  const { path = ledgerFile, day = pacificDay(new Date()), quotes = storedQuotes } = options;
  const db = existsSync(path) ? readLedger(path) : null;
  try {
    db?.exec("BEGIN");
    const metadata = db ? { contract_version: 1, book_revision: revision(db), currency: "USD" } : {};
    return { ...metadata, ...(await valueSnapshot(input, { path, day, quotes, db })) };
  } finally {
    db?.close();
  }
}

async function valueSnapshot(
  { account, asset, scope = account || asset ? "all" : "retirement", view = "accounts" },
  { path, day, quotes, db },
) {
  validDay(day);
  if (!["all", "retirement", "roth"].includes(scope) || !["accounts", "positions"].includes(view))
    throw new Error("Unknown investment scope or view.");
  const symbol = asset?.trim().toUpperCase();
  const accounts = [...manualInvestments(day, path, db), ...brokerageInvestments(day, db)]
    .filter((a) => inScope(a, scope) && (!account || a.name.toLowerCase() === account.trim().toLowerCase()))
    .map((a) => ({
      ...a,
      itemized: a.source === "Robinhood" || a.positions.some((p) => p.kind !== "cash"),
      latestHolding: a.positions
        .map((p) => p.date)
        .sort()
        .at(-1),
      // A whole-account observation already includes the holdings and cash.
      positions: a.positions.filter(
        (p) => !a.balance || (symbol ? p.symbol === symbol : view === "positions"),
      ),
    }));
  const required = new Set();
  for (const a of accounts) {
    for (const p of a.positions) {
      if (["stock", "crypto"].includes(p.kind) && decimalParts(p.quantity).integer !== 0n)
        required.add(quoteKey(p));
    }
  }
  const keys = [...required],
    prices = new Map();
  for (let offset = 0; offset < keys.length; offset += 20) {
    for (const q of await quotes(keys.slice(offset, offset + 20), { path, day, db })) prices.set(q.symbol, q);
  }
  const rows = accounts.map((a) => {
    const positions = a.positions.map((p) => valuePosition(p, prices));
    const unpriced = positions.filter((p) => p.cents == null);
    return {
      ...a,
      cents: a.balance?.cents ?? positionTotal(positions),
      complete: Boolean(a.balance) || !unpriced.length,
      positions,
      missing: a.balance ? [] : unpriced.map((p) => p.symbol),
    };
  });
  const cents = rows.reduce((n, r) => safeCents(n + r.cents), 0);
  const complete = rows.length > 0 && rows.every((r) => r.complete);
  let direct = null;
  if (symbol) {
    const matches = rows.flatMap((r) => r.positions.filter((p) => p.symbol === symbol));
    if (new Set(matches.map((p) => p.kind)).size > 1)
      throw new Error("That symbol identifies different instrument types. Select a specific account.");
    const value = positionTotal(matches);
    const priced = matches.every((p) => p.cents != null) && rows.every((r) => r.itemized || !r.balance);
    direct = {
      symbol,
      cents: value,
      complete: priced,
      percent: complete && priced && cents > 0 ? Number(((100 * value) / cents).toFixed(2)) : null,
    };
  }
  return { scope, account, symbol, view, day, rows, cents, complete, direct };
}

export function valuationText(report) {
  const { rows, symbol, view, scope, account, cents, complete } = report;
  if (!rows.length) return "No matching recorded investment accounts for " + (account || scope) + ".";
  const label = { all: "Investments", retirement: "Retirement", roth: "Accounts identified as Roth" }[scope];
  const lines = [
    `${label} · ${complete ? "total of recorded values" : "partial priced subtotal"} ${money(cents)} · ${rows.length} ${rows.length === 1 ? "account" : "accounts"}`,
  ];
  for (const r of rows) {
    const evidence = [
      ...new Set(
        r.positions
          .filter((p) => p.cents != null)
          .map((p) => (p.priceDate ? p.source + " " + p.priceDate : p.source + " " + p.date)),
      ),
    ];
    const details = r.balance
      ? r.source + " account total as of " + r.balance.date
      : ["recorded positions", ...evidence].join(" · ") +
        (r.missing.length ? " · missing price: " + r.missing.join(", ") : "");
    lines.push(
      r.name + " (" + r.type + ") · " + money(r.cents) + (r.complete ? "" : " partial") + " · " + details,
    );
    if (r.balance && r.latestHolding > r.balance.date)
      lines.push("  The latest holding update (" + r.latestHolding + ") is newer than this account total.");
    for (const p of r.positions) {
      if (symbol && symbol !== p.symbol) continue;
      if (!symbol && view !== "positions") continue;
      lines.push(
        "  " +
          p.symbol +
          " · " +
          (p.quantity != null ? p.quantity + " units · " : "") +
          (p.cents == null ? "unpriced · " + p.reason : money(p.cents)) +
          " · held " +
          p.date +
          (p.priceDate ? " · " + p.source + " $" + p.price + " on " + p.priceDate : ""),
      );
    }
    if ((symbol || view === "positions") && !r.itemized && r.balance)
      lines.push("  No itemized holdings recorded.");
  }
  if (symbol) {
    const { percent, complete: priced, cents: value } = report.direct;
    const weight = percent === null ? "" : " · " + percent + "% of recorded value";
    lines.push(
      "Direct " +
        symbol +
        (priced ? " recorded value " : " known subtotal ") +
        money(value) +
        weight +
        ". Underlying fund holdings are excluded.",
    );
  }
  return lines.join("\n");
}
