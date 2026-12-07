import { reconcile } from "./book/checks.mjs";
import { recordActivity, rebuildActivity } from "./book/journal.mjs";
import { existsSync } from "node:fs";
import { storeBrokerage } from "./brokerage.mjs";
import { ledgerFile, readLedger, change, evidence, source, upsertAccount } from "./book/store.mjs";
export { ledgerFile, openLedger } from "./book/store.mjs";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function lastFileImport(db) {
  return db.prepare("SELECT max(recorded_at) AS last_import FROM changes WHERE operation='import'").get()
    .last_import;
}

export function transactionAccounts(path = ledgerFile) {
  if (!existsSync(path)) return null;
  const db = readLedger(path);
  try {
    const state = db.prepare("SELECT last_sync FROM sync_state").get();
    const imported = lastFileImport(db);
    if (!state.last_sync && !imported) return null;
    const accounts = db
      .prepare(
        `
      SELECT a.id,a.name,
        CASE WHEN a.kind='credit_card' THEN -b.amount_minor ELSE b.amount_minor END AS balance_cents,
        b.as_of AS observed_at,s.connection_id AS source,
        (SELECT count(*) FROM current_activity t WHERE t.account_id=a.id AND t.status IN ('pending','posted')
          AND coalesce(t.import_decision,'include')='include') AS count
      FROM accounts a JOIN sources s ON s.account_id=a.id AND s.primary_activity=1
      LEFT JOIN balance_observations b ON b.evidence_id=(
        SELECT d.evidence_id FROM balance_observations d JOIN latest_evidence e ON e.id=d.evidence_id
        WHERE d.account_id=a.id AND d.basis='posted' ORDER BY d.as_of DESC,e.change_id DESC LIMIT 1)
      ORDER BY source,a.id`,
      )
      .all();
    return { accounts, lastSync: state.last_sync, lastImport: imported ?? null };
  } finally {
    db.close();
  }
}

export function syncedAccountSummary(path = ledgerFile) {
  return transactionAccountsText(transactionAccounts(path));
}

export function transactionAccountsText(result) {
  if (!result) return null;
  const { accounts, lastSync, lastImport } = result;
  const sources = [...new Set(accounts.map((a) => a.source))];
  const display = sources.map((s) => (s === "simplefin" ? "SimpleFIN" : s[0].toUpperCase() + s.slice(1)));
  return [
    (lastImport ? "Transaction sources · " : "Synced from ") + display.join(", "),
    ...(lastSync ? ["Last sync " + new Date(lastSync).toLocaleString()] : []),
    ...(lastImport ? ["Last file import " + new Date(lastImport).toLocaleString()] : []),
    ...accounts.map((a) => {
      const balance =
        a.balance_cents == null
          ? ""
          : " · " +
            usd.format(a.balance_cents / 100) +
            " balance as of " +
            new Date(a.observed_at).toLocaleString();
      return a.name + balance + " · " + a.count + " transactions";
    }),
  ].join("\n");
}

export const pacificDay = (date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

export function syncWindow(db, now) {
  const state = db.prepare("SELECT * FROM sync_state").get();
  const end = pacificDay(now);
  const start = new Date(end + "T12:00:00Z");
  const coverage = db
    .prepare(
      `SELECT s.external_key AS external_id, min(c.start_day) AS start, max(c.fetched_at) AS latest
    FROM current_coverage c JOIN sources s ON s.account_id=c.account_id
    WHERE s.connection_id='robinhood' AND s.primary_activity=1 GROUP BY s.external_key`,
    )
    .all();
  const lastFetch = coverage
    .map((row) => row.latest)
    .sort()
    .at(-1);
  start.setUTCDate(start.getUTCDate() - (lastFetch ? 29 : 89));
  const oldest = db
    .prepare("SELECT min(observed_day) AS day FROM current_activity WHERE status='pending'")
    .get();
  const days = [start.toISOString().slice(0, 10), oldest.day];
  if (lastFetch) days.push(pacificDay(new Date(lastFetch)));
  const startDay = days.filter(Boolean).sort()[0];
  return {
    start: startDay,
    end,
    revision: state.revision,
    coveredIds: new Set(coverage.map((row) => row.external_id)),
    historyStart: [startDay, ...coverage.map((row) => row.start)].sort()[0],
  };
}

export function cents(amount) {
  if (typeof amount !== "string" || !/^-?\d+(\.\d{1,2})?$/.test(amount))
    throw new Error("Feed returned an invalid USD amount.");
  const [whole, fraction = ""] = amount.replace(/^-/, "").split(".");
  const value = Number(whole + fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(value)) throw new Error("USD amount exceeds supported precision.");
  return amount.startsWith("-") ? -value : value;
}

export function recordCoverage(db, mutation, stream, id, start, end, fetchedAt) {
  const record = evidence(db, mutation, stream, "coverage", JSON.stringify([start, end]), {
    start,
    end,
    fetched_at: fetchedAt,
  });
  if (record.added)
    db.prepare("INSERT INTO coverage VALUES (?,?,?,?,'complete_feed')").run(record.id, id, start, end);
}

export function recordDeposit(db, mutation, stream, account, kind, day, asOf, value) {
  const existing = db
    .prepare(
      "SELECT b.as_of AS observed_at FROM balance_observations b JOIN latest_evidence e ON e.id=b.evidence_id WHERE b.account_id=? AND b.basis='posted' AND e.record_key=?",
    )
    .get(account, day);
  if (existing && existing.observed_at > asOf) return;
  const record = evidence(db, mutation, stream, "deposit_balance", day, {
    day,
    as_of: asOf,
    amount_cents: value,
  });
  if (record.added)
    db.prepare("INSERT INTO balance_observations VALUES (?,?,'posted',?,?,NULL)").run(
      record.id,
      account,
      asOf,
      kind === "credit_card" ? -value : value,
    );
}

export function saveSnapshot(db, window, accounts, verifyAccount, brokerage) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT revision FROM sync_state").get().revision !== window.revision)
      throw new Error("Another sync finished first. Retry this sync.");
    const mutation = change(db, "sync");
    const fetchedAt = window.fetchedAt ?? mutation.time;
    const report = [];
    for (const a of accounts) {
      const provider = a.source ?? "robinhood",
        external = a.externalId ?? a.id.replace(/^checking:/, "");
      const mapped = db
        .prepare("SELECT * FROM sources WHERE connection_id=? AND external_key=?")
        .get(provider, external);
      if (mapped && !mapped.primary_activity) throw new Error("This feed is secondary for this account.");
      const id = mapped?.account_id ?? a.id,
        kind = a.kind ?? (id === "gold-card" ? "credit_card" : "checking");
      upsertAccount(db, {
        id,
        name: a.name,
        scope: a.scope ?? "household",
        owner: a.owner ?? "Household",
        kind,
        statementZone: provider === "mercury" ? "UTC" : "America/Los_Angeles",
      });
      const stream = source(db, provider, external, id, true);
      if (a.currentBalance != null)
        recordDeposit(
          db,
          mutation,
          stream,
          id,
          kind,
          pacificDay(new Date(a.observedAt)),
          a.observedAt,
          cents(a.currentBalance),
        );
      const start = a.startDay ?? window.start;
      let added = 0,
        updated = 0,
        removed = 0;
      for (const [key, r] of a.rows) {
        const day = r.statementDay ?? pacificDay(new Date(r.date));
        if (day < start || day > window.end) throw new Error("Transaction outside requested window.");
        const status = recordActivity(db, mutation, stream, id, key, {
          day,
          occurred_at: r.date,
          status: r.status,
          type: r.type,
          amount_cents: cents(r.amount),
          merchant: r.merchant ?? null,
          description: r.description ?? null,
        });
        if (status === "added") added++;
        if (status === "updated") updated++;
      }
      if (!a.postedOnly && a.confirmedCoverage !== false) {
        const pending = db
          .prepare(
            `SELECT e.* FROM latest_evidence e JOIN activity_observations a ON a.evidence_id=e.id
          WHERE e.source_id=? AND a.status='pending' AND json_extract(e.payload,'$.day') BETWEEN ? AND ?`,
          )
          .all(stream, start, window.end);
        for (const row of pending)
          if (!a.rows.has(row.record_key)) {
            recordActivity(db, mutation, stream, id, row.record_key, {
              ...JSON.parse(row.payload),
              status: "WITHDRAWN",
            });
            removed++;
          }
      }
      // An authoritative complete period supersedes secondary imports for that
      // window. Sparse feeds can only establish a candidate overlap.
      const secondary = db
        .prepare(
          `SELECT e.* FROM latest_evidence e JOIN sources s ON s.id=e.source_id JOIN activity_observations o ON o.evidence_id=e.id
        WHERE s.account_id=? AND s.connection_id='file' AND s.id<>? AND o.status='posted' AND o.posted_day BETWEEN ? AND ?`,
        )
        .all(id, stream, start, window.end);
      for (const row of secondary) {
        const payload = JSON.parse(row.payload);
        const candidate = [...a.rows.values()].some(
          (r) =>
            r.status === "POSTED" &&
            (r.statementDay ?? pacificDay(new Date(r.date))) === payload.day &&
            cents(r.amount) === payload.amount_cents,
        );
        if (a.confirmedCoverage === false && !candidate) continue;
        if (
          db.prepare("INSERT OR IGNORE INTO import_holds VALUES (?,?,?)").run(row.id, id, "feed_replacement")
            .changes
        )
          rebuildActivity(db, mutation, id, row.record_key, row.id);
      }
      if (a.confirmedCoverage !== false)
        recordCoverage(db, mutation, stream, id, start, window.end, fetchedAt);
      verifyAccount?.(db, id, a, window, mutation, stream);
      report.push({ name: a.name, added, updated, removed });
    }
    if (brokerage) storeBrokerage(db, pacificDay(new Date(fetchedAt)), fetchedAt, brokerage, mutation);
    db.prepare("UPDATE sync_state SET revision=revision+1,last_sync=?").run(fetchedAt);
    db.prepare("UPDATE changes SET receipt=? WHERE id=?").run(
      JSON.stringify({ accounts: report, reconciliation: reconcile(db).accounts }),
      mutation.id,
    );
    db.exec("COMMIT");
    return report;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
