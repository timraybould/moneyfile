import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {lookupQuotes} from "./quotes.mjs";
import {openLedger} from "./ledger.mjs";

test("quote lookup caches dated prices, isolates errors and preserves last known values", async t => {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-quotes-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,"test.sqlite");
  const db = openLedger(path);
  db.prepare("INSERT INTO crypto_quote_ids VALUES (?,?)").run("XYZ","example-coin");
  db.close();
  const options = {path, now:1000000, getKey:async kind => kind === "stock" ? "fixture" : null,
    pace:async () => {}, request:async (url,{headers}) => {
      if (url.hostname === "api.coingecko.com") {
        assert.equal(url.searchParams.get("ids"),"example-coin");
        assert.deepEqual(headers,{});
        return Response.json({"example-coin":{usd:0.01234,last_updated_at:1000}});
      }
      assert.equal(url.searchParams.get("apikey"),"fixture");
      if (url.searchParams.get("symbol") === "LIMIT") return Response.json({Information:"rate limit"});
      return Response.json({"Global Quote":{"01. symbol":"ABC","05. price":"4.1200","07. latest trading day":"2026-12-04"}});
    }};
  const [stock,coin,limited] = await lookupQuotes(["ABC","XYZ","LIMIT"],options);
  assert.equal(stock.price,"4.1200");
  assert.equal(stock.as_of,"2026-12-04");
  assert.equal(coin.instrument,"example-coin");
  assert.equal(coin.source,"CoinGecko");
  assert.match(limited.message,/limit/);
  const offline = {...options,getKey:async () => null,request:async () => {throw Error("network down");}};
  assert.equal((await lookupQuotes(["ABC"],offline))[0].status,"cached");
  const stale = await lookupQuotes(["ABC","stock:XYZ"],{...offline,now:5000000});
  assert.equal(stale[0].status,"last known");
  assert.equal(stale[0].price, stock.price);
  assert.equal(stale[1].status,"unavailable");
  assert.ok(!JSON.stringify(stale).includes("fixture"));
});
