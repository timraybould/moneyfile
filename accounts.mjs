import { brokerageAccounts, brokerageText } from "./brokerage.mjs";
import { ledgerFile, pacificDay, transactionAccounts, transactionAccountsText } from "./ledger.mjs";
import { manualAccounts } from "./manual.mjs";
import { planningItems, describePlan } from "./planning.mjs";
import { money } from "./spending.mjs";

export function describe(row) {
  if (row.total_cents != null)
    return `${row.account} (${row.account_type}) · reported account total ${money(row.total_cents)} · as of ${row.day}`;
  const crypto = row.asset.startsWith("crypto/");
  const holding = crypto ? `${row.quantity} ${row.asset.slice("crypto/".length)}` : `${row.quantity} shares ${row.asset}`;
  const value = row.cash_cents === null
    ? `${holding} · total basis ${row.basis_cents === null ? "unknown" : money(row.basis_cents)}`
    : `${money(row.cash_cents)} USD · APY ${row.apy === null ? "unknown" : row.apy + "%"}`;
  const details = [value];
  if (row.nav_per_share != null) details.push("reported NAV $" + row.nav_per_share + "/share");
  if (row.reported_price != null) details.push("reported price paid $" + row.reported_price + (crypto ? "/unit" : "/share"));
  if (row.reinvest_dividends != null) details.push("dividend reinvestment " + (row.reinvest_dividends ? "on" : "off"));
  return `${row.account} (${row.account_type}) · ${details.join(" · ")} · as of ${row.day}`;
}

export function accountInventory(path = ledgerFile) {
  return {transactions:transactionAccounts(path),brokerage:brokerageAccounts(path),
    manual:manualAccounts(pacificDay(new Date()),path),plans:planningItems(path)};
}

export function accountSummary(path = ledgerFile) {
  return inventoryText(accountInventory(path));
}

export function inventoryText({transactions,brokerage,manual,plans}) {
  const synced = transactionAccountsText(transactions);
  const sections = [];
  if (synced) sections.push(synced);
  const holdings = brokerageText(brokerage);
  if (holdings) sections.push(holdings);
  if (manual.length) sections.push(["Manually reported", ...manual.map(describe)].join("\n"));
  for (const [kind, heading] of [["loan", "Loans"], ["goal", "Savings goals"], ["expected_expense","Expected expenses"]]) {
    const lines = plans.filter(item => item.kind === kind).map(describePlan);
    if (lines.length) sections.push([heading, ...lines].join("\n"));
  }
  return sections.join("\n\n") || "No accounts recorded yet.";
}
