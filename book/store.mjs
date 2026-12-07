import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const directory = join(homedir(), "Library", "Application Support", "moneyfile");
export const ledgerFile = process.env.MONEYFILE_LEDGER_PATH || join(directory, "book.sqlite");
const schema = readFileSync(new URL("./001.sql", import.meta.url), "utf8");

export const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const stableId = (kind, ...parts) => kind + "_" + digest(parts).slice(0, 32);
export const transactionId = (account, provider, line) =>
  digest(line == null ? [account, provider] : [account, provider, line]).slice(0, 24);
export const revision = (db) => db.prepare("SELECT coalesce(max(id),0) AS n FROM changes").get().n;

function requireBook(db) {
  if (
    db.prepare("PRAGMA application_id").get().application_id !== 0x50494649 ||
    db.prepare("PRAGMA user_version").get().user_version !== 1
  )
    throw new Error("Unsupported moneyfile book format.");
}

export function readLedger(path = ledgerFile) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    requireBook(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openLedger(path = ledgerFile) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE",
    );
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version === 0) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get())
        throw new Error("Expected an empty file for a new moneyfile book.");
      db.exec(schema);
      db.prepare("INSERT INTO book VALUES (1,?,'USD',?)").run(
        randomUUID(),
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      );
      db.exec(`INSERT INTO scopes VALUES ('household','Household','household'),('business','Business','business');
        INSERT INTO categories VALUES ('expense','Uncategorized expense','expense',NULL),('income','Income','income',NULL),
          ('loan_interest','Loan interest','expense',NULL),('loan_fees','Loan fees','expense',NULL);
        INSERT INTO sync_state VALUES (1,0,NULL)`);
    } else requireBook(db);
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function change(
  db,
  operation,
  actor = "adapter",
  requestKey = null,
  requestDigest = digest(operation),
) {
  const time = new Date().toISOString();
  const { lastInsertRowid } = db
    .prepare(
      "INSERT INTO changes(recorded_at,actor,operation,request_key,request_digest,receipt) VALUES (?,?,?,?,?,'{}')",
    )
    .run(time, actor, operation, requestKey, requestDigest);
  return { id: Number(lastInsertRowid), time };
}

export function source(db, provider, key, account = null, primary = false) {
  db.prepare("INSERT OR IGNORE INTO connections VALUES (?,?,?)").run(provider, provider, provider);
  const id = stableId("source", provider, key);
  const prior = db
    .prepare("SELECT * FROM sources WHERE connection_id=? AND external_key=?")
    .get(provider, key);
  if (prior) {
    if (prior.account_id !== account) throw new Error("Conflicting account identity for source.");
    return prior.id;
  }
  db.prepare("INSERT INTO sources VALUES (?,?,?,?,?)").run(id, provider, key, account, Number(primary));
  return id;
}

export function evidence(db, mutation, stream, kind, key, payload) {
  const json = JSON.stringify(payload);
  const prior = db
    .prepare(
      "SELECT * FROM evidence WHERE source_id=? AND kind=? AND record_key=? ORDER BY version DESC LIMIT 1",
    )
    .get(stream, kind, key);
  if (prior?.payload === json) return { id: prior.id, added: false };
  const version = (prior?.version ?? 0) + 1;
  const id = stableId("ev", stream, kind, key, version);
  db.prepare("INSERT INTO evidence VALUES (?,?,?,?,?,?,?,?)").run(
    id,
    stream,
    kind,
    key,
    version,
    mutation.id,
    mutation.time,
    json,
  );
  return { id, added: true };
}

export function upsertAccount(
  db,
  { id, name, owner, scope = "household", kind, subtype = null, statementZone = null },
) {
  db.prepare(
    `INSERT INTO accounts(id,name,owner_label,default_scope_id,kind,subtype,statement_zone) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,statement_zone=coalesce(excluded.statement_zone,accounts.statement_zone)`,
  ).run(id, name, owner ?? null, scope, kind, subtype, statementZone);
}

export function localEvidence(db, mutation, kind, key, payload) {
  return evidence(db, mutation, source(db, "manual", "assertions"), kind, key, payload);
}
