# A financial ledger you own

The core of moneyfile is gathering and reconciling your financial data in a local SQLite database you own. You choose which agent, if any, gets to read it. Switching agents should be as simple as giving the next one access to the same ledger. Your account history, the evidence behind each record, and the corrections you’ve made should travel together.

The standalone `moneyfile` command is the primary interface. A person can import a statement, inspect the preview, and confirm it in a terminal. An agent with local shell access can run the same command and read its JSON output. Both call the same code for matching accounts, detecting duplicates, and committing changes. Clients integrate through the CLI and its JSON contract. The ledger and its schema belong to moneyfile and stay independent of the agent runtime.

**V1 is the active storage format.** The standalone CLI reads and writes the SQLite book. Posted movements live in a balanced journal, measurements carry their own dates, and goals and forecasts have a separate history. A comparison can take an agent from a spending change to its contributing entries and source evidence. [Runtime schema](book/001.sql) · [Journal invariants](design/v1.test.mjs) · [CLI acceptance tests](v1-cli.test.mjs)

This document records design decisions and intended extensions. For current commands, flags and examples, use the [CLI guide](README.md) and `moneyfile describe COMMAND --json`. Receipt image storage and OCR, guidance skills, plan-to-payment tracking, FX and investment tax lots are future work.

### Why SQLite

The unit of ownership is one person's or household's book. A CLI on a laptop should be able to open that book offline, commit a bank import and its evidence together, and hand a consistent backup to another tool. SQLite supplies transactions, relational constraints, and a portable file format with ordinary SQL readers. It adds no database service for the user to administer. A text journal is easy to edit by hand, but moneyfile would have to implement atomic updates across source records, matches, corrections and sync progress itself. [SQLite transactions](https://www.sqlite.org/transactional.html) · [SQLite file format and portability](https://www.sqlite.org/onefile.html)

SQLite serializes writers. Short commits after network fetching suit this workload. A hosted chat can call a tool that runs beside the book. Supporting simultaneous edits to the same book on disconnected devices would require an explicit synchronization and conflict policy. Sustained concurrent writes to a shared hosted database would be a reason to consider PostgreSQL. Keep this storage choice behind the CLI contract. [SQLite guidance on choosing a database](https://www.sqlite.org/whentouse.html)

## What belongs in the ledger

Bank feeds, file imports, and manual entries contribute accounts and their owners, transactions, receipt line items when available, dated balances and holdings, loan terms, and savings goals. Keep each observation’s source, date, and identifiers so a later update can be checked against it.

Reconciliation is part of collecting the data. When an Amex workbook and a Quicken file carry the same purchase reference, moneyfile can check the date and amount, keep one purchase, and attach the workbook’s merchant details. Every agent that reads the ledger afterward can count that purchase once.

Keep observations distinct from estimates. A lender’s statement records the mortgage principal on a particular date. The rate, payment schedule, and user’s statement that they made only scheduled payments let a calculator estimate the principal today. A later lender statement gives us a way to check that estimate.

## What the user can teach moneyfile

The bank knows who was paid. The user knows what the purchase was for. A workbook tag might identify a business venture. Once the user explains it, moneyfile should remember that meaning locally and retain the original tag and bank category.

A correction has a scope. “This purchase was for the business” applies to one transaction. “Use this tag for business purchases from now on” establishes a reusable rule. Show what a proposed rule would affect and let the user revise it. The CLI saves line or transaction corrections and supports versioned rules with account, source, payee and tag conditions.

## What can evolve around the ledger

Tools, skills, and interfaces can change independently. Someone asking “Where did our money go last month?” might run `moneyfile spending`, give an agent read access to SQLite, or inspect the purchases in an app. Each should be able to trace a total to the same records and see the same user corrections.

Deterministic tools earn their place when a calculation needs to be repeatable. A spending tool can exclude card payments and flag missing coverage. A retirement skill could help a small model ask when the user plans to retire, then use a calculator with explicit contribution, return, and inflation assumptions. The model interprets the question and explains the result.

Personal-finance guidance can evolve in versioned skills. A credit-freeze guide can consult current official instructions for the user's jurisdiction. If the user chooses to track completion, record which bureau they acted on, when, and whether the status is self-reported or confirmed. For a phone-plan comparison, the bill or contract supplies the user's price, line count and usage. A separately maintained reference catalog supplies dated offers, eligibility, fees and promotion expiry. A calculator can compare total cost over a stated period. Record a provider switch or savings when there is evidence for it. The guide, offer catalog and hypothetical savings can all evolve independently of the journal.

## What gets an identity

| Question | Durable records | Meaning of one record |
|---|---|---|
| Which account is this? | `accounts`, `scopes`, `connections`, `sources` | A real account has one local ID across renames, imports and connectors. A connection identifies a particular login or file collection. Each account stream maps to its local account. An owner and a default spending scope are separate attributes. |
| What did the source say? | `changes`, `evidence`, `activity_observations`, `receipt_lines`, `statements`, `coverage` | A change records one committed operation. Evidence versions retain the fields received from a source or asserted by a person. A typed activity observation describes one account side. A receipt item is independently citable. Coverage asserts a specific interval of complete posted history. |
| What moved? | `transactions`, `journal_entries`, `postings`, `posting_evidence`, `activity_decisions` | A transaction is one economic event. An entry is one complete version of its interpretation. A posting assigns a signed amount to one account, category or system role. Multiple source records can support the same posting. |
| What was the money for? | `categories`, `scopes`, `rule_versions`, `classification_decisions` | A category such as “Tools” can be used by both a household and a business. Category and scope attach to each split. Each has its own rule or decision. A rule revision records its predicates, start date and action. |
| What was held or owed? | `balance_observations`, `position_sets`, `positions`, `instruments`, `instrument_identifiers`, `price_observations`, `loan_terms` | A balance has a basis and date. A set of positions describes one account and which instruments the source covered. One price values a unit of one instrument at a stated time. Loan terms keep the date of each assertion. |
| What is the user planning? | `plans`, `plan_versions`, `goal_savings` | One intention has a stable ID. Its target, due date and status can change. An amount already set aside has its own observation date. |

Local entity IDs are opaque, generated once and preserved on export. Resolve human names in the CLI and return candidate IDs on ambiguity. Two logins at the same bank may use the same upstream identifier. Sources therefore scope every upstream key. A manual account can later acquire a feed. Linking requires a trustworthy identifier or an explicit decision. Matching nicknames only produces a suggestion.

### Amounts, dates and unknowns

V1 books USD money movements in signed integer cents. The spending and net-worth summaries expose USD minor-unit totals as base-10 strings. Some other outputs, including individual spending lines and investment valuations, use numeric cents. Use exact decimal strings and integer/decimal arithmetic for quantities, unit prices and rates. An adapter checks input precision before conversion. V1 transaction importers accept USD. Retaining unsupported currencies for review, cross-currency totals and tax lots are possible extensions.

Each posting uses debit-positive accounting signs. A purchase increases expense and makes a card liability more negative. A credit-card payment increases the card balance toward zero. A cash account increases when money arrives. Normalize once at intake and retain the source amount, currency and sign convention. Public spending and net-worth summaries use fields such as `classified_minor` and `known_subtotal_minor`. This keeps provider quirks and accounting signs out of the agent's arithmetic.

Use the institution's posting day for posted activity and statement reconciliation. Preserve a supplied authorization timestamp separately. Use the account's documented statement zone for timestamp conversion, and expose any fallback to the book's reporting zone. Record when a source was received independently of the date it describes. Preserve day-only market dates and year/month-only plan dates at their supplied precision. Every as-of read excludes later effective observations. A null is unknown. Zero denotes a measured or explicitly derived zero.

## The journal, worked through

An ordinary account-feed table already answers “What did my card issuer report?” It needs extra conventions to answer “What did I spend?” because two rows can describe one payment and one row can cover three different purposes. Adopt double-entry throughout the booked USD journal. Every entry, including one generated by an agent, must balance. Commands such as recording a purchase, splitting a receipt or matching a card payment supply all postings through the same writer. A user can describe those actions in ordinary financial language.

Track the extent of the book separately. A first-day brokerage statement can establish an opening position of ten shares. The trade date and price originally paid remain unknown. A later quote can change their estimated value without suggesting a trade. A future investment ledger could carry opening inventory and book subsequent trades and revaluations under explicit policies. V1 can report the observed holding and the price used today, with that limited history visible to the agent.

Only money movements enter the journal. A known posted movement can enter as soon as moneyfile can identify its account, amount and date. When the other side is unclear, book it to `unresolved` and expose it for review. A known expense with an unknown category can go to “Uncategorized expense”. The first may still turn out to be a transfer. The second is already spending. An opening statement balance can anchor a running balance without inventing any prior transactions.

| Evidence | Postings in dollars | What the agent can say |
|---|---|---|
| $120 card receipt, $80 home supplies and $40 business tools | Card −120, Supplies +80 household, Tools +40 studio | Household spending rose $80 and studio spending rose $40. The receipt and card feed support one purchase. |
| $20 refund for the supplies | Card +20, Supplies −20 household | Household net spending across the two events is $60. |
| Checking pays the card $100 on Nov 30. The card credits it on Dec 1. | Nov 30 checking −100, in transit +100. Dec 1 in transit −100, card +100. | One transfer, zero spending, both statement dates preserved. On Nov 30 the known money in transit is $100. |
| A $1,500 loan debit with no allocation | Checking −1,500, unresolved +1,500 | Cash fell $1,500. The principal reduction is unknown. |
| The lender later confirms $1,100 principal, $350 interest, $50 fee | New version of the same payment. Checking −1,500, loan +1,100, interest +350, fees +50. | Cash outflow is $1,500. Debt fell $1,100. Spending is $400. An escrow deposit, if identified, has its own asset posting. |
| Broker reports 2.5 shares. User earmarks $500 for a roof. | Neither observation generates a posting. | Both facts persist. Neither establishes a purchase, a transfer or an expense. |

Each booked entry balances to zero **on each effective day**. Keep the in-transit balance until the second leg settles. Use a known external transfer only when evidence establishes the destination is outside the tracked accounts. A checking debit on its own can stay unresolved. The database checks balance when the writer inserts the entry header after its lines inside one SQLite transaction. The latest version supplies the public register. A correction appends a whole replacement version, and a void appends an empty version. A refund is a new event on its own day.

This borrows Ledger's split postings and independently asserted balances. A zero sum catches a missing leg. A statement comparison catches a perfectly balanced purchase that got imported twice. The user should be able to say “I paid the card from checking” and let the command construct the entry. [Ledger balance verification](https://ledger-cli.org/doc/ledger3.html#Balance-verification)

### Import, matching and reconciliation

1. **Identify the source.** A connector emits the same intake shape as a file or a manual assertion. Keep original identifiers, provider date, currency, amount, status and useful merchant/receipt fields in whitelisted evidence. A future attachment could carry a content digest and row locator. A key identifies a logical record within its stream and kind. Compare the latest payload before assigning the next version.
2. **Resolve identity before counting.** Same source key and same content is a no-op. A changed amount or status creates new evidence. A pending authorization stays outside posted totals. Retire a missing pending record only after a complete refresh of a feed that includes pending items. A replacement with a new key needs an explicit provider link or a reviewed match. A similar amount, day and payee cannot distinguish two legitimate purchases.
3. **Combine independent evidence.** An Amex workbook and QFX can corroborate the same account activity when the namespaced reference, date and amount agree. Link both to the same journal leg. Conflicting data for a previously imported file ID stops the import. An ambiguous overlap is held for review. Use one primary activity feed per account. Keep secondary rows while overlap is unresolved. A newly arrived primary row on a date alone cannot displace every file record on that date. For ID-less CSVs the importer counts occurrences within each export. It relies on complete days when identical rows have no distinguishing fields.
4. **Record the decision.** Each posted source movement has at most one active account-leg assignment. Evidence for a receipt or a decision can support several splits. Mark a disposition to book, link, hold, retire, or reject a suggested match. Re-evaluate on a new source revision. A confirmed transfer can merge two previously booked one-sided events in one commit. Keep one transaction ID, void the other and record the evidence-to-survivor links so an old reference can explain the merge.
5. **Check the statement.** On the same posted basis, signed opening balance plus booked account movements through the inclusive end day must equal signed closing balance. Check transaction membership when the statement supplies IDs. A feed request, an available balance and a few scattered records each provide weaker evidence. Mark confirmed coverage only for finished, witnessed days. Invalidate or recompute affected reconciliation and coverage claims when an entry or source revision changes.

Coverage, reconciliation and classification answer different questions. A bank may deliver every November row while the $9 check is still unexplained. A statement may also balance while a $20 refund is assigned to the wrong category. Report those conditions independently. An unresolved overlap that could change the reported activity also qualifies the subtotal, even if a source delivered a complete period.

Store connector progress in the same atomic commit as its evidence, postings and coverage. A failed last page leaves the previous successful cursor and coverage intact. The change record identifies the sync and its evidence can carry the per-stream cursor or requested window. Empty complete periods need evidence too. To answer a household spending question, include every relevant transaction account open during the period, even a business card that sometimes pays household expenses. Return missing account/date intervals and the amounts still awaiting classification. A gap suppresses a definitive period comparison.

### Reconcile an account automatically

Run the same deterministic check after a successful sync or statement import, and on demand through `moneyfile reconcile --json`. The standalone command reads local evidence. An agent can use an already authorized sync to fetch missing pages or a newly issued statement, then rerun the check. Mercury's existing importer demonstrates both opening-to-closing arithmetic and statement ID matching. [Mercury importer](mercury.mjs)

For each closed account period return the account, period, book revision, source references, expected and reported closing balances, signed difference, and the checks performed. Opening and closing amounts must come from the institution or an independently recorded statement on the same basis and cutoff. Compare the statement's complete roster against the canonical account legs when comparable identifiers or unambiguous line details are available. Check multiplicity and compare individual amounts when supplied. Missing and unexpected entries can cancel each other out in the dollar total.

| Result | What the agent does |
|---|---|
| `reconciled` | The closing balance agrees and every statement movement is accounted for, including an explicitly empty roster. Record or report the success quietly. |
| `balance_agrees` | Comparable opening and closing balances tie. Item-level agreement is unconfirmed. Preserve that distinction in the report. |
| `awaiting_evidence` | The period is open, the statement is unavailable, or the balance basis or cutoff is unsuitable. Retry when new evidence arrives. |
| `discrepancy` | Show the difference or unmatched items. Recheck dates, pagination, duplicates and corrected source records. Rerun after an evidence-backed repair. Surface a focused question if a material ambiguity persists and the user can resolve it. |

An uncategorized payment can reconcile to the cent. Classification questions can wait until the user asks a question whose answer depends on them. Pending authorizations and optional advance notes about checks or deposits stay outside the posted check until settlement. Most users can skip advance entry entirely. An unexplained difference stays visible until evidence explains it. An automatic balancing adjustment would erase the very signal this command exists to detect.

### Receipts and optional line items

A posted purchase works with zero receipt lines. Structured exports, manual entry and future OCR can all supply the same item evidence. For example, a $54 charge can be explained by $30 of groceries, $20 of supplies and $4 of tax. Keep those components and their source references. An item split can replace the whole-purchase classification once the allocated amounts, including tax, tips and discounts, account for the settled amount. If OCR reads $40 of supplies, the $20 discrepancy belongs to receipt review. The account can still reconcile and spending still includes the single $54 charge.

When receipt upload ships, give the original image or PDF a local attachment ID and content digest. Include retained originals in the portable backup. A digest deduplicates identical files. Identifying the purchase requires matching evidence of its own. Link each extraction version and its item candidates back to the original, with page or region when available. Reprocessing can improve a reading while preserving a user's correction. A receipt may arrive before the feed, or cover several tenders. Keep it as evidence until amounts can be attributed to the relevant payments. Upload and OCR can be added behind this contract.

### How the user teaches the system

“These two items were studio tools” writes a scoped correction with receipt evidence. “Whenever this export has my studio tag, use the studio scope” previews a rule with the source, exact tag, action, effective day, match count and examples. The user can save just the correction. A rule may set category, scope or both. Rules retain their versions and match all supplied conditions. Payee matching trims whitespace and compares normalized lowercase names. Preserve the source tag in evidence.

Resolve each field independently. An explicit user decision wins, then the highest-priority applicable enabled rule, then a documented adapter default. Equal-priority rules with incompatible actions yield review. A null scope keeps a classified expense outside household and business subtotals until its purpose is known. Persist the justification for the selected values. Preserve user decisions across resync and rename. If the source amount changes under a fixed receipt split, keep the old decision as evidence and place the corrected movement in review once. A new rule defaults to prospective use. Updating earlier periods requires a preview of affected IDs and totals followed by an explicit apply. Rules can classify a movement. Inferring a second account or merging two payments requires matching evidence.

### Holdings, valuations, loans and plans

- **Balances and net worth.** Choose one dated value per real account. For cash, use the posted balance or roll a dated opening anchor forward through complete activity. Keep available balances separately labeled. For loans use signed outstanding principal. For investments use a dated whole-account value, or value its positions plus cash. An account total already includes its holdings. Show the date, method and included accounts, add verified in-transit assets when deriving net worth, and expose missing or stale inputs. A movement sum without a starting balance cannot establish an absolute balance.
- **Positions and prices.** An instrument ID survives ticker changes. Provider IDs, exchange-qualified symbols and crypto IDs are aliases. Within a declared universe such as equities, a complete snapshot replaces the prior inventory. A partial snapshot updates only named positions. A reported zero closes that side of a position. Use an eligible price at or before the valuation cutoff, signed units for shorts, and round the combined account value once. A position with missing units, price or required contract multiplier yields an incomplete valuation. Quote refresh records provider, instrument, currency, source time, receipt time and price basis. Reuse stale observations with their age and a labeled status. Call a price live only when the source establishes that basis. A house or car can later use a unit quantity of one and a dated appraisal. [Ledger commodity price histories](https://ledger-cli.org/doc/ledger3.html#Commodity-price-histories)
- **Loans.** Reconstruct terms field by field by effective day and then change order. A newly reported interest rate cannot redate last month's principal. Evidence revision can retract an incorrect term. The monthly fixed-rate calculator takes original principal, nominal annual percent, monthly principal-and-interest payment and payment count. It returns remaining principal, assumptions, rounding policy and calculator version. A 0% $1,000 loan after two $100 payments estimates $800. Missing payment count yields a named missing input. Extra payments, escrow-inclusive payments and unsupported accrual conventions need different inputs. The output is an estimate and never becomes a lender observation through a report read.
- **Goals and forecasts.** A savings goal can start with a name. A roof expected to cost $12,000 in 2028, with $4,000 already set aside, is one expected-expense plan with an $8,000 funding gap. The $4,000 is dated and may sit in an existing savings account. The gross forecast remains $12,000, actual spending stays at zero, and liquid assets keep their recorded balance. A goal such as “maintain an emergency fund” has a funding gap but no forecast expense. Preserve year-only timing as a year bucket. Linking a completed plan to its eventual payment is future work. A plan's saved total is self-reported. V1 cannot establish that two plans have exclusive claims on the same dollars.

## Agent access

A local agent can invoke the same CLI as a person. A hosted chat needs an authorized tool on the machine holding the book. It can request a spending summary, follow its `explain_ref` to the contributing lines and follow a line reference to source evidence. A report reference includes the book revision. A later write makes that reference stale.

Use `moneyfile describe --json` to discover commands. Interactive bank setup runs in a terminal. In JSON mode a failed command writes `code` and `error` to stderr and exits nonzero. Most failures use `command_error`. Proposal and report errors also distinguish `invalid_proposal`, `stale_preview` and `revision_unavailable`. The [CLI guide](README.md) covers the commands, and the [synthetic example](fixtures/README.md) gives an agent a question with a checkable answer.

### Write and verification boundaries

Use `BEGIN IMMEDIATE` for a canonical change. Recheck the proposal digest and expected revision inside the transaction. A stale proposal returns `stale_preview`. A repeated request key with the same digest returns the original receipt, even if the book has since advanced. Reuse with a different digest is an error. Source-level deduplication still applies across different request keys. Read-only previews may return a self-contained token and should leave the book unchanged. A scheduled sync can apply its connector's deterministic policy and send ambiguities to review.

The schema enforces foreign keys, posting target shape, version order and balanced immutable entries. The journal writer applies source precedence and classification rules. The `verify` command checks SQLite integrity, foreign keys, per-day posting sums, source amounts and account assignments, posting dates, category cycles and statement discrepancies. It also reports how many file rows await review. [Verification queries](book/checks.mjs)

Keep one authoritative SQL migration sequence, a command registry that also supplies `describe`, and domain modules for intake, journal, positions, planning and reports. Adapters translate source records into the common intake shape. Only the journal writer posts movements. Spending and comparison reports use a single read snapshot. The CLI exposes those operations to any agent that can run a local command. This gives an agent a short path from a wrong number to the query, the fixture and the rule that produced it.

The pstack statechart skill checks explicit transition systems and invariants. Its verification skill exercises the actual user surface and captures observable effects. For moneyfile, start with executable SQLite examples and real CLI journeys against synthetic books. The most valuable sequences are retry after a partial fetch, reimport after a user correction, and apply after another agent has written to the book. [pstack statechart](https://github.com/cursor/plugins/blob/main/pstack/skills/statechart/SKILL.md) · [pstack verification](https://github.com/cursor/plugins/blob/main/pstack/skills/create-verification-skill/SKILL.md)

## Verification

Run `npm test` for the schema, adapters and real CLI regression suite. The synthetic two-month fixture exercises mixed-purpose receipts, card payments, a refund, incomplete classifications and both household and business spending. The CLI tests also exercise competing writers, replay, source corrections, statements with offsetting discrepancies, historical valuation and backups. The same fixture can be given to any shell-capable agent to check whether it can find the totals, merchant changes and uncertainty using only the CLI. [Fixture and expected results](fixtures/README.md)

V1 covers single-book USD finances, observed investment positions, one-off expense forecasts and monthly fixed-rate amortization. Fractional ownership, trading lots, automatic FX and recurring scenarios need further evidence and rules.
