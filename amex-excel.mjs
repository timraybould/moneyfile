import { cleanText, dollarCents, statementDay } from "./bank-export.mjs";

const fields = {
  Category:"category", "Extended Details":"extended", "Appears On Your Statement As":"statementName",
  Address:"address", "City/State":"cityState", "Zip Code":"postalCode", Country:"country", "Card Member":"cardMember",
};
const required = ["Date","Description","Amount","Reference","Account #"];
const known = new Set([...required,...Object.keys(fields),"Currency","Status"]);

export function amexTransactions(sheet) {
  const headerIndex = sheet.findIndex(row => required.every(title => row.includes(title)));
  if (headerIndex < 0) throw new Error("Expected an Amex activity export with Date, Description, Amount, Reference and Account #.");
  const header = sheet[headerIndex];
  const columns = new Map();
  for (const [i,title] of header.entries()) {
    if (!title) continue;
    if (typeof title !== "string" || columns.has(title)) throw new Error("Expected distinct text column headers in the Amex export.");
    columns.set(title,i);
  }
  const rows = [];
  let pending = 0;
  for (let i = headerIndex+1; i < sheet.length; i++) {
    const cells = sheet[i];
    if (cells.every(c => c == null || c === "")) continue;
    const cell = title => cells[columns.get(title)];
    try {
      if (columns.has("Currency") && cell("Currency") !== "USD") throw new Error("Only USD exports are supported.");
      if (columns.has("Status")) {
        if (/^pending$/i.test(cell("Status"))) { pending++; continue; }
        if (!/^(posted|completed|cleared|settled)$/i.test(cell("Status"))) throw new Error("Unrecognized posting status.");
      }
      // Excel rounds long numeric identifiers. Require the bank's original text.
      const ref = cell("Reference");
      const id = typeof ref === "string" && ref.trim().replace(/^'|'$/g,"");
      if (!id || !/^\d+$/.test(id)) throw new Error("Expected the original Amex Reference stored as text.");
      const date = cell("Date");
      const day = statementDay(date instanceof Date ? date.toISOString().slice(0,10) : String(date));
      const name = cleanText(String(cell("Description") ?? ""));
      if (!name) throw new Error("Missing transaction description.");
      const value = -dollarCents(String(cell("Amount") ?? ""));
      const details = {description:name};
      const annotations = [];
      for (const [title,index] of columns) {
        const content = cleanText(String(cells[index] ?? ""));
        if (!content) continue;
        if (Object.hasOwn(fields,title)) details[fields[title]] = content;
        else if (!known.has(title)) annotations.push([cleanText(title),content]);
      }
      if (annotations.length) details.annotations = annotations;
      rows.push({day,id,name,value,details});
    } catch (error) { throw new Error("Amex worksheet row "+(i+1)+" · "+error.message); }
  }
  return {kind:"credit_card",amexCard:true,excel:true,rows,pending,signed:false};
}

export async function readAmexExcel(buffer) {
  const {readSheet} = await import("read-excel-file/node");
  let sheet;
  try { sheet = await readSheet(buffer,"Transaction Details",{worker:false}); }
  catch { throw new Error("Choose an Amex .xlsx activity export containing the Transaction Details sheet."); }
  return amexTransactions(sheet);
}
