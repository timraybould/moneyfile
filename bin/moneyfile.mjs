#!/usr/bin/env node
import { page } from "../book/reports.mjs";
import { bookCommand } from "../book/commands.mjs";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { accountInventory, inventoryText } from "../accounts.mjs";
import { runFileImport } from "../file-import.mjs";
import { ledgerFile } from "../ledger.mjs";
import { readSpending, spendingTotals, breakdown } from "../spending.mjs";
import { calendarMonth, compareSpending, comparisonText } from "../comparison.mjs";
import { lookupQuotes, setupCommand, quoteText } from "../quotes.mjs";
import { valuation, valuationText } from "../valuation.mjs";
import { connectFromClipboard, syncBridgeReport, bridgeReportText } from "../simplefin.mjs";

const help = `moneyfile — your local financial ledger

  moneyfile describe [COMMAND]               Discover agent commands and examples
  moneyfile backup DESTINATION               Save a consistent portable book
  moneyfile net-worth [--as-of YYYY-MM-DD]   Show balances, signed debt and missing values
  moneyfile statement ACCOUNT --input JSON   Preview independent statement evidence
  moneyfile overlap EVIDENCE --input JSON    Resolve a held file record
  moneyfile loan-payment REF --input JSON    Allocate confirmed principal, interest and fees
  moneyfile reconcile [YYYY-MM]              Compare local postings with bank statements
  moneyfile verify | review                  Check the book or list unresolved activity
  moneyfile categories | rules               List classifications and their stable IDs
  moneyfile explain REF                      Show postings, source evidence and revisions
  moneyfile categorize REF --scope SCOPE     Preview a correction
  moneyfile category | rule | receipt | plan | holding --input JSON
  moneyfile transfer REF REF                 Preview an internal transfer match
  moneyfile apply TOKEN                      Commit a reviewed change
  moneyfile loan estimate ID --payments-made N
  moneyfile accounts                        List accounts, balances, holdings and plans
  moneyfile import FILE                     Preview a CSV, OFX, QFX or Amex XLSX
  moneyfile simplefin connect               Connect via macOS clipboard and Keychain
  moneyfile simplefin accounts              Select SimpleFIN accounts to import
  moneyfile login robinhood|mercury|mercury-2   Authorize a bank in your browser
  moneyfile sync robinhood                  Refresh banking, card and brokerage data
  moneyfile sync mercury YYYY-MM            Reconcile a statement month for connected businesses
  moneyfile sync simplefin                  Refresh selected SimpleFIN accounts
  moneyfile spending [YYYY-MM]              Show recorded spending
  moneyfile compare EARLIER LATER           Compare two calendar months (YYYY-MM)
  moneyfile value [retirement|roth|all]     Value recorded investments
  moneyfile quotes setup                    Show Keychain setup instructions
  moneyfile quotes SYMBOL...                Look up dated prices

Add --json for machine-readable results. MONEYFILE_LEDGER_PATH overrides the local database.

Import options:
  --account NAME-OR-ID                  Select an existing account
  --kind checking|savings|credit_card   Create a named account if missing
  --scope household|business            Scope for the account (default household for new)
  --spending-sign positive|negative     Purchase sign in a single-amount CSV
  --preview                             Show the plan only
  --apply                               Save the import without a prompt

In a terminal, import asks before saving. With --json or piped input/output,
import previews by default.`;

const flags = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  preview: { type: "boolean" },
  apply: { type: "boolean" },
  limit: { type: "string" },
  offset: { type: "string" },
  input: { type: "string" },
  category: { type: "string" },
  "as-of": { type: "string" },
  "payments-made": { type: "string" },
  account: { type: "string" },
  kind: { type: "string" },
  scope: { type: "string" },
  "spending-sign": { type: "string" },
};
let terminal;
let json = process.argv.slice(2).includes("--json");
const interactive = () => !json && process.stdin.isTTY && process.stdout.isTTY;
async function ask(title) {
  if (!interactive())
    throw new Error(
      "Selection required. For file imports, supply --account (and --kind for a new account) and --spending-sign for signed CSVs. For SimpleFIN setup, use an interactive terminal.",
    );
  terminal ??= createInterface({ input: process.stdin, output: process.stderr });
  return (await terminal.question(title + " ")).trim();
}
const ui = {
  input: ask,
  async select(title, choices) {
    const menu = choices.map((choice, i) => i + 1 + ". " + choice).join("\n");
    while (true) {
      const answer = await ask(title + "\n" + menu + "\nSelection (Enter to cancel):");
      if (!answer) return;
      if (/^[1-9]\d*$/.test(answer) && choices[Number(answer) - 1]) return choices[Number(answer) - 1];
    }
  },
  async confirm(title, body) {
    return /^y(es)?$/i.test(await ask(title + "\n" + body + "\nContinue? [y/N]"));
  },
};
function output(data, text) {
  console.log(json ? JSON.stringify(data) : text);
}

function bookText(command, result) {
  const details = (value) => JSON.stringify(value, null, 2);
  if (command === "verify")
    return result.ok
      ? "Book revision " +
          result.book_revision +
          " passed integrity checks. " +
          result.statement_checks.reconciled +
          " periods reconciled, " +
          result.statement_checks.balance_agrees +
          " with balance agreement only, " +
          result.statement_checks.awaiting_evidence +
          " awaiting evidence. " +
          result.held_for_review +
          " file records held for review."
      : [
          "Verification found discrepancies.",
          ...result.findings.map(details),
          ...result.discrepancies.map(details),
        ].join("\n");
  if (command === "reconcile")
    return (
      result.accounts
        .map((row) => {
          const period = row.start ? row.start + " through " + row.end : (row.period ?? "All periods");
          const delta =
            row.difference_minor == null ? "" : " · difference " + row.difference_minor + " cents";
          return [
            row.account_id,
            period,
            row.status + delta,
            ...(row.missing ?? []).map((id) => "Missing " + id),
            ...(row.unexpected ?? []).map((id) => "Unexpected " + id),
            ...(row.amount_mismatches ?? []).map(
              (r) =>
                r.id + " " + r.statement_minor + " cents on statement, " + r.posted_minor + " cents booked",
            ),
          ].join(" · ");
        })
        .join("\n") || "No transaction accounts recorded."
    );
  if (command === "backup") return "Backup saved to " + result.destination;
  if (command === "describe" && result.commands) return result.commands.join("\n");
  if (command === "describe")
    return [result.purpose, result.example, result.units].filter(Boolean).join("\n");
  if (result.status === "preview") {
    const { token, status, ...preview } = result;
    return ["Preview", details(preview), "To save this change, run", "moneyfile apply " + token].join("\n");
  }
  return details(result);
}

async function main() {
  const { values, positionals } = parseArgs({ options: flags, allowPositionals: true });
  json = Boolean(values.json);
  if (values.help || positionals[0] === "help" || !positionals.length) return output({ help }, help);
  const [command, ...args] = positionals;
  const importFlags = Object.keys(values).filter((k) => k !== "json" && k !== "help");
  const allowed = {
    import: ["account", "kind", "scope", "spending-sign", "preview", "apply"],
    reconcile: ["account"],
    spending: ["scope", "limit", "offset"],
    review: ["limit", "offset"],
    explain: ["limit", "offset"],
    categories: ["limit", "offset"],
    rules: ["limit", "offset"],
    compare: ["scope"],
    "net-worth": ["as-of"],
    value: ["as-of"],
    categorize: ["scope", "category", "preview"],
    receipt: ["input", "preview"],
    category: ["input", "preview"],
    rule: ["input", "preview"],
    statement: ["input", "preview"],
    overlap: ["input", "preview"],
    "loan-payment": ["input", "preview"],
    transfer: ["preview"],
    holding: ["input", "preview"],
    plan: ["input", "preview"],
    loan: ["payments-made"],
  };
  if (importFlags.some((flag) => !allowed[command]?.includes(flag)))
    throw new Error("Invalid option for " + command + ".");
  const result = bookCommand(command, args, values);
  if (result !== undefined) {
    if (command === "verify" && !result.ok) process.exitCode = 1;
    return output(result, bookText(command, result));
  }
  if (command === "accounts" && !args.length) {
    const inventory = accountInventory();
    return output({ ledgerPath: ledgerFile, ...inventory }, inventoryText(inventory));
  }
  if (command === "import" && args.length === 1) {
    if (values.preview && values.apply) throw new Error("Choose --preview or --apply.");
    for (const [key, choices] of Object.entries({
      kind: ["checking", "savings", "credit_card"],
      scope: ["household", "business"],
      "spending-sign": ["positive", "negative"],
    }))
      if (values[key] !== undefined && !choices.includes(values[key]))
        throw new Error("Choose --" + key + " " + choices.join("|") + ".");
    if ((values.kind || values.scope) && !values.account)
      throw new Error("Use --account NAME with --kind or --scope.");
    const preview = Boolean(values.preview || (!interactive() && !values.apply));
    const result = await runFileImport(args[0], {
      cwd: process.cwd(),
      ui,
      options: { ...values, preview, sign: values["spending-sign"] },
    });
    if (!result) return output({ status: "cancelled", added: 0 }, "Import cancelled.");
    const { message, ...data } = result;
    return output(data, message);
  }
  if (command === "spending" && args.length <= 1) {
    const scope = values.scope ?? "household";
    if (!["household", "business"].includes(scope)) throw new Error("Choose household or business spending.");
    const report = readSpending(ledgerFile, args.length ? calendarMonth(args[0]) : undefined, scope);
    const summary = spendingTotals(report);
    const detail = page(report.entries, values);
    return output(
      {
        ...report,
        ...summary,
        entries: detail.rows,
        page: detail.page,
        contract_version: 1,
        scope,
        currency: "USD",
        classified_minor: String(summary.totalsCents[scope]),
      },
      breakdown(report, summary),
    );
  }
  if (command === "compare" && args.length === 2) {
    const report = compareSpending({
      baseline: args[0],
      period: args[1],
      scope: values.scope,
      contract: true,
    });
    return output(report, comparisonText(report));
  }
  if (
    command === "value" &&
    args.length <= 1 &&
    (!args.length || ["retirement", "roth", "all"].includes(args[0]))
  ) {
    const report = await valuation({ scope: args[0] }, values["as-of"] ? { day: values["as-of"] } : {});
    return output(report, valuationText(report));
  }
  if (command === "quotes" && args.length) {
    if (args.length === 1 && args[0] === "setup") {
      const setup = { alphaVantage: setupCommand("stock"), coinGecko: setupCommand("coin") };
      return output(
        setup,
        "Run in Terminal and enter the key at the hidden prompt.\n" + Object.values(setup).join("\n"),
      );
    }
    const quotes = await lookupQuotes(args);
    return output({ quotes }, quoteText(quotes));
  }
  if (command === "login" && args.length === 1) {
    const { bankProfile, keychainStore, loginBank, withGrantLock } = await import("../bank-mcp.mjs");
    const profile = bankProfile(args[0]);
    if (!interactive()) throw new Error("Run moneyfile login " + profile.name + " in an interactive terminal.");
    console.error("Opening your bank in the default browser. Return here after approving access.");
    await withGrantLock(async () => loginBank(profile, await keychainStore(profile.name)));
    return output({ connection: profile.name, authorized: true }, "Authorized " + profile.name + ".");
  }
  if (
    command === "sync" &&
    ((args[0] === "robinhood" && args.length === 1) || (args[0] === "mercury" && args.length === 2))
  ) {
    const { syncBank, syncText } = await import("../bank-sync.mjs");
    const { withGrantLock } = await import("../bank-mcp.mjs");
    const report = await withGrantLock(() => syncBank(args[0], args[1]));
    return output(report, syncText(report));
  }
  const action = [command, ...args].join(" ");
  if (["simplefin connect", "simplefin accounts", "sync simplefin"].includes(action)) {
    if (action === "simplefin connect") {
      if (
        !(await ui.confirm(
          "Connect SimpleFIN?",
          "Copy a fresh Bridge setup token. This replaces the Bridge credential in Keychain.",
        ))
      )
        return output({ status: "cancelled" }, "Connection cancelled.");
      await connectFromClipboard();
    }
    const report = await syncBridgeReport(
      async (name) => {
        const choice = await ui.select(name + " · import as", ["Skip", "credit_card", "checking", "savings"]);
        if (!choice) throw new Error("Selection cancelled. No accounts imported.");
        return choice === "Skip" ? undefined : choice;
      },
      { selectNew: action !== "sync simplefin" },
    );
    return output(report, bridgeReportText(report));
  }
  throw new Error("Unknown command or invalid arguments. Run moneyfile --help.");
}

try {
  await main();
} catch (error) {
  const message = error.message || String(error);
  console.error(
    json
      ? JSON.stringify({
          error: message,
          code:
            /^(stale_preview|revision_unavailable|invalid_proposal):/.exec(message)?.[1] ?? "command_error",
        })
      : message,
  );
  process.exitCode = 1;
} finally {
  terminal?.close();
}
