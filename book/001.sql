-- moneyfile application schema, version 1. The caller owns the migration transaction.
CREATE TABLE book (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  book_id TEXT NOT NULL UNIQUE,
  currency TEXT NOT NULL CHECK (currency = 'USD'),
  reporting_zone TEXT NOT NULL
) STRICT;

-- A committed command is one revision of this local book.
CREATE TABLE changes (
  id INTEGER PRIMARY KEY,
  recorded_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_key TEXT UNIQUE,
  request_digest TEXT NOT NULL,
  receipt TEXT NOT NULL CHECK (json_valid(receipt))
) STRICT;
CREATE TABLE scopes (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('household','business'))
) STRICT;
CREATE TABLE accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_label TEXT,
  default_scope_id TEXT REFERENCES scopes,
  kind TEXT NOT NULL CHECK (kind IN
    ('checking','savings','cash','credit_card','loan','brokerage','retirement','wallet','property','other_asset','other_liability')),
  subtype TEXT, statement_zone TEXT, opened_day TEXT, closed_day TEXT,
  CHECK (closed_day IS NULL OR opened_day IS NULL OR opened_day <= closed_day)
) STRICT;
CREATE TABLE connections (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL
) STRICT;
-- One stable stream per source account or dataset within a connection.
CREATE TABLE sources (
  id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES connections,
  external_key TEXT NOT NULL, account_id TEXT REFERENCES accounts,
  primary_activity INTEGER NOT NULL DEFAULT 0 CHECK (primary_activity IN (0,1)),
  UNIQUE (connection_id, external_key), CHECK (primary_activity = 0 OR account_id IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX primary_feed ON sources(account_id) WHERE primary_activity = 1;
-- Each payload contains only whitelisted financial fields. A changed source
-- record gets another version. A manual assertion has its own source and key.
CREATE TABLE evidence (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources,
  kind TEXT NOT NULL, record_key TEXT NOT NULL, version INTEGER NOT NULL CHECK (version >= 1),
  change_id INTEGER NOT NULL REFERENCES changes, received_at TEXT NOT NULL, payload TEXT NOT NULL CHECK (json_valid(payload)),
  UNIQUE (source_id, kind, record_key, version)
) STRICT;
CREATE TRIGGER fixed_evidence BEFORE UPDATE ON evidence BEGIN SELECT raise(ABORT, 'append an evidence version'); END;
CREATE TRIGGER keep_evidence BEFORE DELETE ON evidence BEGIN SELECT raise(ABORT, 'append an evidence version'); END;
CREATE VIEW latest_evidence AS
  SELECT e.* FROM evidence e WHERE NOT EXISTS (
    SELECT 1 FROM evidence newer WHERE newer.source_id = e.source_id AND newer.kind = e.kind
      AND newer.record_key = e.record_key AND newer.version > e.version);

CREATE TABLE activity_observations (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence,
  status TEXT NOT NULL CHECK (status IN ('pending','posted','withdrawn')),
  occurred_at TEXT, posted_day TEXT, account_delta_minor INTEGER NOT NULL,
  payee TEXT, description TEXT, source_type TEXT,
  CHECK (status <> 'posted' OR posted_day IS NOT NULL)
) STRICT;
CREATE TABLE statements (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence, account_id TEXT NOT NULL REFERENCES accounts,
  start_day TEXT NOT NULL, end_day TEXT NOT NULL, opening_minor INTEGER NOT NULL,
  closing_minor INTEGER NOT NULL, CHECK (start_day <= end_day)
) STRICT;
-- The parent is a version of the receipt. Each item is independently citable,
-- including items that still fail to reconcile to the posted purchase.
CREATE TABLE receipt_lines (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence, receipt_id TEXT NOT NULL REFERENCES evidence,
  line_no INTEGER NOT NULL CHECK (line_no > 0), description TEXT NOT NULL, amount_minor INTEGER NOT NULL,
  UNIQUE (receipt_id, line_no)
) STRICT;
-- Intervals are inclusive, witnessed, complete days of posted activity.
CREATE TABLE coverage (
  evidence_id TEXT NOT NULL REFERENCES evidence, account_id TEXT NOT NULL REFERENCES accounts,
  start_day TEXT NOT NULL, end_day TEXT NOT NULL,
  basis TEXT NOT NULL CHECK (basis IN ('complete_feed','reconciled_statement')),
  PRIMARY KEY (evidence_id, account_id, start_day), CHECK (start_day <= end_day)
) STRICT;

CREATE TABLE categories (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('income','expense')), parent_id TEXT REFERENCES categories
) STRICT;
-- All non-null predicates are ANDed. Store exact, normalized values.
CREATE TABLE rule_versions (
  id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, version INTEGER NOT NULL CHECK (version >= 1),
  evidence_id TEXT NOT NULL REFERENCES evidence, enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  from_day TEXT NOT NULL, priority INTEGER NOT NULL,
  match_account_id TEXT REFERENCES accounts, match_source_id TEXT REFERENCES sources, match_payee TEXT, match_source_tag TEXT,
  category_id TEXT REFERENCES categories, scope_id TEXT REFERENCES scopes,
  CHECK (match_account_id IS NOT NULL OR match_payee IS NOT NULL OR match_source_tag IS NOT NULL),
  CHECK (category_id IS NOT NULL OR scope_id IS NOT NULL), UNIQUE (rule_id, version)
) STRICT;

CREATE TABLE transactions (id TEXT PRIMARY KEY) STRICT;
-- An entry is one complete interpretation of a transaction. Insert its lines
-- first and its header last in one DB transaction, then commit. A void is an
-- empty revision. Earlier versions and their evidence remain addressable.
CREATE TABLE journal_entries (
  id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL REFERENCES transactions,
  version INTEGER NOT NULL CHECK (version >= 1), change_id INTEGER NOT NULL REFERENCES changes,
  reason_id TEXT NOT NULL REFERENCES evidence, payee TEXT,
  state TEXT NOT NULL CHECK (state IN ('booked','void')), UNIQUE (transaction_id, version)
) STRICT;
CREATE TABLE postings (
  entry_id TEXT NOT NULL REFERENCES journal_entries DEFERRABLE INITIALLY DEFERRED,
  line_no INTEGER NOT NULL CHECK (line_no > 0), effective_day TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor <> 0),
  account_id TEXT REFERENCES accounts, category_id TEXT REFERENCES categories,
  system_role TEXT CHECK (system_role IN ('unresolved','transfer_in_transit','external_transfer','opening_equity')),
  scope_id TEXT REFERENCES scopes,
  PRIMARY KEY (entry_id, line_no),
  CHECK ((account_id IS NOT NULL) + (category_id IS NOT NULL) + (system_role IS NOT NULL) = 1)
) STRICT;
CREATE TABLE posting_evidence (
  entry_id TEXT NOT NULL, line_no INTEGER NOT NULL, evidence_id TEXT NOT NULL REFERENCES evidence,
  PRIMARY KEY (entry_id, line_no, evidence_id),
  FOREIGN KEY (entry_id, line_no) REFERENCES postings
) STRICT;
CREATE INDEX posting_evidence_by_record ON posting_evidence(evidence_id);
CREATE INDEX account_register ON postings(account_id, effective_day);
-- Scope and category can come from different rules or user corrections.
CREATE TABLE classification_decisions (
  entry_id TEXT NOT NULL, line_no INTEGER NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('category','scope')),
  origin TEXT NOT NULL CHECK (origin IN ('user','rule','adapter')),
  evidence_id TEXT NOT NULL REFERENCES evidence, rule_version_id TEXT REFERENCES rule_versions,
  PRIMARY KEY (entry_id, line_no, field), FOREIGN KEY (entry_id, line_no) REFERENCES postings,
  CHECK ((origin = 'rule') = (rule_version_id IS NOT NULL))
) STRICT;

CREATE TRIGGER validate_entry BEFORE INSERT ON journal_entries BEGIN
  SELECT CASE WHEN NEW.version <> 1 + coalesce((SELECT max(version) FROM journal_entries
    WHERE transaction_id = NEW.transaction_id), 0) THEN raise(ABORT, 'invalid entry version') END;
  SELECT CASE WHEN NEW.state = 'void' AND EXISTS (SELECT 1 FROM postings WHERE entry_id = NEW.id)
    THEN raise(ABORT, 'void must have no postings') END;
  SELECT CASE WHEN NEW.state = 'booked' AND (
    (SELECT count(*) FROM postings WHERE entry_id = NEW.id) < 2 OR
    EXISTS (SELECT 1 FROM postings WHERE entry_id = NEW.id GROUP BY effective_day HAVING sum(amount_minor) <> 0))
    THEN raise(ABORT, 'postings must balance on each effective day') END;
END;
CREATE TRIGGER closed_entry BEFORE INSERT ON postings
  WHEN EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id)
  BEGIN SELECT raise(ABORT, 'append a new entry version'); END;
CREATE TRIGGER fixed_line BEFORE UPDATE ON postings BEGIN SELECT raise(ABORT, 'append a new entry version'); END;
CREATE TRIGGER keep_line BEFORE DELETE ON postings BEGIN SELECT raise(ABORT, 'append a new entry version'); END;
CREATE TRIGGER fixed_entry BEFORE UPDATE ON journal_entries BEGIN SELECT raise(ABORT, 'append a new entry version'); END;
CREATE TRIGGER keep_entry BEFORE DELETE ON journal_entries BEGIN SELECT raise(ABORT, 'append a new entry version'); END;
CREATE VIEW current_entries AS
  SELECT e.* FROM journal_entries e WHERE e.state = 'booked' AND NOT EXISTS (
    SELECT 1 FROM journal_entries newer WHERE newer.transaction_id = e.transaction_id AND newer.version > e.version);
CREATE VIEW current_postings AS
  SELECT e.transaction_id, e.version, e.payee, p.* FROM current_entries e JOIN postings p ON p.entry_id = e.id;
CREATE VIEW spending_lines AS
  SELECT p.* FROM current_postings p JOIN categories c ON c.id = p.category_id WHERE c.kind = 'expense';

-- A review can precede booking. Retain dispositions such as a user's rejected
-- duplicate suggestion so the next agent doesn't ask the same question.
CREATE TABLE activity_decisions (
  id TEXT PRIMARY KEY, observation_id TEXT NOT NULL REFERENCES activity_observations,
  other_id TEXT REFERENCES activity_observations, transaction_id TEXT REFERENCES transactions,
  decision TEXT NOT NULL CHECK (decision IN ('book','link','hold','reject_match','retire')),
  reason_id TEXT NOT NULL REFERENCES evidence, change_id INTEGER NOT NULL REFERENCES changes,
  CHECK (decision NOT IN ('book','link') OR transaction_id IS NOT NULL),
  CHECK (decision <> 'reject_match' OR other_id IS NOT NULL)
) STRICT;

CREATE TABLE balance_observations (
  evidence_id TEXT NOT NULL REFERENCES evidence, account_id TEXT NOT NULL REFERENCES accounts,
  basis TEXT NOT NULL CHECK (basis IN ('posted','available','principal','cash_component','account_total')),
  as_of TEXT NOT NULL, amount_minor INTEGER NOT NULL, apy_percent TEXT,
  PRIMARY KEY (evidence_id, account_id, basis)
) STRICT;
CREATE TABLE instruments (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, symbol TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('equity','fund','option','crypto','property','vehicle','other'))
) STRICT;
CREATE TABLE instrument_identifiers (
  namespace TEXT NOT NULL, identifier TEXT NOT NULL, instrument_id TEXT NOT NULL REFERENCES instruments,
  PRIMARY KEY (namespace, identifier)
) STRICT;
CREATE TABLE position_sets (
  id TEXT PRIMARY KEY, evidence_id TEXT NOT NULL REFERENCES evidence, account_id TEXT NOT NULL REFERENCES accounts,
  as_of TEXT NOT NULL, universe TEXT NOT NULL, extent TEXT NOT NULL CHECK (extent IN ('full','partial'))
) STRICT;
CREATE TABLE positions (
  set_id TEXT NOT NULL REFERENCES position_sets, instrument_id TEXT NOT NULL REFERENCES instruments,
  side TEXT NOT NULL CHECK (side IN ('long','short')), quantity TEXT NOT NULL,
  basis_minor INTEGER, average_paid TEXT, reported_nav TEXT,
  reinvest_dividends INTEGER CHECK (reinvest_dividends IN (0,1)),
  PRIMARY KEY (set_id, instrument_id, side)
) STRICT;
CREATE TABLE price_observations (
  evidence_id TEXT NOT NULL REFERENCES evidence, instrument_id TEXT NOT NULL REFERENCES instruments,
  price TEXT NOT NULL, currency TEXT NOT NULL CHECK (currency = 'USD'), as_of TEXT NOT NULL,
  basis TEXT NOT NULL CHECK (basis IN ('live','delayed','close','indicative','appraisal','unknown')),
  PRIMARY KEY (evidence_id, instrument_id)
) STRICT;

-- Partial term updates. Only fields the source actually asserts are populated.
-- A dated balance uses balance_observations with basis 'principal'.
CREATE TABLE loan_terms (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence, account_id TEXT NOT NULL REFERENCES accounts,
  effective_day TEXT NOT NULL, original_minor INTEGER CHECK (original_minor >= 0),
  annual_rate_percent TEXT, scheduled_payment_minor INTEGER CHECK (scheduled_payment_minor >= 0),
  frequency TEXT, payment_scope TEXT, start_date TEXT, scheduled_only INTEGER CHECK (scheduled_only IN (0,1))
) STRICT;
CREATE TABLE plans (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('savings_goal','expected_expense'))
) STRICT;
-- Full intent at this revision. A single plan can carry a cost AND savings.
CREATE TABLE plan_versions (
  plan_id TEXT NOT NULL REFERENCES plans, version INTEGER NOT NULL CHECK (version >= 1),
  evidence_id TEXT NOT NULL REFERENCES evidence, effective_day TEXT NOT NULL, name TEXT NOT NULL,
  scope_id TEXT NOT NULL REFERENCES scopes, target_minor INTEGER CHECK (target_minor >= 0),
  due_date TEXT, status TEXT NOT NULL CHECK (status IN ('active','completed','cancelled')),
  actual_transaction_id TEXT REFERENCES transactions, PRIMARY KEY (plan_id, version)
) STRICT;
-- One reported TOTAL for a plan at a point in time. An earmark is a claim on
-- existing money. Per-account reservations can be added if allocation is needed.
CREATE TABLE goal_savings (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence, plan_id TEXT NOT NULL REFERENCES plans,
  as_of_day TEXT NOT NULL, saved_minor INTEGER NOT NULL CHECK (saved_minor >= 0)
) STRICT;
-- Connector progress and source evidence used by the journal.
CREATE TABLE sync_state (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, last_sync TEXT) STRICT;
CREATE TABLE crypto_quote_ids (symbol TEXT PRIMARY KEY,coin_id TEXT NOT NULL) STRICT;
CREATE TABLE statement_members (
  statement_id TEXT NOT NULL REFERENCES statements(evidence_id), record_key TEXT NOT NULL, amount_minor INTEGER,
  PRIMARY KEY(statement_id,record_key)
) STRICT;
CREATE TABLE posting_details (
  entry_id TEXT NOT NULL, line_no INTEGER NOT NULL, ref TEXT NOT NULL, receipt_line INTEGER,
  description TEXT, split_mismatch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(entry_id,line_no), FOREIGN KEY(entry_id,line_no) REFERENCES postings
) STRICT;
CREATE TABLE activity_links (
  account_id TEXT NOT NULL REFERENCES accounts, provider_id TEXT NOT NULL, transaction_id TEXT NOT NULL REFERENCES transactions,
  PRIMARY KEY(account_id,provider_id)
) STRICT;
CREATE INDEX linked_transactions ON activity_links(transaction_id);
CREATE VIEW quote_history AS SELECT json_extract(e.payload,'$.kind') AS kind,json_extract(e.payload,'$.key') AS instrument,
  p.price,p.as_of,json_extract(e.payload,'$.fetched') AS fetched FROM price_observations p JOIN latest_evidence e ON e.id=p.evidence_id;
CREATE TABLE import_holds (
  evidence_id TEXT PRIMARY KEY REFERENCES evidence,
  account_id TEXT NOT NULL REFERENCES accounts,
  reason TEXT NOT NULL
) STRICT;

CREATE TABLE hold_resolutions (
  evidence_id TEXT PRIMARY KEY REFERENCES import_holds, reason_id TEXT NOT NULL REFERENCES evidence,
  decision TEXT NOT NULL CHECK(decision IN ('include','duplicate')),
  transaction_id TEXT REFERENCES transactions
) STRICT;
CREATE VIEW open_import_holds AS SELECT h.*,e.record_key,json_extract(e.payload,'$.day') AS day,
  json_extract(e.payload,'$.amount_cents') AS source_minor,json_extract(e.payload,'$.description') AS description
  FROM import_holds h JOIN latest_evidence e ON e.id=h.evidence_id
  WHERE NOT EXISTS (SELECT 1 FROM hold_resolutions r WHERE r.evidence_id=h.evidence_id
    AND (r.decision='include' OR EXISTS (
      SELECT 1 FROM current_postings p JOIN posting_evidence pe USING(entry_id,line_no)
      WHERE p.account_id=h.account_id AND pe.evidence_id=h.evidence_id)));
CREATE INDEX evidence_lookup ON evidence(kind,record_key,version);
CREATE INDEX sources_by_account ON sources(account_id);
-- Latest source assertions include pending and withdrawn activity. A hold or
-- duplicate disposition keeps that observation outside booked totals.
CREATE VIEW current_activity AS
  SELECT o.*, s.account_id, e.source_id, s.connection_id, e.record_key,
    coalesce(o.posted_day,json_extract(e.payload,'$.day')) AS observed_day,
    json_extract(e.payload,'$.amount_cents') AS source_amount_minor,
    CASE WHEN h.evidence_id IS NOT NULL THEN coalesce(r.decision,'hold') END AS import_decision
  FROM activity_observations o JOIN latest_evidence e ON e.id=o.evidence_id
  JOIN sources s ON s.id=e.source_id LEFT JOIN import_holds h ON h.evidence_id=e.id
  LEFT JOIN hold_resolutions r ON r.evidence_id=e.id;
CREATE VIEW current_coverage AS
  SELECT c.*,json_extract(e.payload,'$.fetched_at') AS fetched_at
  FROM coverage c JOIN latest_evidence e ON e.id=c.evidence_id;

PRAGMA application_id=0x50494649;
PRAGMA user_version=1;
