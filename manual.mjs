import { readLedger } from "./book/store.mjs";
import { existsSync } from "node:fs";
import { cents, ledgerFile } from "./ledger.mjs";

export function validDay(value) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw new Error("Use a valid date in YYYY-MM-DD format.");
  return value;
}

function decimal(value) {
  if (typeof value !== "string" || !/^\d{1,16}(\.\d{1,12})?$/.test(value))
    throw new Error("Enter a nonnegative decimal number.");
  return value;
}

export function observation(input) {
  const account = input.account.trim();
  const account_type = input.accountType.trim();
  if (!account || !account_type) throw new Error("Account name and account type are required.");
  const row = {
    account,
    account_type,
    day: validDay(input.asOf),
    asset: "USD cash",
    quantity: null,
    basis_cents: null,
    cash_cents: null,
    apy: null,
    reported_price: null,
    reinvest_dividends: null,
    nav_per_share: null,
    total_cents: null,
  };
  if (input.kind === "accountValue") {
    row.asset = "Account total";
    row.total_cents = cents(decimal(input.accountValue));
  } else if (input.kind === "cash") {
    row.cash_cents = cents(input.balance);
    if (input.apy !== undefined) row.apy = decimal(input.apy);
  } else if (input.kind === "position") {
    row.asset = (input.symbol ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9.:-]{0,23}$/.test(row.asset)) throw new Error("Enter a valid ticker symbol.");
    if (input.units !== undefined) {
      if (
        input.shares !== undefined ||
        input.navPerShare !== undefined ||
        input.reinvestDividends !== undefined
      )
        throw new Error("Use units for crypto and omit shares, fund NAV and dividend reinvestment.");
      if (typeof input.units !== "string" || !/^\d{1,32}(\.\d{1,18})?$/.test(input.units))
        throw new Error("Enter a nonnegative crypto quantity with up to 18 decimal places.");
      row.asset = "crypto/" + row.asset;
      row.quantity = input.units;
    } else row.quantity = decimal(input.shares);
    if (input.navPerShare !== undefined) row.nav_per_share = decimal(input.navPerShare);
    if (input.reportedPricePerShare !== undefined) row.reported_price = decimal(input.reportedPricePerShare);
    if (input.reinvestDividends !== undefined) {
      if (typeof input.reinvestDividends !== "boolean")
        throw new Error("Dividend reinvestment must be on or off.");
      row.reinvest_dividends = Number(input.reinvestDividends);
    }
    if (input.totalCostBasis !== undefined) row.basis_cents = cents(decimal(input.totalCostBasis));
  } else throw new Error("Choose a cash balance or a position.");
  return row;
}

export function manualAccounts(asOf, path = ledgerFile, connection) {
  validDay(asOf);
  if (!existsSync(path)) return [];
  const db = connection ?? readLedger(path);
  try {
    return db
      .prepare(
        `
      WITH observations AS (
        SELECT a.id,a.name AS account,a.subtype AS account_type,
          CASE WHEN i.kind='crypto' THEN 'crypto/'||i.symbol ELSE i.symbol END AS asset,
          s.as_of AS day,p.quantity,p.basis_minor AS basis_cents,NULL AS cash_cents,NULL AS apy,
          p.average_paid AS reported_price,p.reinvest_dividends,p.reported_nav AS nav_per_share,NULL AS total_cents,e.change_id
        FROM position_sets s JOIN latest_evidence e ON e.id=s.evidence_id
        JOIN accounts a ON a.id=s.account_id JOIN positions p ON p.set_id=s.id JOIN instruments i ON i.id=p.instrument_id
        WHERE e.kind='manual_observation' AND s.as_of<=?
        UNION ALL
        SELECT a.id,a.name,a.subtype,CASE b.basis WHEN 'account_total' THEN 'Account total' ELSE 'USD cash' END,
          b.as_of,NULL,NULL,CASE WHEN b.basis='cash_component' THEN b.amount_minor END,b.apy_percent,
          NULL,NULL,NULL,CASE WHEN b.basis='account_total' THEN b.amount_minor END,e.change_id
        FROM balance_observations b JOIN latest_evidence e ON e.id=b.evidence_id JOIN accounts a ON a.id=b.account_id
        WHERE e.kind='manual_observation' AND b.as_of<=?
      ), ranked AS (
        SELECT *,row_number() OVER (PARTITION BY id,asset ORDER BY day DESC,change_id DESC) AS rank FROM observations
      )
      SELECT account,account_type,asset,day,quantity,basis_cents,cash_cents,apy,reported_price,reinvest_dividends,nav_per_share,total_cents
      FROM ranked WHERE rank=1 ORDER BY account COLLATE NOCASE,asset`,
      )
      .all(asOf, asOf);
  } finally {
    if (!connection) db.close();
  }
}
