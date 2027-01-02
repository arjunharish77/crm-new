#!/usr/bin/env node
// How fast pages open for people, from the server's log (FE-15, audit of January 2027). Reads log lines from standard
// input and prints one row per page; the page's ids, and who it was, are never in it.
//   docker compose … logs --since 168h --no-log-prefix web | node scripts/page-speed-report.js
const readline = require("readline");

const pages = new Map();
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const start = line.indexOf("{");
  if (start < 0 || !line.includes('"page.speed"')) return;
  let entry;
  try { entry = JSON.parse(line.slice(start)); } catch { return; }
  if (entry.msg !== "page.speed" || typeof entry.page !== "string") return;
  if (!pages.has(entry.page)) pages.set(entry.page, []);
  pages.get(entry.page).push(entry);
});

/** Three of four people had this or better. */
function typical(rows, key) {
  const values = rows.map((row) => row[key]).filter((value) => typeof value === "number").sort((a, b) => a - b);
  return values.length ? values[Math.min(values.length - 1, Math.ceil(values.length * 0.75) - 1)] : null;
}

rl.on("close", () => {
  if (!pages.size) { console.log("No measured page in these lines."); return; }
  const columns = [["page", 48], ["opened", 7], ["first ms", 9], ["largest ms", 11], ["press ms", 9], ["jump", 6], ["calls", 6], ["script KB", 10]];
  console.log("Three of four people had this or better.\n" + columns.map(([name, width]) => name.padEnd(width)).join(" "));
  const show = (value) => (value === null ? "-" : String(value));
  for (const [page, rows] of [...pages].sort((a, b) => b[1].length - a[1].length)) {
    const cells = [page, String(rows.length), ...["fcp", "lcp", "inp", "cls", "calls", "scriptKb"].map((key) => show(typical(rows, key)))];
    console.log(cells.map((cell, index) => cell.padEnd(columns[index][1])).join(" "));
  }
});
