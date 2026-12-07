import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {bankProfile,loginBank,withBank} from "./bank-mcp.mjs";
import {syncBank} from "./bank-sync.mjs";

const memory = initial => {
  let value = initial;
  return {load:() => value, save:record => { value = structuredClone(record); }};
};
function oauthServer(profile,grant) {
  const origin = new URL(profile.url).origin;
  let challenge;
  const request = async (url,{body}={}) => {
    const path = new URL(url).pathname;
    if (path.includes("oauth-protected-resource")) return Response.json({resource:profile.url,
      authorization_servers:[origin],scopes_supported:["read","write","offline_access"]});
    if (path.includes("oauth-authorization-server")) return Response.json({issuer:origin,
      authorization_endpoint:origin+"/authorize",token_endpoint:origin+"/token",registration_endpoint:origin+"/register",
      response_types_supported:["code"],code_challenge_methods_supported:["S256"]});
    if (path === "/register") {
      const metadata = JSON.parse(body);
      assert.equal(metadata.scope,profile.scope);
      return Response.json({...metadata,client_id:"demo"});
    }
    assert.equal(path,"/token");
    if (body.get("grant_type") === "refresh_token") {
      assert.equal(body.get("refresh_token"),"refresh");
      return Response.json({token_type:"Bearer",access_token:"renewed"});
    }
    assert.equal(body.get("code"),"demo-code");
    assert.equal(createHash("sha256").update(body.get("code_verifier")).digest("base64url"),challenge);
    return Response.json({access_token:"demo",refresh_token:"refresh",token_type:"Bearer",scope:grant});
  };
  const browse = async url => {
    assert.equal(url.searchParams.get("scope"),profile.scope);
    assert.equal(url.searchParams.get("code_challenge_method"),"S256");
    challenge = url.searchParams.get("code_challenge");
    const callback = new URL(url.searchParams.get("redirect_uri"));
    callback.searchParams.set("code","demo-code");
    callback.searchParams.set("state","wrong");
    assert.equal((await fetch(callback)).status,400);
    callback.searchParams.set("state",url.searchParams.get("state"));
    assert.equal((await fetch(callback)).status,200);
  };
  return {request,browse};
}

test("interactive Mercury login checks PKCE, callback state and the granted scope before replacing a credential",async () => {
  const p = bankProfile("mercury"), store = memory();
  await loginBank(p,store,oauthServer(p,"read offline_access"));
  const first = store.load();
  assert.equal(first.tokens.access_token,"demo");
  await assert.rejects(loginBank(p,store,oauthServer(p,"read write")),/permission/);
  assert.deepEqual(store.load(),first);
});

test("standalone binary syncs the Robinhood MCP fixture twice against one isolated ledger", t => {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-bank-test-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const local = name => fileURLToPath(new URL(name,import.meta.url));
  const call = args => {
    const result = spawnSync(process.execPath,["--import",local("./fixtures/bank-mcp-fixture.mjs"),
      local("./bin/moneyfile.mjs"),...args,"--json"],{env:{HOME:dir,PATH:dir,MONEYFILE_LEDGER_PATH:join(dir,"test.sqlite")},cwd:dir,encoding:"utf8"});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = call(["sync","robinhood"]);
  assert.equal(first.accounts.find(a => a.name === "Gold Card").added,1);
  assert.equal(first.brokerage[0].positions,1);
  assert.ok(call(["sync","robinhood"]).accounts.every(a => a.added === 0 && a.updated === 0));
  assert.equal(call(["accounts"]).transactions.accounts.find(a => a.name === "Gold Card").count,1);
});

test("Mercury refreshes a token, reconciles two businesses, and rejects unsupported calls",async t => {
  const dir = mkdtempSync(join(tmpdir(),"moneyfile-mercury-cli-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const profile = bankProfile("mercury");
  const credentials = Object.fromEntries(["mercury","mercury-2"].map(id => [id,memory({
    redirectUrl:"http://127.0.0.1:1234/callback",client:{client_id:"demo",issuer:new URL(profile.url).origin},
    tokens:{access_token:id,scope:"read offline_access",refresh_token:"refresh",issuer:new URL(profile.url).origin},
  })]));
  const request = async (url,init={}) => {
    if (String(url) !== profile.url) return oauthServer(profile).request(url,init);
    if (init.method === "GET") return new Response(null,{status:405});
    const token = new Headers(init.headers).get("authorization");
    if (token === "Bearer mercury") return new Response(null,{status:401});
    const id = token === "Bearer renewed" ? "business1" : "business2";
    const msg = JSON.parse(init.body);
    if (msg.id === undefined) return new Response(null,{status:202});
    let result;
    if (msg.method === "initialize") {
      result = {protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}};
    } else {
      const data = {getAccounts:{accounts:[{id,kind:"checking",legalBusinessName:id,createdAt:"2026-11-01"}]},
        getAccountStatements:{statements:[{id:"statement",startDate:"2026-11-01",endDate:"2026-11-30",
          endingBalance:1,transactions:[{id:"tx"}]}]},listTransactions:{transactions:[{id:"tx",accountId:id,
          kind:"deposit",postedAt:"2026-11-04T12:00:00Z",amount:1}]}};
      assert.ok(Object.hasOwn(data,msg.params.name));
      result = {content:[{type:"text",text:JSON.stringify({page:{},...data[msg.params.name]})}]};
    }
    return Response.json({jsonrpc:"2.0",id:msg.id,result});
  };
  const options = {credentials:id => credentials[id],request,path:join(dir,"test.sqlite")};
  assert.deepEqual((await syncBank("mercury","2026-11",options)).accounts.map(r => r.added),[1,1]);
  assert.equal(credentials.mercury.load().tokens.scope,"read offline_access");
  assert.deepEqual((await syncBank("mercury","2026-11",options)).accounts.map(r => r.added),[0,0]);
  await assert.rejects(withBank(profile,credentials.mercury,read => read("createTransfer",{}),request),/Unsupported bank read/);
});
