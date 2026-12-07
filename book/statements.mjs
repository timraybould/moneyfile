import { validDay } from "../manual.mjs";
import { evidence, source } from "./store.mjs";

// Amounts use the journal sign convention. A credit-card liability is negative.
function minor(value) {
  if (typeof value !== "string" || !/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Statement amounts must be signed integer USD cents written as strings.");
  return Number(value);
}

export function recordStatement(db, mutation, account, stream, key, data) {
  const ev = evidence(db, mutation, stream, "statement", key, data);
  if (ev.added) {
    db.prepare("INSERT INTO statements VALUES (?,?,?,?,?,?)").run(
      ev.id,
      account,
      data.start,
      data.end,
      data.opening,
      data.closing,
    );
    const insert = db.prepare("INSERT INTO statement_members VALUES (?,?,?)");
    for (const item of data.members ?? []) insert.run(ev.id, item.id, item.amount_minor ?? null);
  }
  return ev.id;
}

export function enterStatement(db, mutation, account, input) {
  const primary = db.prepare("SELECT id FROM sources WHERE account_id=? AND primary_activity=1").get(account);
  if (!primary) throw new Error("Choose a transaction account ID from moneyfile accounts.");
  if (typeof input.reference !== "string" || !input.reference.trim())
    throw new Error("Supply the reference of the independent statement.");
  const start = validDay(input.start),
    end = validDay(input.end);
  if (end < start) throw new Error("Statement end precedes its start.");
  let members;
  if (input.members !== undefined) {
    if (!Array.isArray(input.members))
      throw new Error("Supply a complete array of statement members or omit it.");
    members = input.members
      .map((row) => {
        if (!row || typeof row.id !== "string" || !row.id.trim())
          throw new Error("Each statement member needs its source transaction ID.");
        return { id: row.id, ...(row.amount_minor == null ? {} : { amount_minor: minor(row.amount_minor) }) };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    if (new Set(members.map((r) => r.id)).size !== members.length)
      throw new Error("Statement contains duplicate transaction IDs.");
  }
  const id = recordStatement(
    db,
    mutation,
    account,
    source(db, "manual_statements", account, account),
    input.reference.trim(),
    {
      statement_id: input.reference.trim(),
      start,
      end,
      opening: minor(input.opening_minor),
      closing: minor(input.closing_minor),
      activity_source_id: primary.id,
      ...(members ? { members, transaction_count: members.length } : {}),
    },
  );
  return { account_id: account, statement_ref: id };
}
