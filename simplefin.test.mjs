import { applyEdit } from "./fixtures/edits.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {claimToken,syncBridge} from "./simplefin.mjs";
import {syncedAccountSummary} from "./ledger.mjs";
import {periodEntries} from "./spending.mjs";

const access="https://example:fixture@bridge.simplefin.org/simplefin";
const now=new Date("2026-11-29T20:00:00Z"), posted=Number(now)/1000-86400;
const raw={conn_id:"c1",name:"Card",id:"1",currency:"USD",balance:"-210.00","balance-date":posted,transactions:[
  {id:"a",posted,amount:"-130.25",description:"Store"},
  {id:"b",posted,amount:"100.00",description:"AUTOPAY PAYMENT"},
  {id:"c",posted,amount:"12.00",description:"Credit"},
  {id:"d",posted,amount:"30.00",description:"Purchase refund"},
  {id:"auto",posted,amount:"11.22",description:"Recurring Automatic Payment"},
  {id:"e",posted:0,pending:true,amount:"-2.00",description:"Pending"},
  {id:"future",posted:posted+3*86400,amount:"-42.00",description:"Beyond requested end"},
]};
test("Bridge claim is HTTPS and restricted to official credential endpoints",async()=>{
  const encode=text=>Buffer.from(text).toString("base64");
  await assert.rejects(claimToken(encode("https://example.com/simplefin/claim/x"),()=>assert.fail()),/Expected/);
  const result=await claimToken(encode("https://bridge.simplefin.org/simplefin/claim/demo"),async(url,opts)=>{
    assert.equal(opts.method,"POST");assert.equal(opts.redirect,"error");
    return new Response(access);
  });
  assert.equal(result,access);
});
test("two selected cards import once, preserve corrections, classify payments and report unconfirmed history",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"moneyfile-bridge-"));t.after(()=>rmSync(dir,{recursive:true}));
  const path=join(dir,"book.sqlite");
  const data={connections:[{conn_id:"c1",org_name:"One"},{conn_id:"c2",org_name:"Two"}],errlist:[],
    accounts:[raw,{...raw,conn_id:"c2",transactions:[]},{...raw,id:"unused",name:"Another account"}]};
  const request=async(url,opts)=>{
    assert.equal(url.username,"");assert.equal(url.password,"");
    assert.equal(opts.headers.Authorization,"Basic "+Buffer.from("example:fixture").toString("base64"));
    assert.equal(url.searchParams.get("version"),"2");
    return Response.json(data);
  };
  const options={path,now,request,access};
  assert.match(await syncBridge(name=>name.endsWith("Card")?"credit_card":undefined,options),/5 added/);
  const db=new DatabaseSync(path);t.after(()=>db.close());
  const purchase=periodEntries(db,"2026-11-01","2026-11-30").find(r=>r.payee==="Store");
  applyEdit(path,"categorize",{scope:"business"},purchase.ref);
  assert.match(await syncBridge(()=>assert.fail(),options),/0 added, 0 updated/);
  const entries=periodEntries(db,"2026-11-01","2026-11-30");
  assert.deepEqual(Object.fromEntries(entries.map(e=>[e.payee,[e.label,e.cents]])),{
    Store:["business",13025],"AUTOPAY PAYMENT":["transfer",-10000],"Recurring Automatic Payment":["transfer",-1122],
    Credit:["review",-1200],"Purchase refund":["household",-3000]});
  assert.equal(db.prepare("SELECT count(*) n FROM current_coverage").get().n,0);
  assert.match(syncedAccountSummary(path),/SimpleFIN/);
  const revision=db.prepare("SELECT revision FROM sync_state").get().revision;
  data.errlist.push({msg:"Reconnect at the Bridge"});
  await assert.rejects(syncBridge(()=>assert.fail(),options),/Reconnect/);
  assert.equal(db.prepare("SELECT revision FROM sync_state").get().revision,revision);
});
