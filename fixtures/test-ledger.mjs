import { change } from "../book/store.mjs";
import { recordReceipt } from "../book/journal.mjs";
import {closeSync, openSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {openLedger, saveSnapshot} from "../ledger.mjs";

// Invented USD transactions. Positive Gold Card amounts are charges;
// negative checking amounts are outflows. Names and IDs are synthetic.
const transactions = {
  "gold-card": [
    ["oct-market","10-05","PURCHASE","100","Alder Market"],
    ["oct-hardware","10-10","PURCHASE","80","Cedar Hardware"],
    ["oct-cinema","10-20","PURCHASE","40","Elm Cinema"],
    ["oct-payment","10-27","PAYMENT","-220","Payment"],
    ["nov-market","11-05","PURCHASE","150","Alder Market"],
    ["nov-refund","11-07","REFUND","-20","Alder Market"],
    ["nov-hardware","11-10","PURCHASE","120","Cedar Hardware"],
    ["nov-cinema","11-20","PURCHASE","30","Elm Cinema"],
    ["nov-payment","11-27","PAYMENT","-280","Payment"],
    ["nov-hold","11-29","PURCHASE","45","Elm Cinema","PENDING"],
  ],
  "home-checking": [
    ["oct-pay","10-27","CREDIT_CARD_PAYMENT","-220","Gold Card payment"],
    ["nov-pay","11-27","CREDIT_CARD_PAYMENT","-280","Gold Card payment"],
    ["nov-check","11-13","CHECK","-9","Check awaiting classification"],
  ],
  "studio-checking": [
    ["oct-software","10-03","DEBIT_CARD","-90","Birch Software"],
    ["nov-software","11-03","DEBIT_CARD","-120","Birch Software"],
  ],
};

export function createFixture(path) {
  closeSync(openSync(path, "wx", 0o600)); // Never overwrite an existing ledger.
  const db = openLedger(path);
  try {
    const accounts = [
      {id:"gold-card", name:"Robinhood Gold Card", kind:"credit_card"},
      {id:"home-checking", externalId:"fixture-rh-1", name:"Robinhood Joint Checking", kind:"checking"},
      {id:"studio-checking", externalId:"fixture-m-1", name:"Mercury Studio Checking", owner:"Studio LLC", scope:"business", kind:"checking", source:"mercury"},
    ];
    for (const a of accounts) {
      a.rows = new Map(transactions[a.id].map(([id,day,type,amount,merchant,status="POSTED"]) =>
        [id, {date:"2026-" + day + "T12:00:00-08:00", type, amount, merchant, status}]));
    }
    saveSnapshot(db, {start:"2026-10-01",end:"2026-11-30",revision:0,fetchedAt:"2026-12-01T20:00:00Z"}, accounts);
    db.exec("BEGIN");
    const mutation=change(db,"receipt","user");
    for (const [id, supplies, tools] of [["oct-hardware",6000,2000],["nov-hardware",8000,4000]]) {
      recordReceipt(db,mutation,"gold-card",id,[
        {line_no:1,description:"Home supplies",amount_cents:supplies,label:"household"},
        {line_no:2,description:"Studio tools",amount_cents:tools,label:"business"}
      ]);
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("Supply a new SQLite file path for the synthetic fixture.");
  createFixture(process.argv[2]);
}
