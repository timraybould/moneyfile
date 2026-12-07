import { evidence, localEvidence, source, stableId, upsertAccount } from "./store.mjs";

export function instrumentId(db, kind, key, name = key, namespace = kind) {
  const prior = db
    .prepare("SELECT instrument_id FROM instrument_identifiers WHERE namespace=? AND identifier=?")
    .get(namespace, key);
  if (prior) return prior.instrument_id;
  const id = stableId("instrument", namespace, key);
  db.prepare("INSERT INTO instruments VALUES (?,?,?,?)").run(id, name, key, kind);
  db.prepare("INSERT INTO instrument_identifiers VALUES (?,?,?)").run(namespace, key, id);
  return id;
}

export function recordManual(db, mutation, row) {
  const external = row.account.toLowerCase();
  const existing = db
    .prepare(
      `SELECT a.* FROM accounts a JOIN sources s ON s.account_id=a.id
    WHERE s.connection_id='manual_accounts' AND s.external_key=?`,
    )
    .get(external);
  if (existing && existing.subtype.toLowerCase() !== row.account_type.toLowerCase())
    throw new Error("An account with that name already has a different type.");
  const id = existing?.id ?? stableId("acct", "manual", external);
  const kind = /retire|ira|401|403|roth/i.test(row.account_type)
    ? "retirement"
    : /savings/i.test(row.account_type)
      ? "savings"
      : "other_asset";
  if (!existing) upsertAccount(db, { id, name: row.account, kind, subtype: row.account_type });
  const stream = source(db, "manual_accounts", external, id);
  const record = evidence(
    db,
    mutation,
    stream,
    "manual_observation",
    JSON.stringify([row.day, row.asset]),
    row,
  );
  if (!record.added) return;
  if (row.total_cents != null || row.cash_cents != null) {
    db.prepare("INSERT INTO balance_observations VALUES (?,?,?,?,?,?)").run(
      record.id,
      id,
      row.total_cents != null ? "account_total" : "cash_component",
      row.day,
      row.total_cents ?? row.cash_cents,
      row.apy ?? null,
    );
  } else {
    const crypto = row.asset.startsWith("crypto/"),
      key = crypto ? row.asset.slice(7) : row.asset;
    const instrument = instrumentId(db, crypto ? "crypto" : "equity", key);
    db.prepare("INSERT INTO position_sets VALUES (?,?,?,?,?,'partial')").run(
      record.id,
      record.id,
      id,
      row.day,
      instrument,
    );
    db.prepare("INSERT INTO positions VALUES (?,?,'long',?,?,?,?,?)").run(
      record.id,
      instrument,
      row.quantity,
      row.basis_cents ?? null,
      row.reported_price ?? null,
      row.nav_per_share ?? null,
      row.reinvest_dividends ?? null,
    );
  }
}

function roundedMinor(value) {
  if (!/^-?\d+(\.\d+)?$/.test(value)) throw new Error("Invalid decimal dollar amount.");
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  const cents =
    BigInt(whole) * 100n +
    BigInt(fraction.padEnd(2, "0").slice(0, 2)) +
    (Number(fraction[2] ?? 0) >= 5 ? 1n : 0n);
  const amount = Number(value.startsWith("-") ? -cents : cents);
  if (!Number.isSafeInteger(amount)) throw new Error("Amount exceeds supported precision.");
  return amount;
}

export function recordBrokerage(db, mutation, day, fetchedAt, accounts) {
  const keys = accounts.map((a) => a.key);
  if (new Set(keys).size !== keys.length) throw new Error("Duplicate brokerage account.");
  evidence(db, mutation, source(db, "robinhood", "brokerage roster"), "brokerage_roster", day, {
    day,
    fetched_at: fetchedAt,
    keys,
  });
  for (const a of accounts) {
    if (a.currency !== "USD") throw new Error("Unsupported brokerage currency.");
    const id = stableId("acct", "brokerage", a.key);
    upsertAccount(db, { id, name: a.name, kind: "brokerage", subtype: a.name.split(" · ")[1] ?? null });
    const stream = source(db, "robinhood", "brokerage/" + a.key, id);
    const record = evidence(db, mutation, stream, "brokerage_snapshot", day, { day, ...a });
    if (!record.added) continue;
    const balance = db.prepare("INSERT INTO balance_observations VALUES (?,?,?,?,?,NULL)");
    balance.run(record.id, id, "account_total", day, roundedMinor(a.total));
    balance.run(record.id, id, "cash_component", day, roundedMinor(a.cash));
    db.prepare("INSERT INTO position_sets VALUES (?,?,?,?,'broker_reported','full')").run(
      record.id,
      record.id,
      id,
      day,
    );
    for (const p of a.positions) {
      const instrument = instrumentId(db, p.kind, p.instrument, p.label);
      db.prepare("INSERT INTO positions VALUES (?,?,?,?,NULL,?,NULL,NULL)").run(
        record.id,
        instrument,
        p.side,
        p.quantity,
        p.average ?? null,
      );
    }
  }
}

export function recordPrice(db, mutation, kind, key, quote, fetched) {
  const provider = kind === "stock" ? "alpha_vantage" : "coingecko";
  const instrument = instrumentId(
    db,
    kind === "stock" ? "equity" : "crypto",
    key,
    key,
    kind === "stock" ? "equity" : "coingecko",
  );
  const record = evidence(
    db,
    mutation,
    source(db, provider, "prices"),
    "quote",
    JSON.stringify([key, quote.as_of]),
    { kind, key, ...quote, fetched },
  );
  if (record.added)
    db.prepare("INSERT INTO price_observations VALUES (?,?,?,'USD',?,?)").run(
      record.id,
      instrument,
      quote.price,
      quote.as_of,
      kind === "stock" ? "close" : "indicative",
    );
}

export function recordLoan(db, mutation, id, day, f) {
  const record = localEvidence(db, mutation, "loan_terms", JSON.stringify([id, mutation.id]), {
    id,
    day,
    fields: f,
  });
  if (record.added) {
    db.prepare("INSERT INTO loan_terms VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      record.id,
      id,
      day,
      f.originalPrincipal ?? null,
      f.rate ?? null,
      f.payment ?? null,
      f.frequency ?? null,
      f.paymentScope ?? null,
      f.startDate ?? null,
      f.scheduledPaymentsOnly == null ? null : Number(f.scheduledPaymentsOnly),
    );
    if (f.balance != null)
      db.prepare("INSERT INTO balance_observations VALUES (?,?,'principal',?,?,NULL)").run(
        record.id,
        id,
        day,
        -f.balance,
      );
  }
}

export function recordPlan(db, mutation, kind, name, day, fields) {
  const id = stableId("plan", kind, name.toLowerCase());
  db.prepare("INSERT OR IGNORE INTO plans VALUES (?,?)").run(
    id,
    kind === "goal" ? "savings_goal" : "expected_expense",
  );
  const record = localEvidence(db, mutation, "plan_update", JSON.stringify([id, mutation.id]), {
    id,
    kind,
    name,
    day,
    fields,
  });
  if (!record.added) return;
  const old = db
    .prepare(
      "SELECT * FROM plan_versions WHERE plan_id=? AND effective_day<=? ORDER BY effective_day DESC,version DESC LIMIT 1",
    )
    .get(id, day);
  const version = db
    .prepare("SELECT coalesce(max(version),0)+1 AS n FROM plan_versions WHERE plan_id=?")
    .get(id).n;
  db.prepare("INSERT INTO plan_versions VALUES (?,?,?,?,?,'household',?,?,'active',NULL)").run(
    id,
    version,
    record.id,
    day,
    name,
    fields.target ?? old?.target_minor ?? null,
    fields.due ?? old?.due_date ?? null,
  );
  if (fields.saved != null)
    db.prepare("INSERT INTO goal_savings VALUES (?,?,?,?)").run(record.id, id, day, fields.saved);
}
