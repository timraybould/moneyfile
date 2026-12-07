import {openLedger, saveSnapshot, syncWindow} from "./ledger.mjs";
import {snapshot} from "./robinhood.mjs";
import {brokerageSnapshot} from "./brokerage.mjs";
import {calendarMonth} from "./comparison.mjs";
import {mercuryMonth, saveMercuryMonth} from "./mercury.mjs";
import {bankProfile, withBank, keychainStore} from "./bank-mcp.mjs";

export async function syncBank(name, month, {credentials=keychainStore, request=fetch, path}={}) {
  const period = name === "mercury" ? calendarMonth(month) : undefined;
  const connections = [];
  for (const id of period ? ["mercury","mercury-2"] : ["robinhood"]) {
    const store = await credentials(id);
    if (store.load()) connections.push({profile:bankProfile(id),store});
  }
  if (!connections.length) throw new Error("Authorize this connection with moneyfile login " + name + ".");
  const db = openLedger(path);
  try {
    if (period) {
      const {revision} = db.prepare("SELECT revision FROM sync_state").get();
      const accounts = [];
      for (const {profile,store} of connections) {
        accounts.push(...await withBank(profile,store,read => mercuryMonth(read,period),request));
      }
      const changes = saveMercuryMonth(db,{...period,revision},accounts);
      return {source:name,month,accounts:changes.map((row,i) => ({...row,reconciled:true,posted:accounts[i].rows.size}))};
    }
    const window = syncWindow(db,new Date());
    const {profile,store} = connections[0];
    return await withBank(profile,store,async read => {
      const accounts = await snapshot(read,window);
      const brokerage = await brokerageSnapshot(read);
      const changes = saveSnapshot(db,window,accounts,undefined,brokerage);
      return {source:name,accounts:changes,brokerage:brokerage.map(a => ({name:a.name,positions:a.positions.length}))};
    },request);
  } finally { db.close(); }
}

export function syncText(report) {
  const lines = report.accounts.map(a => a.name + " · " + a.added + " added, " + a.updated + " updated, " +
    (a.reconciled ? a.posted + " posted · statement reconciled for " + report.month : a.removed + " pending removed"));
  for (const a of report.brokerage ?? []) lines.push(a.name + " · " + a.positions + " open positions");
  return lines.join("\n");
}
