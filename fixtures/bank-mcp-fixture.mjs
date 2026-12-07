// Preloaded only in CLI subprocess tests. All bank RPC and Keychain reads are synthetic.
import {Entry} from "@napi-rs/keyring";
import assert from "node:assert/strict";
import {mock} from "node:test";

// Both CLI invocations sync the same Pacific statement day, even across UTC midnight.
mock.timers.enable({apis:["Date"], now:new Date("2026-11-30T03:00:00Z")});

Entry.prototype.getPassword = () => JSON.stringify({redirectUrl:"http://127.0.0.1:1234/callback",
  client:{client_id:"fixture"},tokens:{access_token:"fixture",scope:"internal"}});
Entry.prototype.setPassword = () => { throw new Error("Unexpected credential write"); };

globalThis.fetch = async (url,init={}) => {
  assert.equal(String(url),"https://agent.robinhood.com/mcp/trading");
  if (init.method === "GET") return new Response(null,{status:405});
  const message = JSON.parse(init.body);
  if (message.id === undefined) return new Response(null,{status:202});
  let result;
  if (message.method === "initialize") {
    result = {protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}};
  } else {
    assert.equal(message.method,"tools/call");
    const row = {id:"purchase",date:"2026-11-29T20:00:00Z",
      amount:"1.25",status:"POSTED",type:"PURCHASE",merchant:"Example"};
    const feeds = {
      get_bank_accounts:{bank_accounts:[{id:"checking",name:"Checking",account_type:"CHECKING",current_balance:"15.00"}]},
      get_banking_transactions:{status:"ok",transactions:[]},
      get_credit_card_account:{credit_account:{}},get_credit_transactions:{status:"ok",transactions:[row]},
      get_accounts:{accounts:[{account_number:"1234"}]},get_portfolio:{currency:"USD",cash:"5",total_value:"10"},
      get_equity_positions:{positions:[{symbol:"EX",quantity:"1"}]},get_option_positions:{positions:[]},
    };
    assert.ok(Object.hasOwn(feeds,message.params.name));
    result = {content:[{type:"text",text:JSON.stringify({data:feeds[message.params.name]})}]};
  }
  return Response.json({jsonrpc:"2.0",id:message.id,result});
};
