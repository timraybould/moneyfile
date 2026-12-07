import { applyEdit } from "./fixtures/edits.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openLedger} from "./ledger.mjs";
import {storeBrokerage} from "./brokerage.mjs";
import {valuation,valuationText} from "./valuation.mjs";

function ledger(t) {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-value-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const day="2026-01-02", path=join(dir,"book.sqlite");
  function save(account,accountType,data) {
    applyEdit(path,"holding",{asOf:day,account,accountType,...data});
  }
  return {day,path,save};
}

test("account totals include cash and holdings once; round fractional lots after adding",async t=>{
  const {day,path,save}=ledger(t);
  save("First","Former employer retirement plan",{kind:"accountValue",accountValue:"500"});
  save("First","Former employer retirement plan",{kind:"position",symbol:"AAA",shares:"3"});
  save("Second","Roth IRA",{kind:"position",symbol:"AAA",shares:"1.555"});
  save("Second","Roth IRA",{kind:"position",symbol:"BBB",shares:"1.555"});
  save("Second","Roth IRA",{kind:"cash",balance:"5.00"});
  save("Crypto","Digital assets",{kind:"position",symbol:"AAA",units:"200"});
  save("Savings","Savings",{kind:"cash",balance:"999"});
  const quotes=async keys=>keys.map(symbol=>({symbol,source:"Fixture",price:"1.00",as_of:day}));
  const options={day,path,quotes};
  const total=await valuation({},options);
  assert.equal(total.rows.length,2);
  assert.equal(total.cents,50811);
  assert.equal((await valuation({scope:"roth"},options)).cents,811);
  const direct=await valuation({scope:"retirement",asset:"AAA"},options);
  assert.equal(direct.direct.cents,456);
  assert.equal(direct.direct.percent,0.9);
  assert.equal(direct.cents,total.cents);
  assert.match(valuationText(direct),/Underlying fund holdings are excluded/);
});

test("missing price is partial; price paid never substitutes for market price; dated NAV is a fallback",async t=>{
  const {day,path,save}=ledger(t);
  save("Old plan","401(k)",{kind:"position",symbol:"AAA",shares:"20",navPerShare:"5"});
  save("Old plan","401(k)",{kind:"position",symbol:"BBB",shares:"2",reportedPricePerShare:"100"});
  save("Old plan","401(k)",{kind:"position",symbol:"CLOSED",shares:"0"});
  save("Separate","IRA",{kind:"accountValue",accountValue:"125"});
  save("Separate","IRA",{kind:"position",symbol:"DDD",shares:"100"});
  const quotes=async keys=>{
    assert.ok(!keys.includes("stock:CLOSED"));
    return keys.map(symbol=>({symbol,message:"Missing price"}));
  };
  const report=await valuation({view:"positions"},{path,day,quotes});
  assert.equal(report.cents,22500);
  assert.equal(report.complete,false);
  assert.deepEqual(report.rows.find(r=>r.name==="Old plan").missing,["BBB"]);
  assert.equal(report.rows.find(r=>r.name==="Separate").complete,true);
  assert.match(valuationText(report),/partial priced subtotal \$225.00/);
  assert.match(valuationText(report),/Reported fund price/);
});

test("all includes the latest brokerage snapshot, prices direct shorts, and separates stock and token identities",async t=>{
  const {day,path,save}=ledger(t);
  save("Tokens","Digital assets",{kind:"position",symbol:"XYZ",units:"0.000000000000000001"});
  const db=openLedger(path);
  try {
    storeBrokerage(db,day,day+"T12:00:00Z",[{key:"id",name:"Robinhood Brokerage · individual cash",total:"150.10",
      cash:"10",currency:"USD",breakdown:{},positions:[{kind:"equity",instrument:"XYZ",label:"XYZ",side:"short",quantity:"2",average:null}]}]);
  } finally { db.close(); }
  const quotes=async keys=>keys.map(symbol=>({symbol,source:"Fixture",price:symbol.startsWith("crypto:")?"1e18":"1.25",as_of:day}));
  const result=await valuation({scope:"all",view:"positions"},{path,day,quotes});
  assert.equal(result.cents,15110);
  assert.equal(result.rows.find(r=>r.source==="Robinhood").positions[0].cents,-250);
  await assert.rejects(valuation({scope:"all",asset:"XYZ"},{path,day,quotes}),/different instrument types/);
  assert.equal((await valuation({scope:"retirement"},{path,day,quotes})).rows.length,0);
});

test("a dated reported total survives a later holding edit without fetching quotes",async t=>{
  const {day,path,save}=ledger(t);
  save("Old plan","401(k)",{kind:"accountValue",accountValue:"250.12",asOf:"2026-01-01"});
  save("Old plan","401(k)",{kind:"position",symbol:"ABC",shares:"3"});
  const report=await valuation({},{day,path,quotes:async()=>assert.fail("No quotes needed")});
  assert.equal(report.cents,25012);
  assert.match(valuationText(report),/total as of 2026-01-01/);
  assert.match(valuationText(report),/holding update \(2026-01-02\) is newer/);
});
