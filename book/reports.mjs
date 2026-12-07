import { revision } from "./store.mjs";

export function reportIdentity(db, metric, periods, scope) {
  const book = db.prepare("SELECT book_id FROM book").get().book_id;
  const data = { book, revision: revision(db), metric, periods, scope };
  return {
    contract_version: 1,
    book_revision: data.revision,
    currency: "USD",
    metric,
    scope,
    explain_ref: "report_" + Buffer.from(JSON.stringify(data)).toString("base64url"),
  };
}

export function safeAdd(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new Error("Amount exceeds supported integer precision.");
  return sum;
}

export function page(rows, flags) {
  const whole = (value, fallback) => {
    if (value == null) return fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error("Pagination requires whole numbers.");
    return Number(value);
  };
  const limit = whole(flags.limit, 100),
    offset = whole(flags.offset, 0);
  if (limit < 1 || limit > 1000) throw new Error("Choose a limit from 1 through 1000.");
  return {
    rows: rows.slice(offset, offset + limit),
    page: {
      offset,
      limit,
      total: rows.length,
      next_offset: offset + limit < rows.length ? offset + limit : null,
    },
  };
}
