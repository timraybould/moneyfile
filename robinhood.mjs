async function transactionPages(read, tool, filters) {
  const rows = new Map();
  const cursors = new Set();
  let cursor;
  do {
    const args = cursor ? { ...filters, cursor } : filters;
    const page = await read(tool, args);
    if (page.status !== "ok" || !Array.isArray(page.transactions))
      throw new Error("Robinhood returned an incomplete transaction feed.");
    for (const row of page.transactions) {
      if (typeof row.id !== "string" || !row.id) throw new Error("Transaction has no provider ID.");
      if (!rows.has(row.id)) rows.set(row.id, row);
    }
    cursor = page.next;
    if (cursor && (typeof cursor !== "string" || cursors.has(cursor)))
      throw new Error("Robinhood returned an invalid page cursor.");
    cursors.add(cursor);
  } while (cursor);
  return rows;
}

export async function snapshot(read, window) {
  const { bank_accounts } = await read("get_bank_accounts", {});
  const deposits = bank_accounts.filter(a => ["CHECKING","SAVINGS"].includes(a.account_type));
  if (!deposits.length) throw new Error("Robinhood returned no checking or savings accounts.");
  const observedAt = new Date().toISOString();
  const { credit_account } = await read("get_credit_card_account", {});
  if (!credit_account) throw new Error("Robinhood returned no credit card account.");
  const dates = {start_date: window.start, end_date: window.end, limit: 250};
  const accounts = [];
  for (const account of deposits) {
    if (!account.id) throw new Error("Robinhood returned a deposit account without an ID.");
    const kind = account.account_type.toLowerCase();
    const startDay = window.coveredIds && !window.coveredIds.has(account.id) ? window.historyStart : window.start;
    accounts.push({id: kind + ":" + account.id, name: account.name, externalId: account.id, kind, startDay,
      currentBalance: account.current_balance, observedAt,
      rows: await transactionPages(read, "get_banking_transactions", {...dates, start_date:startDay, account_id:account.id})});
  }
  accounts.push({id: "gold-card", name: "Gold Card",
    rows: await transactionPages(read, "get_credit_transactions", dates)});
  return accounts;
}
