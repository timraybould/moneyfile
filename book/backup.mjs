import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readLedger } from "./store.mjs";
import { verify } from "./checks.mjs";

export function backupBook(path, to) {
  if (existsSync(to)) throw new Error("Choose a new backup destination.");
  mkdirSync(dirname(resolve(to)), { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(dirname(resolve(to)), ".moneyfile-backup-"));
  let db, copy;
  try {
    db = readLedger(path);
    const snapshot = join(scratch, "book.sqlite");
    // VACUUM INTO captures committed WAL contents from one read snapshot.
    db.prepare("VACUUM INTO ?").run(snapshot);
    chmodSync(snapshot, 0o600);
    copy = readLedger(snapshot);
    const result = verify(copy);
    if (result.findings.length) throw new Error("Backup failed integrity checks.");
    copy.close();
    copy = null;
    linkSync(snapshot, to);
    return { destination: resolve(to), book_revision: result.book_revision, ok: result.ok };
  } finally {
    copy?.close();
    db?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}
