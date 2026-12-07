# Two-month spending ledger

All amounts are invented USD activity for October and November 2026. The household has a Robinhood checking account and Gold Card. Studio LLC has a Mercury checking account. The Mercury feed is simulated.

| Posted activity | October | November | Purpose |
|---|---:|---:|---|
| Alder Market, Gold Card | $100 | $150 less a $20 refund | Household |
| Cedar Hardware, Gold Card | $80 | $120 | Household supplies of $60 / $80 and studio tools of $20 / $40 |
| Elm Cinema, Gold Card | $40 | $30 | Household |
| Birch Software, Mercury | $90 | $120 | Business |
| Card payment in both checking and card feeds | $220 | $280 | Transfer |
| Unclassified check | — | $9 | Needs review |
| Pending cinema authorization | — | $45 | Pending |

Household totals are **$200 and $240**. The $40 increase consists of $30 more at Alder Market, $20 more in household supplies and $10 less at Elm Cinema. Classifying the $9 check as household would bring the increase to $49. Business totals are **$110 and $160**.

## Run the example

From the repo, choose an empty directory and build a fresh database. The fixture builder refuses to replace an existing file.

```sh
demo_dir=$(mktemp -d)
export MONEYFILE_LEDGER_PATH="$demo_dir/fixture.sqlite"
node fixtures/test-ledger.mjs "$MONEYFILE_LEDGER_PATH"
node bin/moneyfile.mjs compare 2026-10 2026-11 --json
```

For an agent check, start your preferred shell-capable client with the same `MONEYFILE_LEDGER_PATH` and the CLI on its path. Ask “Did our household spend more in November 2026 than October 2026? How much did we spend each month, and what drove the difference?” Compare the answer with the amounts above. No bank login or sync is needed for the fixture.

## Schema decisions exercised here

- `accounts` gives each account a stable ID, owner, kind and default scope. `sources` maps an external account onto it and identifies the primary activity feed.
- `evidence` retains revisions of source records. `activity_observations` carries their normalized account deltas. `current_postings` selects the latest booked interpretation of each transaction.
- `receipt_lines` retains item evidence. `postings` and `classification_decisions` carry the booked amounts, scopes and reasons. A stale split returns the movement to review once.
- `coverage` records account windows with their fetch evidence. A comparison checks finished days for every relevant account. A gap or unresolved file overlap suppresses a definitive spending change.
- Balances, positions, loan terms, goals and forecasts have independent dated records. See the [runtime schema](../book/001.sql).

The report compares two explicit calendar months and a household or business scope. It returns classified totals, signed payee changes, supporting entry references, coverage gaps and bounds for unresolved spending. Run `node bin/moneyfile.mjs explain REF --json` with a supporting reference to inspect the purchase and its source. The standalone CLI regression tests exercise the same comparison and drill-down with `npm test`.
