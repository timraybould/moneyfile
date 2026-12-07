import {execFileSync, spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {cents,openLedger,pacificDay,saveSnapshot} from "./ledger.mjs";

const service = "moneyfile.simplefin.bridge";
const hosts = new Set(["bridge.simplefin.org","beta-bridge.simplefin.org"]);
function bridgeURL(text, claim) {
  let url;
  try { url = new URL(text); } catch {}
  if (!url || url.protocol !== "https:" || !hosts.has(url.host) || url.search || url.hash ||
      (claim ? (!/^\/simplefin\/claim\/[\w.-]+$/.test(url.pathname) || url.username || url.password) :
        (!url.username || !url.password || !/^\/simplefin\/?$/.test(url.pathname))))
    throw new Error("Expected a SimpleFIN Bridge " + (claim ? "setup token." : "Access URL."));
  return url;
}

async function bridgeRequest(url, options, request) {
  let result;
  try { result = await request(url,{...options,redirect:"error",signal:AbortSignal.timeout(60000)}); }
  catch { throw new Error("Could not reach SimpleFIN Bridge."); }
  if (!result.ok) {
    const reason = {402:"Bridge subscription needs attention.",403:"Token is invalid, already claimed, or revoked.",429:"Request limit reached. Try again later."};
    throw new Error("SimpleFIN Bridge: " + (reason[result.status] ?? "HTTP " + result.status));
  }
  return result;
}

export async function claimToken(token,request=fetch) {
  const url = bridgeURL(Buffer.from(token.trim(),"base64").toString("utf8"),true);
  const res = await bridgeRequest(url,{method:"POST",body:""},request);
  return bridgeURL((await res.text()).trim(),false).href;
}

function accessFromKeychain() {
  const result = spawnSync("/usr/bin/security",["find-generic-password","-a","moneyfile","-s",service,"-w"],{encoding:"utf8"});
  if (result.status !== 0) throw new Error("SimpleFIN access is unavailable in Keychain. Run moneyfile simplefin connect.");
  return result.stdout.trim();
}

export async function connectFromClipboard() {
  const access = await claimToken(execFileSync("/usr/bin/pbpaste",{encoding:"utf8"}));
  // Feed the secret via stdin as hexadecimal so it never appears in a process argument.
  const input = "add-generic-password -U -a moneyfile -s " + service + " -X " + Buffer.from(access).toString("hex") + "\n";
  const result = spawnSync("/usr/bin/security",["-i"],{input,stdio:["pipe","ignore","ignore"]});
  if (result.status !== 0 || accessFromKeychain() !== access)
    throw new Error("Could not save the claimed credential. Generate a fresh Bridge setup token and retry.");
}

const daySeconds = 86400;
export function bridgeWindow(now=new Date()) {
  const endSeconds = Math.floor(now.getTime()/1000) + 1;
  const startSeconds = endSeconds - 45*daySeconds;
  return {startSeconds,endSeconds,start:pacificDay(new Date(startSeconds*1000)),end:pacificDay(now)};
}

export async function fetchBridge(access,window,request=fetch) {
  const url = bridgeURL(access,false);
  const auth = Buffer.from(decodeURIComponent(url.username) + ":" + decodeURIComponent(url.password)).toString("base64");
  url.username = url.password = "";
  url.pathname = "/simplefin/accounts";
  url.search = new URLSearchParams({version:"2","start-date":String(window.startSeconds),"end-date":String(window.endSeconds)});
  const result = await bridgeRequest(url,{headers:{Authorization:"Basic "+auth}},request);
  let data;
  try { data = await result.json(); } catch { throw new Error("SimpleFIN returned invalid account data."); }
  if (!Array.isArray(data?.accounts) || !Array.isArray(data.errlist) || !Array.isArray(data.connections))
    throw new Error("SimpleFIN returned an incomplete account set.");
  const notices = [...data.errlist,...(data.errors ?? [])];
  if (notices.length) throw new Error("Check SimpleFIN Bridge before syncing: " +
    notices.map(e=>clean(typeof e === "string" ? e : e.msg || e.code).replace(/https?:\/\/\S+/gi,"[Bridge link]")).join(" · "));
  return data;
}

function clean(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g," ").trim() : "";
}

export function bridgeAccounts(data) {
  const connections = new Map(data.connections.map(c=>[c.conn_id,c.org_name || c.name]));
  const seen = new Set();
  return data.accounts.map(raw=>{
    if (!raw.id || !raw.conn_id || !clean(raw.name)) throw new Error("SimpleFIN account is missing identity information.");
    const externalId = JSON.stringify([raw.conn_id,raw.id]);
    if (seen.has(externalId)) throw new Error("SimpleFIN returned a repeated account.");
    seen.add(externalId);
    const name = [clean(connections.get(raw.conn_id)),clean(raw.name)].filter(Boolean).join(" · ");
    return {externalId,name,raw};
  });
}

export function bridgeSnapshot({externalId,name,raw},kind,window) {
  if (raw.currency !== "USD") throw new Error("Only USD SimpleFIN accounts are supported.");
  if (!["credit_card","checking","savings"].includes(kind)) throw new Error("Unsupported SimpleFIN account type.");
  if (!Number.isSafeInteger(raw["balance-date"]) || raw["balance-date"] <= 0)
    throw new Error("Bridge has no dated balance for " + name + ". Try again after it refreshes.");
  cents(raw.balance);
  const rows = new Map();
  if (!Array.isArray(raw.transactions)) throw new Error("Missing transaction feed for " + name + ".");
  for (const tx of raw.transactions) {
    if (tx.pending === true || tx.posted === 0) continue;
    if (!Number.isSafeInteger(tx.posted) || tx.posted < 0) throw new Error("Invalid posted date in " + name + ".");
    if (tx.posted < window.startSeconds || tx.posted >= window.endSeconds) continue;
    if (!tx.id || rows.has(tx.id)) throw new Error("Invalid or repeated transaction ID in " + name + ".");
    const signed = cents(tx.amount);
    const merchant = clean(tx.payee);
    const description = clean(tx.description);
    let amount = tx.amount, type = "BANK_ACTIVITY";
    if (kind === "credit_card") {
      amount = signed < 0 ? tx.amount.slice(1) : signed > 0 ? "-" + tx.amount : "0";
      if (signed < 0) type = "PURCHASE";
      else if (/^recurring automatic payment$/i.test(description) ||
          /\b(?:autopay payment|payment received|payment thank you|payment - thank you|online payment)\b/i.test(description))
        type = "PAYMENT";
      else if (/\b(?:refund|returned purchase|purchase return)\b/i.test(description)) type = "REFUND";
      else type = "CARD_CREDIT"; // A credit can be a repayment, refund or adjustment.
    }
    rows.set(tx.id,{date:new Date(tx.posted*1000).toISOString(),amount,type,status:"POSTED",merchant:merchant || null,description});
  }
  return {id:"simplefin:"+createHash("sha256").update(externalId).digest("hex"), externalId, source:"simplefin",
    name,kind,rows,postedOnly:true,confirmedCoverage:false,currentBalance:raw.balance,
    observedAt:new Date(raw["balance-date"]*1000).toISOString()};
}

export async function syncBridgeReport(select, {path, access, request, now, selectNew=false}={}) {
  const db = openLedger(path);
  try {
    const window = bridgeWindow(now);
    const {revision} = db.prepare("SELECT revision FROM sync_state").get();
    const known = new Map(db.prepare(`SELECT s.external_key AS external_id,a.kind FROM sources s
      JOIN accounts a ON a.id=s.account_id WHERE s.connection_id='simplefin' AND s.primary_activity=1`).all()
      .map(r=>[r.external_id,r.kind]));
    const offered = bridgeAccounts(await fetchBridge(access ?? accessFromKeychain(),window,request));
    const snapshots = [];
    for (const a of offered) {
      let kind = known.get(a.externalId);
      if (!kind && (selectNew || !known.size) && a.raw.currency === "USD") kind = await select(a.name);
      if (kind) snapshots.push(bridgeSnapshot(a,kind,window));
    }
    const missing = [...known.keys()].filter(key=>!offered.some(a=>a.externalId===key)).length;
    if (!snapshots.length) return {accounts:[],missing,requestedDays:45};
    const report = saveSnapshot(db,{...window,revision},snapshots);
    return {accounts:report,missing,requestedDays:45};
  } finally {db.close();}
}

export function bridgeReportText({accounts,missing}) {
  if (!accounts.length) return "No selected SimpleFIN accounts were available to import.";
  return ["SimpleFIN · posted transactions",
    ...accounts.map(r=>r.name+" · "+r.added+" added, "+r.updated+" updated"),
    ...(missing ? [missing+" previously linked account(s) absent from this response."] : []),
    "Requested 45 days. Available history depends on the institution."].join("\n");
}

export async function syncBridge(select, options) {
  return bridgeReportText(await syncBridgeReport(select,options));
}
