import { recordStatement } from "./book/statements.mjs";
import { calendarMonth } from "./comparison.mjs";
import { cents, saveSnapshot } from "./ledger.mjs";

export function requireReadOnly(scope) {
  const granted = new Set((scope ?? "").split(/\s+/).filter(Boolean));
  if (!granted.has("read") || [...granted].some(s => !["read", "offline_access"].includes(s))) {
    throw new Error("Mercury access must have read permission and no write scopes.");
  }
}

async function collect(call, tool, field, filters = {}) {
  const records = [];
  const cursors = new Set();
  let cursor;
  do {
    const result = await call(tool, {...filters, limit: 20, ...(cursor ? {start_after: cursor} : {})});
    if (!Array.isArray(result[field]) || !result.page) throw new Error("Incomplete Mercury response to " + tool + ".");
    records.push(...result[field]);
    if (!result.page.nextPage) break;
    cursor = result[field].at(-1)?.id;
    if (!cursor || cursors.has(cursor)) throw new Error("Mercury pagination stalled for " + tool + ".");
    cursors.add(cursor);
  } while (true);
  return records;
}

function fullStatement(statements, period) {
  const matches = statements.filter(s => s.startDate?.slice(0, 10) === period.start && s.endDate?.slice(0, 10) === period.end);
  if (matches.length !== 1 || !matches[0].id) throw new Error("Expected one complete Mercury statement for " + period.month + ".");
  return matches[0];
}

export function mercuryPostedAccount(a, transactions) {
  const rows = new Map();
  for (const tx of transactions) {
    if (!tx.id || rows.has(tx.id) || tx.accountId !== a.id || !tx.postedAt || !tx.kind)
      throw new Error("Mercury returned an invalid or repeated posted transaction.");
    const date = new Date(tx.postedAt).toISOString();
    const type = ["debitCardTransaction", "debitCardCredit"].includes(tx.kind) ? "DEBIT_CARD" : tx.kind;
    rows.set(tx.id, {date, statementDay: date.slice(0, 10), amount: String(tx.amount), type,
      status: "POSTED", merchant: tx.counterpartyName, description: tx.bankDescription});
  }
  return {id: "mercury:" + a.id, externalId: a.id, source: "mercury", kind: a.kind, scope: "business",
      owner: a.legalBusinessName, name: a.legalBusinessName + " · " + (a.name || a.kind), postedOnly: true, rows};
}

export async function mercuryMonth(call, period) {
  const previousEnd = new Date(Date.parse(period.start) - 86400000).toISOString().slice(0, 10);
  const previous = calendarMonth(previousEnd.slice(0, 7));
  const accounts = await collect(call, "getAccounts", "accounts");
  const snapshots = [];
  for (const a of accounts) {
    if (!["checking", "savings"].includes(a.kind)) throw new Error("Unsupported Mercury account kind: " + a.kind);
    if (!a.id || !a.legalBusinessName) throw new Error("Mercury returned an account without an identifier or owner.");
    if (a.createdAt?.slice(0, 10) > period.end) continue;
    const statements = await collect(call, "getAccountStatements", "statements", {accountId: a.id, start: previous.start, end: period.end});
    const statement = fullStatement(statements, period);
    const openingMonth = a.createdAt?.slice(0, 7) === period.month;
    const prior = openingMonth ? null : fullStatement(statements, previous);
    const transactions = await collect(call, "listTransactions", "transactions", {
      accountId: [a.id], postedStart: statement.startDate, postedEnd: statement.endDate,
    });
    const account = mercuryPostedAccount(a, transactions);
    const {rows} = account;
    const ids = new Set(statement.transactions.map(tx => tx.id));
    if (ids.size !== statement.transactions.length || rows.size !== ids.size || [...ids].some(id => !rows.has(id)))
      throw new Error("Mercury transaction IDs differ from the " + period.month + " statement for " + a.legalBusinessName + " " + a.kind + ".");
    snapshots.push({...account, statement: {id: statement.id, priorId: prior?.id ?? null,
      opening: prior ? cents(String(prior.endingBalance)) : 0, closing: cents(String(statement.endingBalance))}});
  }
  return snapshots;
}

export function saveMercuryMonth(db, window, accounts) {
  if (!accounts.length) throw new Error("No Mercury deposit accounts found for " + window.month + ".");
  if (new Set(accounts.map(a => a.externalId)).size !== accounts.length)
    throw new Error("Two Mercury connections returned the same account. Select the other organization when signing in.");
  return saveSnapshot(db, window, accounts, (db, id, account, window, mutation, stream) => {
    const posted = db.prepare(`SELECT record_key, account_delta_minor FROM current_activity
      WHERE account_id=? AND status='posted' AND coalesce(import_decision,'include')='include' AND posted_day BETWEEN ? AND ?`).all(id, window.start, window.end);
    const {statement, rows} = account;
    const net = posted.reduce((sum, tx) => sum + BigInt(tx.account_delta_minor), 0n);
    if (posted.length !== rows.size || posted.some(tx => !rows.has(tx.record_key))
        || BigInt(statement.opening) + net !== BigInt(statement.closing))
      throw new Error("Local ledger differs from the " + window.month + " statement for " + account.name + ".");
    const members=[...rows.keys()].sort().map(id=>({id}));
    recordStatement(db,mutation,id,stream,window.month,{statement_id:statement.id,
      prior_statement_id:statement.priorId,transaction_count:members.length,members,
      opening:statement.opening,closing:statement.closing,start:window.start,end:window.end});

  });
}
