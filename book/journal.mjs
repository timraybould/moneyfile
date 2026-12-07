import { evidence, localEvidence, stableId, transactionId } from "./store.mjs";

export function defaultLabel(row) {
  if (row.kind === "credit_card") {
    if (["PURCHASE", "REFUND"].includes(row.type)) return row.scope;
    return row.type === "PAYMENT" ? "transfer" : "review";
  }
  if (["CREDIT_CARD_PAYMENT", "ROBINHOOD_TRANSFER"].includes(row.type)) return "transfer";
  if (row.type === "DEBIT_CARD") return row.scope;
  return "review";
}

export function seal(db, mutation, tx, reason, payee, postings) {
  db.prepare("INSERT OR IGNORE INTO transactions VALUES (?)").run(tx);
  const version = db
    .prepare("SELECT coalesce(max(version),0)+1 AS n FROM journal_entries WHERE transaction_id=?")
    .get(tx).n;
  const entry = stableId("entry", tx, version);
  const insert = db.prepare("INSERT INTO postings VALUES (?,?,?,?,?,?,?,?)");
  for (const [i, p] of postings.entries()) {
    const n = i + 1;
    insert.run(
      entry,
      n,
      p.day,
      p.amount,
      p.account ?? null,
      p.category ?? null,
      p.role ?? null,
      p.scope ?? null,
    );
    const supporting = p.account
      ? db
          .prepare(
            `SELECT r.evidence_id FROM hold_resolutions r JOIN import_holds h USING(evidence_id)
      JOIN activity_observations o ON o.evidence_id=h.evidence_id JOIN latest_evidence e ON e.id=o.evidence_id
      WHERE r.decision='duplicate' AND r.transaction_id=? AND h.account_id=? AND o.posted_day=? AND o.account_delta_minor=?`,
          )
          .all(tx, p.account, p.day, p.amount)
          .map((r) => r.evidence_id)
      : [];
    for (const id of new Set([...(p.evidence ?? [reason]), ...supporting]))
      db.prepare("INSERT INTO posting_evidence VALUES (?,?,?)").run(entry, n, id);
    for (const d of p.decisions ?? [])
      db.prepare("INSERT INTO classification_decisions VALUES (?,?,?,?,?,?)").run(
        entry,
        n,
        d.field,
        d.origin,
        d.evidence,
        d.rule ?? null,
      );
    if (p.ref)
      db.prepare("INSERT INTO posting_details VALUES (?,?,?,?,?,?)").run(
        entry,
        n,
        p.ref,
        p.line ?? null,
        p.description ?? null,
        Number(Boolean(p.mismatch)),
      );
  }
  db.prepare("INSERT INTO journal_entries VALUES (?,?,?,?,?,?,?)").run(
    entry,
    tx,
    version,
    mutation.id,
    reason,
    payee,
    postings.length ? "booked" : "void",
  );
  return entry;
}

function latestActivity(db, account, key) {
  return db
    .prepare(
      `SELECT e.*,s.account_id,a.kind AS account_kind,a.default_scope_id AS scope
    FROM latest_evidence e JOIN sources s ON s.id=e.source_id JOIN accounts a ON a.id=s.account_id
    WHERE s.account_id=? AND e.kind='activity' AND e.record_key=?`,
    )
    .get(account, key);
}

function userDecision(db, kind, key) {
  const row = db
    .prepare("SELECT id,payload FROM latest_evidence WHERE kind=? AND record_key=?")
    .get(kind, key);
  return row && { id: row.id, ...JSON.parse(row.payload) };
}
export function rememberLabel(db, mutation, account, key, label, line = null, category) {
  const ref = transactionId(account, key, line);
  const previous = userDecision(db, line == null ? "spending_label" : "line_label", ref);
  return localEvidence(db, mutation, line == null ? "spending_label" : "line_label", ref, {
    account_id: account,
    provider_id: key,
    line_no: line,
    label: label ?? previous?.label ?? null,
    category_id: category ?? previous?.category_id ?? null,
  });
}

function applicableRules(db, row, details, mutationId) {
  const tags = (details?.annotations ?? []).flat();
  return db
    .prepare(
      `SELECT r.* FROM rule_versions r JOIN evidence e ON e.id=r.evidence_id
    WHERE e.change_id<=? AND NOT EXISTS (SELECT 1 FROM rule_versions n JOIN evidence ne ON ne.id=n.evidence_id
      WHERE n.rule_id=r.rule_id AND n.version>r.version AND ne.change_id<=?)
    AND r.enabled AND r.from_day<=? AND (r.match_account_id IS NULL OR r.match_account_id=?)
    AND (r.match_source_id IS NULL OR r.match_source_id=?) AND (r.match_payee IS NULL OR r.match_payee=?)
    ORDER BY r.priority DESC,r.id`,
    )
    .all(
      mutationId,
      mutationId,
      row.day,
      row.account,
      row.source,
      row.payee.normalize("NFC").trim().toLowerCase(),
    )
    .filter((r) => r.match_source_tag == null || tags.includes(r.match_source_tag));
}

function appliedRule(rules, field) {
  const matching = rules.filter((r) => r[field] != null);
  if (!matching.length) return {};
  const first = matching[0];
  const conflict = matching.some((r) => r.priority === first.priority && r[field] !== first[field]);
  return conflict
    ? { conflict: true }
    : { value: first[field], decision: { origin: "rule", rule: first.id, evidence: first.evidence_id } };
}

// Use the account's effective posting date on each side, including transfers
// clearing across statement months. Never invent the destination or amount.
function transferLegs(db, links) {
  return links.map((link) => {
    const record = latestActivity(db, link.account_id, link.provider_id);
    const row = JSON.parse(record.payload);
    const amount = record.account_kind === "credit_card" ? -row.amount_cents : row.amount_cents;
    return { account: link.account_id, day: row.day, status: row.status, amount, evidence: [record.id] };
  });
}
function balancedTransfer(legs) {
  return (
    legs.length === 2 &&
    legs.every((l) => l.status === "POSTED" && l.amount !== 0) &&
    legs[0].amount === -legs[1].amount
  );
}
function bookTransfer(db, mutation, tx, reason, legs) {
  const postings = [...legs];
  if (legs[0].day !== legs[1].day)
    for (const l of legs)
      postings.push({
        day: l.day,
        role: "transfer_in_transit",
        amount: -l.amount,
        evidence: l.evidence,
      });
  seal(db, mutation, tx, reason, "Internal transfer", postings);
}
export function linkTransfer(db, m, sides) {
  if (sides.length !== 2 || sides[0].account_id === sides[1].account_id)
    throw new Error("Choose postings from two different accounts.");
  const legs = transferLegs(db, sides);
  if (!balancedTransfer(legs)) throw new Error("Transfer amounts differ or a side is unposted.");
  const tx = sides[0].transaction_id;
  const reason = localEvidence(db, m, "transfer_match", tx, {
    transactions: sides.map((s) => s.transaction_id),
  });
  bookTransfer(db, m, tx, reason.id, legs);
  seal(db, m, sides[1].transaction_id, reason.id, "Merged transfer", []);
  db.prepare("UPDATE activity_links SET transaction_id=? WHERE transaction_id=?").run(
    tx,
    sides[1].transaction_id,
  );
  for (const leg of legs)
    db.prepare("INSERT INTO activity_decisions VALUES (?,?,NULL,?,'link',?,?)").run(
      stableId("link", reason.id, leg.account),
      leg.evidence[0],
      tx,
      reason.id,
      m.id,
    );
  return { transaction_id: tx, linked: sides.map((s) => s.provider_id) };
}

export function rebuildActivity(db, mutation, account, key, reason, ruleCutoff) {
  const record = latestActivity(db, account, key);
  if (!record) throw new Error("Missing source activity.");
  const tx = transactionId(account, key);
  const row = JSON.parse(record.payload);
  const link = db
    .prepare("SELECT transaction_id FROM activity_links WHERE account_id=? AND provider_id=?")
    .get(account, key);
  if (link) {
    const members = db
      .prepare("SELECT * FROM activity_links WHERE transaction_id=? ORDER BY account_id")
      .all(link.transaction_id);
    if (members.length === 2) {
      const legs = transferLegs(db, members);
      if (balancedTransfer(legs)) return bookTransfer(db, mutation, link.transaction_id, reason, legs);
      // A correction can invalidate a previously confirmed match. Restore each
      // observed side once and let the discrepancy return to review.
      for (const member of members)
        db.prepare("UPDATE activity_links SET transaction_id=? WHERE account_id=? AND provider_id=?").run(
          transactionId(member.account_id, member.provider_id),
          member.account_id,
          member.provider_id,
        );
      for (const member of members)
        rebuildActivity(db, mutation, member.account_id, member.provider_id, reason);
      return;
    }
  }
  const current = db.prepare("SELECT * FROM current_entries WHERE transaction_id=?").get(tx);
  const held = db
    .prepare(
      `SELECT 1 FROM import_holds h LEFT JOIN hold_resolutions r USING(evidence_id)
    WHERE h.evidence_id=? AND coalesce(r.decision,'hold')<>'include'`,
    )
    .get(record.id);
  if (held || row.status !== "POSTED" || row.amount_cents === 0) {
    if (current) seal(db, mutation, tx, reason, current.payee, []);
    return;
  }
  const details = db
    .prepare("SELECT id,payload FROM latest_evidence WHERE kind='amex_details' AND record_key=?")
    .get(tx);
  const amex = details && JSON.parse(details.payload).details;
  const payee = row.merchant || amex?.description || row.description || row.type;
  const amount = record.account_kind === "credit_card" ? row.amount_cents : -row.amount_cents;
  const whole = userDecision(db, "spending_label", tx);
  const lines = db
    .prepare(
      `SELECT r.*,e.record_key FROM receipt_lines r JOIN latest_evidence e ON e.id=r.evidence_id
    JOIN latest_evidence p ON p.id=r.receipt_id WHERE p.kind='receipt' AND p.record_key=? ORDER BY r.line_no`,
    )
    .all(tx);
  const annotated = lines.map((l) => ({
    ...l,
    decision: userDecision(db, "line_label", transactionId(account, key, l.line_no)),
  }));
  const allocated = annotated.some((l) => l.decision);
  const loan = userDecision(db, "loan_allocation", tx);
  const loanTotal = loan && loan.principal + loan.interest + loan.fee;
  const mismatch = loan
    ? amount !== loanTotal
    : allocated && annotated.reduce((n, l) => n + BigInt(l.amount_minor), 0n) !== BigInt(amount);
  const pieces =
    loan && !mismatch
      ? [
          {
            amount: loan.interest,
            label: loan.scope,
            category: "loan_interest",
            evidence: loan.id,
            line: 1,
            description: "Loan interest",
          },
          {
            amount: loan.fee,
            label: loan.scope,
            category: "loan_fees",
            evidence: loan.id,
            line: 2,
            description: "Loan fees",
          },
        ]
      : allocated && !mismatch
        ? annotated.map((l) => ({
            amount: l.amount_minor,
            line: l.line_no,
            description: l.description,
            evidence: l.evidence_id,
            decision: l.decision,
            label: l.decision?.label ?? "review",
          }))
        : [
            {
              amount,
              decision: mismatch ? null : whole,
              label: mismatch
                ? "review"
                : (whole?.label ??
                  defaultLabel({ kind: record.account_kind, type: row.type, scope: record.scope })),
            },
          ];
  const postings = [{ day: row.day, amount: -amount, account, evidence: [record.id] }];
  if (loan && !mismatch && loan.principal)
    postings.push({ day: row.day, amount: loan.principal, account: loan.loan_id, evidence: [loan.id] });
  const firstChange = db
    .prepare(
      "SELECT coalesce(max(CASE WHEN e.kind='rule' THEN j.change_id END),min(j.change_id)) AS id FROM journal_entries j JOIN evidence e ON e.id=j.reason_id WHERE transaction_id=?",
    )
    .get(tx).id;
  const rules = applicableRules(
    db,
    { account, source: record.source_id, payee, day: row.day },
    amex,
    ruleCutoff ?? firstChange ?? mutation.id,
  );
  for (const p of pieces.filter((p) => p.amount !== 0)) {
    let label = p.label;
    const categoryRule = appliedRule(rules, "category_id"),
      scopeRule = appliedRule(rules, "scope_id");
    let category = p.category ?? p.decision?.category_id;
    const decisions = [];
    if (!mismatch && label !== "transfer") {
      category ??= categoryRule.value;
      if (!p.decision?.label && scopeRule.value) label = scopeRule.value;
      if (category && label === "review" && !p.decision?.label) label = record.scope;
      if ((!p.decision?.label && scopeRule.conflict) || (!p.decision?.category_id && categoryRule.conflict))
        label = "review";
    }
    if (["household", "business"].includes(label)) {
      category ??= "expense";
      decisions.push({
        field: "category",
        ...(p.decision?.category_id
          ? { origin: "user", evidence: p.decision.id }
          : (categoryRule.decision ?? { origin: "adapter", evidence: record.id })),
      });
    } else category = null;
    decisions.push({
      field: "scope",
      ...(p.decision?.label
        ? { origin: "user", evidence: p.decision.id }
        : (scopeRule.decision ?? { origin: "adapter", evidence: record.id })),
    });
    postings.push({
      day: row.day,
      amount: p.amount,
      category,
      scope: category ? label : null,
      role: category ? null : label === "transfer" ? "transfer_in_transit" : "unresolved",
      ref: transactionId(account, key, p.line),
      line: p.line,
      description: p.description,
      mismatch,
      decisions,
      evidence: [record.id, details?.id, p.evidence, p.decision?.id].filter(Boolean),
    });
  }
  const entry = seal(db, mutation, tx, reason, payee, postings);
  db.prepare("INSERT OR IGNORE INTO activity_links VALUES (?,?,?)").run(account, key, tx);
  db.prepare("INSERT INTO activity_decisions VALUES (?,?,NULL,?,'book',?,?)").run(
    stableId("decision", entry),
    record.id,
    tx,
    reason,
    mutation.id,
  );
}

export function recordActivity(db, mutation, stream, account, key, row, holdReason) {
  const observed = evidence(db, mutation, stream, "activity", key, row);
  if (!observed.added) return "same";
  const kind = db.prepare("SELECT kind FROM accounts WHERE id=?").get(account).kind;
  const delta = kind === "credit_card" ? -row.amount_cents : row.amount_cents;
  const status = row.status === "POSTED" ? "posted" : row.status === "PENDING" ? "pending" : "withdrawn";
  db.prepare("INSERT INTO activity_observations VALUES (?,?,?,?,?,?,?,?)").run(
    observed.id,
    status,
    row.occurred_at,
    status === "posted" ? row.day : null,
    delta,
    row.merchant,
    row.description,
    row.type,
  );
  if (holdReason) db.prepare("INSERT INTO import_holds VALUES (?,?,?)").run(observed.id, account, holdReason);
  rebuildActivity(db, mutation, account, key, observed.id);
  return db.prepare("SELECT version FROM evidence WHERE id=?").get(observed.id).version === 1
    ? "added"
    : "updated";
}

export function recordReceipt(db, mutation, account, key, lines) {
  const tx = transactionId(account, key);
  const receipt = localEvidence(db, mutation, "receipt", tx, { account, key, lines });
  if (!receipt.added) return;
  for (const l of lines) {
    const row = {
      account_id: account,
      provider_id: key,
      line_no: l.line_no,
      description: l.description,
      amount_cents: l.amount_cents,
      receipt: receipt.id,
    };
    const item = localEvidence(db, mutation, "receipt_line", transactionId(account, key, l.line_no), row);
    db.prepare("INSERT INTO receipt_lines VALUES (?,?,?,?,?)").run(
      item.id,
      receipt.id,
      l.line_no,
      l.description,
      l.amount_cents,
    );
    if (l.label) rememberLabel(db, mutation, account, key, l.label, l.line_no, l.category_id);
  }
  rebuildActivity(db, mutation, account, key, receipt.id);
}
