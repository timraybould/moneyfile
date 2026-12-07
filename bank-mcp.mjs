import {execFile} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdirSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {createServer} from "node:http";
import {promisify} from "node:util";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {auth} from "@modelcontextprotocol/sdk/client/auth.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {requireReadOnly} from "./mercury.mjs";

const robinhoodReads = new Set(["get_bank_accounts","get_banking_transactions","get_credit_card_account",
  "get_credit_transactions","get_accounts","get_portfolio","get_equity_positions","get_option_positions","get_crypto_positions"]);
const mercuryReads = new Set(["getAccounts","getAccountStatements","listTransactions"]);

export function bankProfile(name) {
  if (name === "robinhood") return {name, url:"https://agent.robinhood.com/mcp/trading", clientName:"moneyfile", scope:"internal", reads:robinhoodReads};
  if (name === "mercury" || name === "mercury-2") {
    const clientName = name === "mercury" ? "moneyfile" : "moneyfile (business 2)";
    return {name, url:"https://mcp.mercury.com/mcp", clientName, scope:"read offline_access", reads:mercuryReads};
  }
  throw new Error("Choose robinhood, mercury or mercury-2.");
}

// A rotating refresh token must only be exchanged by one process at a time.
// SQLite releases this local lock even if the process exits during a sync.
export async function withGrantLock(operation) {
  const dir = join(homedir(),"Library","Application Support","moneyfile");
  mkdirSync(dir,{recursive:true,mode:0o700});
  const lock = new DatabaseSync(join(dir,"bank-sync-lock.sqlite"));
  try {
    try { lock.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (error.errcode === 5) throw new Error("Another bank login or sync is running. Retry when it finishes.");
      throw error;
    }
    return await operation();
  } finally { lock.close(); }
}

export async function keychainStore(name) {
  const {Entry} = await import("@napi-rs/keyring");
  const entry = new Entry("moneyfile.bank-mcp",name);
  return {
    load() {
      const saved = entry.getPassword();
      return saved === null ? undefined : JSON.parse(saved);
    },
    save(record) { entry.setPassword(JSON.stringify(record)); },
  };
}

const loginNeeded = name => new Error("Authorize this connection with moneyfile login " + name + ".");
function checkGrant(profile, tokens) {
  if (!tokens?.access_token) throw loginNeeded(profile.name);
  if (profile.reads === mercuryReads) requireReadOnly(tokens.scope);
}

// The browser returns the code directly to this process. Only the attempt
// that created the state and PKCE verifier can finish the exchange.
async function loopback(state, port) {
  let complete;
  const callback = new Promise(resolve => { complete = resolve; });
  const server = createServer((req,res) => {
    const url = URL.parse(req.url, "http://127.0.0.1");
    if (req.method !== "GET" || url?.pathname !== "/callback" || url.searchParams.get("state") !== state) {
      res.writeHead(400).end("Invalid login callback.");
      return;
    }
    const code = !url.searchParams.has("error") && url.searchParams.get("code");
    res.writeHead(200, {"Content-Type":"text/plain","Cache-Control":"no-store","Referrer-Policy":"no-referrer"})
      .end("Return to your terminal to see the login result.");
    complete(code);
  });
  await new Promise((resolve,reject) => {
    server.once("error",reject);
    server.listen(port,"127.0.0.1",resolve);
  });
  return {
    url:"http://127.0.0.1:" + server.address().port + "/callback",
    async wait() {
      const timer = setTimeout(() => complete(null), 5 * 60_000);
      try {
        const code = await callback;
        if (!code) throw new Error("Bank login timed out or was declined. Run login again to retry.");
        return code;
      } finally { clearTimeout(timer); }
    },
    close() { server.close(); server.closeAllConnections(); },
  };
}

function clientMetadata(profile, redirectUrl) {
  return {client_name:profile.clientName, redirect_uris:[redirectUrl], scope:profile.scope,
    token_endpoint_auth_method:"none", response_types:["code"], grant_types:["authorization_code","refresh_token"]};
}

const openBrowser = url => promisify(execFile)("/usr/bin/open",[url.href]).catch(() => {
  throw new Error("Could not open the bank login in your default browser.");
});

export async function loginBank(profile, store, {browse=openBrowser, request=fetch}={}) {
  const saved = store.load();
  const state = randomBytes(32).toString("hex");
  const callback = await loopback(state, saved ? Number(new URL(saved.redirectUrl).port) : 0);
  try {
    let client = saved?.client, verifier, code, tokens;
    const provider = {
      redirectUrl:callback.url, clientMetadata:clientMetadata(profile,callback.url), state:() => state,
      clientInformation:() => client, saveClientInformation:value => { client = value; },
      tokens:() => undefined, saveTokens:value => { checkGrant(profile,value); tokens = value; },
      saveCodeVerifier:value => { verifier = value; }, codeVerifier:() => verifier,
      async redirectToAuthorization(url) { await browse(url); code = await callback.wait(); },
      invalidateCredentials(scope) { if (scope === "all" || scope === "client") client = undefined; },
    };
    const options = {serverUrl:profile.url, scope:profile.scope, fetchFn:request};
    if (await auth(provider,options) !== "REDIRECT" || !code) throw new Error("Bank login did not return a code.");
    await auth(provider,{...options,authorizationCode:code});
    checkGrant(profile,tokens);
    store.save({client, tokens, redirectUrl:callback.url});
  } finally { callback.close(); }
}

export async function withBank(profile, store, run, request=fetch) {
  const record = store.load();
  checkGrant(profile,record?.tokens);
  const provider = {
    redirectUrl:record.redirectUrl, clientMetadata:clientMetadata(profile,record.redirectUrl),
    clientInformation:() => record.client, tokens:() => record.tokens,
    saveTokens(tokens) {
      // RFC 6749 allows unchanged scope to be omitted on refresh.
      const refreshed = {...tokens, scope:tokens.scope ?? record.tokens.scope};
      checkGrant(profile,refreshed);
      store.save({...record,tokens:refreshed});
      record.tokens = refreshed;
    },
    invalidateCredentials() { throw loginNeeded(profile.name); },
    saveCodeVerifier() { throw loginNeeded(profile.name); },
    redirectToAuthorization() { throw loginNeeded(profile.name); },
  };
  const client = new Client({name:"moneyfile",version:"0.1.0"});
  const transport = new StreamableHTTPClientTransport(new URL(profile.url),{authProvider:provider,fetch:request});
  try {
    await client.connect(transport);
    return await run(async (name,args) => {
      if (!profile.reads.has(name)) throw new Error("Unsupported bank read: " + name);
      const result = await client.callTool({name,arguments:args});
      const text = result.content?.find(item => item.type === "text")?.text;
      if (result.isError || !text) throw new Error(profile.name + " could not complete " + name + ".");
      const body = JSON.parse(text);
      const data = profile.name === "robinhood" ? body?.data : body;
      if (!data) throw new Error(profile.name + " returned no data for " + name + ".");
      return data;
    });
  } finally { await client.close(); }
}
