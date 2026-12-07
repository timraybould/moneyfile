import { revision } from "./store.mjs";

export function reconcile(db, account, period) {
  const results = [];
  const accounts = db
    .prepare(
      `SELECT DISTINCT a.id,a.name,a.statement_zone FROM accounts a JOIN sources s ON a.id=s.account_id
    WHERE s.primary_activity=1 AND (? IS NULL OR a.id=? OR a.name=? COLLATE NOCASE) ORDER BY a.id`,
    )
    .all(account ?? null, account ?? null, account ?? null);
  if (account && accounts.length !== 1) throw new Error("Choose a unique transaction account by ID.");
  for (const a of accounts) {
    const statements = db
      .prepare(
        `SELECT st.*,e.payload,e.source_id FROM statements st JOIN latest_evidence e ON e.id=st.evidence_id
      WHERE st.account_id=? AND (? IS NULL OR substr(st.end_day,1,7)=?) ORDER BY st.end_day`,
      )
      .all(a.id, period ?? null, period ?? null);
    if (!statements.length)
      results.push({ account_id: a.id, period: period ?? null, status: "awaiting_evidence" });
    for (const st of statements) {
      const localDay = new Intl.DateTimeFormat("en-CA", {
        timeZone: a.statement_zone ?? db.prepare("SELECT reporting_zone FROM book").get().reporting_zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      if (st.end_day >= localDay) {
        results.push({
          account_id: a.id,
          start: st.start_day,
          end: st.end_day,
          status: "awaiting_evidence",
          reason: "open_period",
          statement_ref: st.evidence_id,
        });
        continue;
      }
      const posted = db.prepare(`SELECT p.entry_id,p.line_no,p.amount_minor FROM current_postings p
        WHERE account_id=? AND effective_day BETWEEN ? AND ?`);
      posted.setReadBigInts(true);
      const legs = posted.all(a.id, st.start_day, st.end_day);
      const calculated = legs.reduce((sum, p) => sum + p.amount_minor, BigInt(st.opening_minor));
      const difference = BigInt(st.closing_minor) - calculated;
      const data = JSON.parse(st.payload);
      const roster = Array.isArray(data.members);
      const expected = new Map(
        db
          .prepare("SELECT record_key,amount_minor FROM statement_members WHERE statement_id=?")
          .all(st.evidence_id)
          .map((r) => [r.record_key, r.amount_minor]),
      );
      const missing = new Set(expected.keys()),
        unexpected = [],
        amount_mismatches = [];
      if (roster)
        for (const leg of legs) {
          const keys = db
            .prepare(
              `SELECT e.record_key FROM posting_evidence pe JOIN evidence e ON e.id=pe.evidence_id
          WHERE pe.entry_id=? AND pe.line_no=? AND e.kind='activity' AND e.source_id=?`,
            )
            .all(leg.entry_id, leg.line_no, data.activity_source_id ?? st.source_id);
          if (keys.length !== 1 || !missing.delete(keys[0].record_key))
            unexpected.push(keys[0]?.record_key ?? leg.entry_id);
          else {
            const id = keys[0].record_key,
              amount = expected.get(id);
            if (amount != null && BigInt(amount) !== leg.amount_minor)
              amount_mismatches.push({
                id,
                statement_minor: String(amount),
                posted_minor: String(leg.amount_minor),
              });
          }
        }
      results.push({
        account_id: a.id,
        start: st.start_day,
        end: st.end_day,
        statement_ref: st.evidence_id,
        status:
          difference || unexpected.length || missing.size || amount_mismatches.length
            ? "discrepancy"
            : roster
              ? "reconciled"
              : "balance_agrees",
        checks: roster ? ["balance", "membership"] : ["balance"],
        calculated_closing_minor: String(calculated),
        reported_closing_minor: String(st.closing_minor),
        difference_minor: String(difference),
        missing: [...missing],
        unexpected,
        amount_mismatches,
      });
    }
  }
  return { contract_version: 1, book_revision: revision(db), currency: "USD", accounts: results };
}

export function verify(db) {
  const findings = [];
  for (const row of db.prepare("PRAGMA integrity_check").all())
    if (row.integrity_check !== "ok") findings.push(row);
  findings.push(...db.prepare("PRAGMA foreign_key_check").all());
  findings.push(
    ...db
      .prepare(
        `SELECT 'unbalanced' AS code,entry_id,effective_day FROM postings GROUP BY entry_id,effective_day HAVING sum(amount_minor)<>0`,
      )
      .all(),
  );
  findings.push(
    ...db
      .prepare(
        `SELECT 'amount_mismatch' AS code,p.entry_id,p.line_no FROM current_postings p JOIN posting_evidence pe USING(entry_id,line_no)
    JOIN activity_observations a ON a.evidence_id=pe.evidence_id WHERE p.account_id IS NOT NULL AND p.amount_minor<>a.account_delta_minor`,
      )
      .all(),
  );
  findings.push(
    ...db
      .prepare(
        `SELECT 'source_account_mismatch' AS code,p.entry_id,p.line_no FROM current_postings p
    JOIN posting_evidence pe USING(entry_id,line_no) JOIN activity_observations o ON o.evidence_id=pe.evidence_id
    JOIN evidence e ON e.id=o.evidence_id JOIN sources s ON s.id=e.source_id WHERE p.account_id IS NOT NULL AND p.account_id<>s.account_id`,
      )
      .all(),
  );
  findings.push(
    ...db
      .prepare(
        `SELECT 'movement_assignment' AS code,o.evidence_id,count(p.entry_id) AS assignments FROM activity_observations o
    JOIN latest_evidence e ON e.id=o.evidence_id LEFT JOIN posting_evidence pe ON pe.evidence_id=e.id
    LEFT JOIN current_postings p ON p.entry_id=pe.entry_id AND p.line_no=pe.line_no AND p.account_id IS NOT NULL
    WHERE o.status='posted' AND o.account_delta_minor<>0 AND NOT EXISTS (SELECT 1 FROM open_import_holds h WHERE h.evidence_id=e.id)
    GROUP BY o.evidence_id HAVING count(p.entry_id)<>1`,
      )
      .all(),
  );
  findings.push(
    ...db
      .prepare(
        `SELECT 'invalid_day' AS code,entry_id,line_no FROM postings WHERE length(effective_day)<>10
    OR date(effective_day,'+0 days') IS NOT effective_day`,
      )
      .all(),
  );
  findings.push(
    ...db
      .prepare(
        `SELECT 'category_cycle' AS code,id FROM categories c WHERE EXISTS
    (WITH RECURSIVE parents(id) AS (SELECT c.parent_id UNION SELECT k.parent_id FROM categories k JOIN parents ON k.id=parents.id)
     SELECT 1 FROM parents WHERE id=c.id)`,
      )
      .all(),
  );
  const periods = reconcile(db).accounts;
  const discrepancies = periods.filter((s) => s.status === "discrepancy");
  const statement_checks = { reconciled: 0, balance_agrees: 0, awaiting_evidence: 0, discrepancy: 0 };
  for (const period of periods) statement_checks[period.status]++;
  const held = db.prepare("SELECT count(*) AS n FROM open_import_holds").get().n;
  return {
    contract_version: 1,
    book_revision: revision(db),
    ok: !findings.length && !discrepancies.length,
    statement_checks,
    held_for_review: held,
    findings,
    discrepancies,
  };
}
