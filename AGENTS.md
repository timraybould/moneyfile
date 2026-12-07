# Working on moneyfile

moneyfile is a local personal finance engine for people and their AI clients. The user owns a portable SQLite book. A person or shell-capable agent can use the same standalone CLI to import financial records, correct them and ask questions. Keep calculations in code so a small local model can explain the same result as a hosted one.

- Start with [the README](README.md) for workflows and [the design](DESIGN.md) for the reasons behind the schema. The [runtime schema](book/001.sql) defines the current format.
- Preserve source evidence. The [journal writer](book/journal.mjs) turns posted movements into entries that balance on each effective day. Balances, holdings, quotes, loan terms and plans have independent observation dates.
- Keep the CLI discoverable. [The executable](bin/moneyfile.mjs) parses flags and formats results. [The command registry](book/commands.mjs) supplies `describe`, edit previews and `apply`. A spending total should be traceable to its entries and evidence.
- Run `npm test` for schema, connector and end-to-end CLI checks. For hands-on work, [create the synthetic book](fixtures/README.md) and set `MONEYFILE_LEDGER_PATH` to it. Its two-month example has known answers for spending, refunds, transfers and uncertain classifications.
