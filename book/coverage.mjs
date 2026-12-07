const DAY = 86400000;
export function coverageGaps(accounts, windows, period) {
  const gaps = [];

  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  for (const account of accounts) {
    const last = Math.min(Date.parse(period.end), Date.parse(account.closed_day ?? period.end));
    let cursor = Math.max(Date.parse(period.start), Date.parse(account.opened_day ?? period.start));
    if (cursor > last) continue;
    const localDay = new Intl.DateTimeFormat("en-CA", {
      timeZone: account.zone ?? "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    for (const w of windows.filter((w) => w.account_id === account.id)) {
      // A fetch on the last day hasn't witnessed that entire calendar day.
      const through = Math.min(
        Date.parse(w.end_day),
        Date.parse(localDay.format(new Date(w.fetched_at))) - DAY,
      );
      if (through < cursor || through < Date.parse(w.start_day) || Date.parse(w.start_day) > last) continue;
      const start = Date.parse(w.start_day);
      if (cursor < start) gaps.push({ account: account.name, from: iso(cursor), to: iso(start - DAY) });
      cursor = Math.max(cursor, through + DAY);
      if (cursor > last) break;
    }
    if (cursor <= last) gaps.push({ account: account.name, from: iso(cursor), to: iso(last) });
  }
  return gaps;
}

export function coverageInputs(db, start, end) {
  const accounts = db
    .prepare(
      `SELECT a.id,a.name,a.opened_day,a.closed_day,
    coalesce(a.statement_zone,(SELECT reporting_zone FROM book)) AS zone FROM accounts a
    JOIN sources s ON s.account_id=a.id AND s.primary_activity=1 ORDER BY a.id`,
    )
    .all();
  if (!accounts.length) throw new Error("No transaction accounts recorded yet.");
  const windows = db
    .prepare(
      `SELECT * FROM current_coverage WHERE end_day>=? AND start_day<=?
    ORDER BY account_id,start_day,end_day`,
    )
    .all(start, end);
  return { accounts, windows };
}

export function heldInPeriod(db, period) {
  return db
    .prepare(
      "SELECT evidence_id,account_id,day,reason FROM open_import_holds WHERE day BETWEEN ? AND ? ORDER BY day,evidence_id",
    )
    .all(period.start, period.end);
}
