import { reconcile } from "./book/checks.mjs";
import { change, evidence, readLedger, revision as bookRevision, source, transactionId, upsertAccount } from "./book/store.mjs";
import { recordActivity, rebuildActivity } from "./book/journal.mjs";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, resolve } from "node:path";
import { cleanText, digest, parseExport } from "./bank-export.mjs";
import { readAmexExcel } from "./amex-excel.mjs";
import { ledgerFile, openLedger } from "./ledger.mjs";
import { bridgeWindow } from "./simplefin.mjs";
import { money } from "./spending.mjs";

export function importAccounts(db) {
  return db.prepare(`SELECT a.id,a.name,a.kind,a.default_scope_id AS scope,s.connection_id AS source FROM accounts a
    JOIN sources s ON a.id=s.account_id
    WHERE s.primary_activity=1 AND a.kind IN ('checking','savings','credit_card') ORDER BY a.name,a.id`).all();
}

function transactionType(row, card, value) {
  if (!card) return row.type === "POS" ? "DEBIT_CARD" : "BANK_ACTIVITY";
  if (value > 0) return "PURCHASE";
  if (/\b(?:payment received|autopay payment|payment thank you|payment - thank you|online payment|recurring automatic payment)\b/i.test(row.name))
    return "PAYMENT";
  if (/\b(?:refund|returned purchase|purchase return)\b/i.test(row.name)) return "REFUND";
  return "CARD_CREDIT";
}

export function planImport(db, account, parsed, invert = false, now = new Date()) {
  const revision = bookRevision(db);
  const {id,kind,source} = account;
  if (parsed.kind && parsed.kind !== kind) throw new Error("The account type differs from the export.");
  let newBinding = false;
  if (parsed.binding) {
    const bound = db.prepare("SELECT account_id FROM sources WHERE connection_id='ofx' AND external_key=?").get(parsed.binding);
    if (bound && bound.account_id !== id) throw new Error("This export belongs to another recorded account.");
    newBinding = !bound;
    if (db.prepare("SELECT 1 FROM sources WHERE account_id=? AND connection_id='ofx' AND external_key<>?").get(id,parsed.binding))
      throw new Error("This account is already associated with a different OFX account identifier.");
  }

  // Only backfill before the start of the connected feed. SimpleFIN may
  // return sparse history within its rolling request window.
  const cutoffs = [];
  if (source !== "file") {
    const history = db.prepare(`SELECT min(observed_day) AS day FROM current_activity
      WHERE account_id=? AND connection_id<>'file' AND status<>'withdrawn'`).get(id);
    const coverage = db.prepare("SELECT min(start_day) AS day FROM current_coverage WHERE account_id=?").get(id);
    cutoffs.push(history.day,coverage.day);
    if (source === "simplefin") cutoffs.push(bridgeWindow(now).start);
    if (!cutoffs.some(Boolean)) throw new Error("Sync this account once before importing older history.");
  }
  const cutoff = cutoffs.filter(Boolean).sort()[0];
  const existing = db.prepare(`SELECT t.record_key,substr(t.record_key,instr(t.record_key,'file:')) AS file_key,t.observed_day,t.source_amount_minor,t.description,t.import_decision,
    json_extract(d.payload,'$.details') AS details FROM current_activity t
    LEFT JOIN latest_evidence d ON d.kind='amex_details' AND d.source_id=t.source_id AND json_extract(d.payload,'$.provider_id')=t.record_key
    WHERE t.account_id=? AND t.connection_id='file'`).all(id);
  // Compare the file identity independently of any application namespace stored with it.
  const byKey = new Map(existing.map(r=>[r.file_key,r]));
  // Separate identifier schemes can describe the same transaction differently.
  // Use one scheme per account/day so converting a file cannot double spending.
  const schemeOf = key => key.split(":")[1];
  const schemes = new Map(existing.map(r => [r.observed_day,schemeOf(r.file_key)]));
  const occurrences = new Map(), seen = new Set(), rows = [];
  const held = [], detailsUpdates = [];
  let enriched = 0;
  let duplicate = 0, feed = 0, differentFormat = 0;
  for (const row of parsed.rows) {
    const flow = invert ? -row.value : row.value;
    const value = kind === "credit_card" ? -flow : flow;
    const scheme = parsed.binding || parsed.excel ? "ofx" : row.id ? "csv-id" : invert ? "csv-spend-positive" : "csv";
    const base = digest([row.day,value,row.name.normalize("NFC")]);
    const ordinal = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base,ordinal);
    const key = "file:"+scheme+":"+(row.id ? digest(row.id) : base+":"+ordinal);
    if (seen.has(key)) throw new Error("The export repeats a transaction ID. Check the file before importing.");
    seen.add(key);
    const prior = byKey.get(key);
    if (prior) {
      const crossFormat = parsed.excel || (parsed.amexCard && prior.details != null);
      if (prior.observed_day !== row.day || prior.source_amount_minor !== value || (!crossFormat && prior.description !== row.name))
        throw new Error("A previously imported transaction ID has changed. Check the date, amount convention and description.");
      if (row.details) {
        const details = JSON.stringify({...JSON.parse(prior.details ?? "{}"),...row.details});
        if (details !== prior.details) {
          detailsUpdates.push({key:prior.record_key,details});
          enriched++;
          continue;
        }
      }
      if (prior.import_decision==="hold" && cutoff && row.day>=cutoff) feed++;
      else if (prior.import_decision==="hold") differentFormat++;
      else duplicate++;
      continue;
    }
    const candidate={key,day:row.day,value,name:row.name,type:transactionType(row,kind === "credit_card",value)};
    if (cutoff && row.day >= cutoff || schemes.has(row.day) && schemes.get(row.day) !== scheme) {
      const overlapsFeed=cutoff && row.day>=cutoff;
      if (overlapsFeed) feed++; else differentFormat++;
      held.push({...candidate,reason:overlapsFeed?"feed_overlap":"other_id_scheme"});
      if (row.details) detailsUpdates.push({key,details:JSON.stringify(row.details)});
      continue;
    }
    schemes.set(row.day,scheme);
    rows.push({key,day:row.day,value,name:row.name,type:transactionType(row,kind === "credit_card",value)});
    if (row.details) detailsUpdates.push({key,details:JSON.stringify(row.details)});
  }
  const bindAccount = newBinding && (rows.length > 0 || duplicate > 0);
  return {account,binding:parsed.binding,bindAccount,revision,rows,held,detailsUpdates,enriched,duplicate,feed,cutoff,differentFormat,pending:parsed.pending};
}

export function commitImport(db, plan) {
  if (!plan.rows.length && !plan.held.length && !plan.detailsUpdates.length && !plan.bindAccount) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const {account} = plan;
    if (bookRevision(db) !== plan.revision)
      throw new Error("The ledger changed after preview. Run the import again.");
    const mutation=change(db,"import","user");
    if (account.isNew) {
      if (db.prepare("SELECT 1 FROM accounts WHERE name=? COLLATE NOCASE").get(account.name))
        throw new Error("An account with that name already exists. Select it or use a distinct name.");
      upsertAccount(db,{...account,owner:account.scope==="business"?account.name:"Household"});
    }
    const stream=source(db,"file",account.id,account.id,account.isNew || account.source==="file");
    if (plan.bindAccount) source(db,"ofx",plan.binding,account.id);
    for (const row of [...plan.rows,...plan.held]) recordActivity(db,mutation,stream,account.id,row.key,{day:row.day,
      occurred_at:row.day+"T12:00:00Z",status:"POSTED",type:row.type,amount_cents:row.value,merchant:null,description:row.name},row.reason);
    for (const update of plan.detailsUpdates) {
      const record=evidence(db,mutation,stream,"amex_details",transactionId(account.id,update.key),
        {account_id:account.id,provider_id:update.key,details:JSON.parse(update.details)});
      if (record.added) rebuildActivity(db,mutation,account.id,update.key,record.id);
    }
    db.prepare("UPDATE sync_state SET revision=revision+1").run();
    const reconciliation=reconcile(db,account.id);
    db.prepare("UPDATE changes SET receipt=? WHERE id=?").run(JSON.stringify({account_id:account.id,added:plan.rows.length,reconciliation}),mutation.id);
    db.exec("COMMIT");
    return reconciliation;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function chooseAccount(db, ui, parsed, options) {
  const accounts = importAccounts(db);
  const binding = parsed.binding && db.prepare("SELECT account_id FROM sources WHERE connection_id='ofx' AND external_key=?").get(parsed.binding);
  // The workbook can list several card members. Match previous imports by
  // Amex references, never by a member name or the last digits of a card.
  let matchedId = binding?.account_id;
  if (parsed.amexCard) {
    const keys = parsed.rows.filter(row => /^\d{18}$/.test(row.id)).map(row => "file:ofx:"+digest(row.id));
    const linked = db.prepare(`SELECT DISTINCT account_id FROM current_activity
      WHERE connection_id='file' AND substr(record_key,instr(record_key,'file:')) IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys));
    if (linked.length > 1 || (linked.length && binding && linked[0].account_id !== binding.account_id))
      throw new Error("These Amex references are associated with conflicting ledger accounts.");
    if (linked.length) matchedId = linked[0].account_id;
  }
  if (options.account) {
    const matches = accounts.filter(a => a.id === options.account || a.name.toLowerCase() === options.account.toLowerCase());
    if (matches.length > 1) throw new Error("Ambiguous account name. Use its ID from moneyfile accounts --json.");
    const [existing] = matches;
    if (matchedId && matchedId !== existing?.id) throw new Error("This export is linked to a different account.");
    if (existing) {
      if ((options.kind && existing.kind !== options.kind) || (options.scope && existing.scope !== options.scope))
        throw new Error("The requested account type or scope differs from the existing account.");
      return existing;
    }
    if (!options.kind) throw new Error("Unknown account. To create a file account, specify --kind checking, savings or credit_card.");
    const name = cleanText(options.account);
    if (!name) throw new Error("Enter an account nickname.");
    return {id:"file:"+randomUUID(),source:"file",name,kind:options.kind,scope:options.scope || "household",isNew:true};
  }
  if (matchedId) return accounts.find(a => a.id === matchedId);
  const available = accounts.filter(a => !parsed.kind || parsed.kind === a.kind);
  const labels = available.map((a,i) => (i+1)+". "+a.name+" · "+a.source);
  const create = "Create account for file imports";
  const choice = await ui.select("Which account is this export from?",[...labels,create]);
  if (!choice) return;
  if (choice !== create) return available[labels.indexOf(choice)];
  const name = cleanText(await ui.input("Account nickname") || "");
  if (!name) return;
  if (accounts.some(a => a.name.toLowerCase() === name.toLowerCase())) throw new Error("Select the existing account with that name.");
  const kinds = {Checking:"checking",Savings:"savings","Credit card":"credit_card"};
  const kind = parsed.kind ?? kinds[await ui.select("Account type",Object.keys(kinds))];
  if (!kind) return;
  const scope = await ui.select("Whose spending is this?",["Household","Business"]);
  if (!scope) return;
  return {id:"file:"+randomUUID(),source:"file",name,kind,scope:scope.toLowerCase(),isNew:true};
}

export async function runFileImport(path, {cwd,ui,options = {},ledgerPath = ledgerFile}) {
  if (path.startsWith("~/")) path = resolve(homedir(),path.slice(2));
  const file = await open(resolve(cwd,path),"r");
  let parsed;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 32*1024*1024) throw new Error("Choose a regular export file under 32 MiB.");
    const extension = extname(path).toLowerCase();
    const buffer = await file.readFile();
    parsed = extension === ".xlsx" ? await readAmexExcel(buffer) : parseExport(buffer,extension);
  } finally { await file.close(); }
  if (!parsed.rows.length) return {status:"unchanged",added:0,new:0,pending:parsed.pending,message:"No posted transactions in export · "+parsed.pending+" pending skipped."};
  const db = options.preview && existsSync(ledgerPath) ? readLedger(ledgerPath) :
    openLedger(options.preview ? ":memory:" : ledgerPath);
  try {
    const account = await chooseAccount(db,ui,parsed,options);
    if (!account) return;
    let invert = false;
    if (options.sign && !parsed.signed) throw new Error("--spending-sign applies only to a CSV with a signed amount column.");
    if (parsed.signed && options.sign) invert = options.sign === "positive";
    else if (parsed.signed) {
      const example = parsed.rows.find(row => row.value !== 0) ?? parsed.rows[0];
      const choices = ["Spending is negative","Spending is positive"];
      const answer = await ui.select("How does this CSV show purchases or withdrawals?\n"+
        example.day+" · "+example.name+" · "+money(example.value),choices);
      if (!answer) return;
      invert = answer === choices[1];
    }
    const plan = planImport(db,account,parsed,invert);
    const counts = [plan.rows.length+" new",plan.duplicate+" already imported"];
    if (plan.enriched) counts.push(plan.enriched+" existing transactions with updated Amex details");
    if (plan.feed) counts.push(plan.feed+" held in feed period (from "+plan.cutoff+")");
    if (plan.differentFormat) counts.push(plan.differentFormat+" held on dates imported with another ID format");
    if (plan.pending) counts.push(plan.pending+" pending skipped");
    const summary = counts.join(" · ");
    const days = plan.rows.map(r => r.day).sort();
    const samples = plan.rows.slice(0,4).map(row => ({
      day:row.day,description:row.name,outflowCents:account.kind === "credit_card" ? row.value : -row.value
    }));
    const result = {account:account.name,kind:account.kind,scope:account.scope,new:plan.rows.length,added:0,
      from:days[0] ?? null,through:days.at(-1) ?? null,samples,
      heldForReview:plan.held.length,alreadyImported:plan.duplicate,enrichments:plan.enriched,feedSkipped:plan.feed,feedFrom:plan.cutoff ?? null,
      otherFormatSkipped:plan.differentFormat,pending:plan.pending,bindAccount:plan.bindAccount};
    if (!plan.rows.length && !plan.held.length && !plan.enriched && !plan.bindAccount)
      return {...result,status:"unchanged",message:account.name+" · "+summary};
    const preview = [summary];
    if (days.length) preview.push(result.from+" through "+result.through);
    for (const sample of samples) preview.push(sample.day+" · "+sample.description+" · "+
      money(Math.abs(sample.outflowCents))+(sample.outflowCents > 0 ? " out" : " in"));
    if (parsed.excel) preview.push("USD · Amex details and workbook annotations stay separate from spending corrections.");
    if (plan.bindAccount && !days.length) preview.push("Remember this Quicken account for future imports.");
    const message = account.name+" · "+preview.join("\n");
    if (options.preview) return {...result,status:"preview",message};
    if (!options.apply && !await ui.confirm("Import into "+account.name+"?",preview.join("\n")))
      return {...result,status:"cancelled",message:"Import cancelled."};
    const reconciliation=commitImport(db,plan);
    return {reconciliation,...result,status:"imported",added:plan.rows.length,
      message:[account.name,plan.rows.length+" transactions imported.",...counts.slice(1)].join(" · ")};
  } finally { db.close(); }
}
