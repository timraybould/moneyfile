// Decode one posted USD transaction export. Keep dates as statement calendar days.
import { cents } from "./ledger.mjs";
import { createHash } from "node:crypto";

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function cleanText(text) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
}

export function statementDay(value) {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (us) value = [us[3], us[1].padStart(2, "0"), us[2].padStart(2, "0")].join("-");
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value)
    throw new Error("Expected a valid YYYY-MM-DD or US M/D/YYYY date.");
  return value;
}

export function dollarCents(value) {
  let text = value.trim();
  if (/^\(.+\)$/.test(text)) text = "-" + text.slice(1, -1);
  if (!/^[+-]?\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text))
    throw new Error("Expected a USD amount with at most two decimal places.");
  return cents(text.replace(/[$,+]/g, ""));
}

function csvRecords(text) {
  const records = [];
  let row = [], field = "", quoted = false, closed = false;
  const endField = () => { row.push(field.trim()); field = ""; closed = false; };
  const endRow = () => { endField(); if (row.some(Boolean)) records.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i+1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (c === ",") endField();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i+1] === "\n") i++;
      endRow();
    } else if (c === '"' && !field && !closed) quoted = true;
    else if (closed || c === '"') throw new Error("Malformed quoted CSV field.");
    else field += c;
  }
  if (quoted) throw new Error("Unclosed quoted CSV field.");
  endRow();
  return records;
}

function csvExport(text) {
  const [header = [], ...records] = csvRecords(text);
  const keys = header.map(key => key.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const col = (...names) => names.map(name => keys.indexOf(name)).find(i => i >= 0);
  const date = col("posteddate","postingdate","postdate","date","transactiondate");
  const description = col("description","transactiondescription","payee","merchant","name","memo");
  const signed = col("amount","transactionamount");
  const debit = col("debit","debits","withdrawal","withdrawals","charge","charges");
  const credit = col("credit","credits","deposit","deposits");
  const split = debit != null && credit != null;
  const id = col("fitid","transactionid"), currency = col("currency","currencycode"), status = col("status","transactionstatus");
  if (keys.filter((k,i) => k && keys.indexOf(k) !== i).length || date == null || description == null || (!split && signed == null))
    throw new Error("CSV needs unique headers for date, description, and either amount or separate debit and credit columns.");
  const accountColumn = col("account","accountid","accountnumber");
  if (accountColumn != null && new Set(records.map(r => r[accountColumn])).size > 1)
    throw new Error("Export one account at a time.");
  const rows = [];
  let pending = 0;
  for (const [i, record] of records.entries()) {
    try {
      if (record.length !== header.length) throw new Error("Column count differs from the header.");
      if (currency != null && record[currency].toUpperCase() !== "USD") throw new Error("Only USD exports are supported.");
      if (status != null) {
        if (record[status].toLowerCase() === "pending") { pending++; continue; }
        if (!/^(posted|completed|cleared|settled)$/i.test(record[status])) throw new Error("Unrecognized posting status.");
      }
      let value;
      if (split) {
        const out = dollarCents(record[debit] || "0"), incoming = dollarCents(record[credit] || "0");
        if ((!record[debit] && !record[credit]) || out < 0 || incoming < 0 || (out && incoming))
          throw new Error("Expected one unsigned debit or credit.");
        value = incoming - out;
      } else value = dollarCents(record[signed]);
      const name = cleanText(record[description]);
      if (!name) throw new Error("Missing description.");
      if (id != null && !record[id]) throw new Error("Missing transaction ID in the ID column.");
      rows.push({day:statementDay(record[date]), name, value, id:record[id] || null});
    } catch (error) { throw new Error("CSV record " + (i + 2) + " · " + error.message); }
  }
  return {rows, pending, signed:!split};
}

function ofxExport(text) {
  // OFX 1.x SGML may omit closing tags on scalar values. Containers still
  // require closing tags. OFX 2.x XML and QFX use the same statement fields.
  const tags = (body, tag) => [...body.matchAll(new RegExp("<"+tag+">([\\s\\S]*?)</"+tag+">","gi"))].map(m => m[1]);
  const field = (body, tag) => {
    const values = [...body.matchAll(new RegExp("<"+tag+">([^<]*)","gi"))];
    if (values.length > 1) throw new Error("Repeated OFX field " + tag + ".");
    return (values[0]?.[1] ?? "").trim();
  };
  text = text.replace(/<!--[\s\S]*?-->/g,"");
  if (!/<\/OFX>\s*$/i.test(text) || /<!DOCTYPE|<!ENTITY|<!\[CDATA\[|<INVSTMTRS>|<CORRECTFITID>|<CORRECTACTION>/i.test(text))
    throw new Error("Expected a complete bank or card OFX/QFX export without corrections.");
  const statements = [...tags(text,"STMTRS"), ...tags(text,"CCSTMTRS")];
  if (statements.length !== 1 || (text.match(/<(?:CC)?STMTRS>/gi) || []).length !== 1)
    throw new Error("Export one bank or credit card account at a time.");
  const [stmt] = statements;
  const lists = tags(stmt,"BANKTRANLIST");
  if (field(stmt,"CURDEF").toUpperCase() !== "USD" || lists.length !== 1 || /<(?:ORIG)?CURRENCY>/i.test(lists[0]))
    throw new Error("Expected one USD posted transaction list.");
  const card = /<CCSTMTRS>/i.test(text);
  const accounts = tags(stmt, card ? "CCACCTFROM" : "BANKACCTFROM");
  const [account] = accounts;
  if (accounts.length !== 1 || !field(account,"ACCTID")) throw new Error("Expected one OFX account identifier.");
  const kind = card ? "credit_card" : ({CHECKING:"checking",SAVINGS:"savings",MONEYMRKT:"savings"})[field(account,"ACCTTYPE").toUpperCase()];
  if (!kind) throw new Error("Choose an export for a checking, savings or credit card account.");
  const entries = tags(lists[0],"STMTTRN");
  if (entries.length !== (lists[0].match(/<STMTTRN>/gi) || []).length) throw new Error("Incomplete OFX transaction.");
  const decode = v => cleanText(v.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (_, k) =>
    k[0] === "#" ? String.fromCodePoint(k[1].toLowerCase() === "x" ? parseInt(k.slice(2),16) : Number(k.slice(1))) :
      ({amp:"&",lt:"<",gt:">",quot:'"',apos:"'"})[k.toLowerCase()]));
  const rows = entries.map((entry, i) => {
    const id = field(entry,"FITID"), name = decode(field(entry,"NAME") || field(entry,"MEMO"));
    const date = /^(\d{4})(\d\d)(\d\d)(?:\d{6}(?:\.\d+)?(?:\[[^\]]+\])?)?$/.exec(field(entry,"DTPOSTED"));
    if (!date || !id || !name) throw new Error("Missing date, FITID or description in OFX transaction " + (i+1) + ".");
    const dollars = field(entry,"TRNAMT").replace(/(\.\d\d)0+$/,"$1");
    return {id, name, day:statementDay(date.slice(1).join("-")), value:dollarCents(dollars), type:field(entry,"TRNTYPE").toUpperCase()};
  });
  const [fi = ""] = tags(text,"FI");
  return {kind, amexCard:card && /^(?:AMEX|American Express)$/i.test(field(fi,"ORG")), binding:digest([card,field(account,"BANKID"),field(fi,"FID"),field(account,"ACCTID")]), rows, signed:false,
    pending:(stmt.match(/<STMTTRNP>/gi) || []).length};
}

export function parseExport(buffer, extension) {
  if (![".csv",".ofx",".qfx"].includes(extension)) throw new Error("Choose a .csv, .ofx or .qfx transaction export.");
  let text;
  try { text = new TextDecoder("utf-8",{fatal:true}).decode(buffer); }
  catch {
    if (extension === ".csv" || !/(?:CHARSET:\s*1252|encoding=["'](?:windows-1252|iso-8859-1)["'])/i.test(buffer.subarray(0,512).toString("ascii")))
      throw new Error("Save the export as UTF-8 or use a supported OFX encoding.");
    text = new TextDecoder("windows-1252").decode(buffer);
  }
  return extension === ".csv" ? csvExport(text) : ofxExport(text);
}
