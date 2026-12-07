import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const cli = fileURLToPath(new URL("./bin/moneyfile.mjs",import.meta.url));

test("standalone import previews and applies changes to the default book",t => {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-cli-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const support = join(dir,"Library","Application Support","moneyfile");
  const ledger = join(support,"book.sqlite");
  writeFileSync(join(dir,"test card.csv"),"Date,Description,Amount\n2026-11-02,Example Store,4.20\n");
  const call = args => spawnSync(process.execPath,[cli,...args,"--json"],{
    cwd:dir,encoding:"utf8",env:{HOME:dir,PATH:dir}
  });
  const run = args => {
    const result = call(args);
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(run(["accounts"]).transactions,null);
  const base = ["import","test card.csv","--account","Test Card","--kind","credit_card"];
  assert.equal(call(base).status,1);
  const args = [...base,"--spending-sign","positive"];
  assert.equal(run(args).status,"preview");
  assert.equal(existsSync(ledger),false);
  assert.equal(run([...args,"--apply"]).added,1);
  assert.equal(run(["accounts"]).ledgerPath,ledger);
  assert.equal(run([...args,"--apply"]).alreadyImported,1);
  assert.equal(run(["accounts"]).transactions.accounts[0].count,1);
  assert.equal(run(["spending","2026-11"]).totalsCents.household,420);
  const bad = call([...args,"--preview","--apply"]);
  assert.equal(bad.status,1);
  // Node 22 can also write its node:sqlite experimental warning to stderr.
  const errorLine = bad.stderr.split("\n").find(line => line.startsWith("{"));
  assert.match(JSON.parse(errorLine).error,/preview or --apply/);
});
