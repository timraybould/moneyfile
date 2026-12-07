# moneyfile

moneyfile is a local personal finance engine for people and their AI clients. It keeps accounts, transactions, holdings, loans and plans in a SQLite book you own. An agent can calculate how much you spent, show which purchases contributed and remember a correction for next time. The same CLI works from a terminal, with a small local model, or through a hosted client that can run commands on the machine holding the book.

## Get started

From the checkout on a Mac with Node.js 22.14 or later, run the following commands.

```sh
npm ci
npm link
moneyfile describe --json
moneyfile describe spending --json
```

The first write creates `~/Library/Application Support/moneyfile/book.sqlite`. Set `MONEYFILE_LEDGER_PATH` to use another book. To explore without connecting a bank, try the [two-month synthetic book](fixtures/README.md). It includes a refund, a mixed household/business receipt and a checking-to-card payment.

## Bring in activity

Run `moneyfile import FILE` in a terminal to choose an account, preview the rows and confirm. For an agent or script, pass `--json` and identify the account. Use `--kind` when creating one. Piped and JSON imports default to preview.

```sh
moneyfile import activity.xlsx --account "My Amex" --kind credit_card --preview --json
moneyfile import activity.xlsx --account "My Amex" --kind credit_card --apply --json
```

| File | How moneyfile reads it |
|---|---|
| CSV | Supply a date, description and signed amount or separate debit/credit columns. For signed amounts, use `--spending-sign positive` or `negative` to identify the sign of a purchase. Export complete days so identical purchases without IDs can be counted correctly. |
| OFX or QFX | One USD account per file. Bank transaction IDs identify repeat rows, and moneyfile remembers the account binding. |
| Amex activity XLSX | Export with additional transaction details enabled. The Reference column can match a Quicken import for the same card. Matching dates and amounts enrich the purchase with merchant details and tags. Conflicts stop the import. |

For a backfill, select the existing account. An overlapping file row can be held for review. Use `review` to see candidates and `overlap` to include a distinct purchase or confirm a duplicate. A transaction file alone provides neither a closing balance nor proof that every day is covered.

### Connect a bank

Start login or account selection in an interactive terminal. Subsequent refreshes use the saved macOS Keychain credential.

| Source | Setup and refresh |
|---|---|
| Robinhood | `moneyfile login robinhood`, then `moneyfile sync robinhood`. Reads checking, savings, Gold Card activity and brokerage holdings. Review the bank's consent screen, which can grant trading authority for the separate Agentic account. The CLI calls read tools. [Robinhood permissions](https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/) |
| Mercury | `moneyfile login mercury`, then `moneyfile sync mercury 2026-11`. Use `login mercury-2` for a second business. Sync checks posted activity against the monthly statement across authorized businesses before committing. [Mercury authorization](https://docs.mercury.com/docs/connecting-mercury-mcp) |
| SimpleFIN | Link institutions in [SimpleFIN Bridge](https://bridge.simplefin.org/simplefin/create), copy a fresh setup token, then run `moneyfile simplefin connect`. Select accounts and types. Use `moneyfile sync simplefin` to refresh or `moneyfile simplefin accounts` to select newly linked accounts. |

Robinhood normally requests 90 calendar days on first sync and refreshes the last 30 thereafter, extending the window for an earlier sync or older pending activity. SimpleFIN requests 45 days. Available history depends on the institution. Spending reports identify gaps in confirmed coverage.

## Ask a question and check the answer

```sh
moneyfile accounts --json
moneyfile spending 2026-11 --scope household --json
moneyfile compare 2026-10 2026-11 --scope business --json
moneyfile explain REF --json
moneyfile reconcile 2026-11 --json
moneyfile verify --json
```

Spending and comparisons account for posted purchases, refunds, transfers and receipt splits. Follow the returned `explain_ref` to see contributing lines, then a line reference to see its source evidence and classification. Report references are tied to a book revision. Rerun the report after an edit. Detail commands accept `--limit` and `--offset`. Spending totals cover the whole period.

Reconciliation runs after imports and syncs and works offline on demand. A closed statement with matching balances and a matching transaction roster is `reconciled`. Balances alone can establish `balance_agrees`. Missing evidence or an open period yields `awaiting_evidence`. A `discrepancy` identifies a difference in money or statement membership. Use `moneyfile describe statement --json` to enter independently observed balances and an optional roster.

## Teach or correct the book

Use a line reference from spending or review, or give a new observation a name and date. Preview the edit, inspect the result and pass its token to `apply`. Repeating an applied token returns its receipt. A stale preview requires a fresh one.

```sh
moneyfile categorize REF --scope business --json
moneyfile receipt REF --input '{"lines":[{"description":"Home","amount_minor":"3000","scope":"household"},{"description":"Studio","amount_minor":"2400","scope":"business"}]}' --json
moneyfile apply TOKEN --json
```

A correction applies to one line. A `rule` can classify future matching transactions by payee, source, account or tag. Set `"reapply":true` with a `from_day` to preview changes to existing entries. Use `transfer` to match both sides of a payment and `loan-payment` for a lender-confirmed allocation. The CLI constructs the balanced journal entries. Fields ending in `_minor` use USD cents.

## Holdings, loans and plans

```sh
moneyfile holding --input '{"kind":"position","account":"My IRA","accountType":"Roth IRA","symbol":"ABC","shares":"2.5","asOf":"2026-11-30"}' --json
moneyfile plan --input '{"kind":"expected_expense","name":"Roof","target":"12000.00","saved":"4000.00","due":"2028"}' --json
moneyfile value all --as-of 2026-11-30 --json
moneyfile net-worth --as-of 2026-11-30 --json
```

Apply the holding or plan preview to save it. Reuse an account or loan nickname to update its dated facts. A whole-account value includes its holdings. Otherwise valuation uses recorded positions and eligible prices, and identifies missing prices. `value` defaults to retirement accounts. Use `value roth` or `value all` to change its scope. For price refresh, run `moneyfile quotes setup` to configure credentials, then `moneyfile quotes AAPL coin:ethereum`. Valuations read stored prices offline.

A loan can record original principal, outstanding balance, terms and payment history reported by the user. `moneyfile loan estimate LOAN_ID --payments-made N` estimates remaining principal from original borrowing, annual rate and monthly principal-and-interest payments. Goals and expected expenses accept partial information and year-only deadlines. Earmarking savings for a goal leaves account balances intact.

## Back up or develop

`moneyfile backup DESTINATION` writes a consistent copy of the SQLite book, including evidence, rules and history. Connector credentials live in Keychain. For development, run `npm test` against synthetic data. The suite includes a local OAuth callback. The [design](DESIGN.md) explains why the journal balances, what counts as evidence and which features are planned. The [SQL schema](book/001.sql) defines the current book.
