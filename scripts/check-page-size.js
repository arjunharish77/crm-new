#!/usr/bin/env node
// The script each page needs before it can be used, from a production build, against a budget (FE-15, audit of January
// 2027). Fails when a page has grown past its budget, so that it is seen in the release that does it.
//   node scripts/check-page-size.js [--all] [build folder, .next unless given]
// The budget: scripts/page-size-budget.json, in kilobytes as sent (gzip). Raise a number only on purpose, with the reason
// in docs/LEDGER.md; first see whether the new piece can load when it is used (docs/crm/DESIGN_SYSTEM.md §8).
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const args = process.argv.slice(2);
const all = args.includes("--all");
const build = path.resolve(args.find((arg) => !arg.startsWith("--")) ?? ".next");
const chunks = path.join(build, "static/chunks");

const sizes = new Map();
function kilobytes(file) {
  if (!sizes.has(file)) sizes.set(file, zlib.gzipSync(fs.readFileSync(path.join(build, file)), { level: 6 }).length / 1024);
  return sizes.get(file);
}

// Webpack names a file's pieces at its start, and what an entry waits for as `.O(0,[ids],…)`.
function filesByPiece() {
  const found = new Map();
  for (const name of fs.readdirSync(chunks)) {
    if (!name.endsWith(".js")) continue;
    const match = /push\(\[\[([0-9e, ]+)\]/.exec(fs.readFileSync(path.join(chunks, name), "utf8").slice(0, 400));
    for (const id of match ? match[1].split(",") : []) found.set(String(Number(id)), `static/chunks/${name}`);
  }
  return found;
}

function neededPieces(file) {
  const ids = new Set();
  for (const match of fs.readFileSync(path.join(build, file), "utf8").matchAll(/\.O\(0,\[([0-9a-fx,"' ]*)\]/g)) {
    for (const part of match[1].split(",")) {
      const id = part.trim();
      if (id) ids.add(/^["']/.test(id) ? id.replace(/["']/g, "") : String(Number(id)));
    }
  }
  return ids;
}

function entryFiles(folder, out = []) {
  for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, item.name);
    if (item.isDirectory()) entryFiles(full, out);
    else if (item.name.endsWith(".js")) out.push(full);
  }
  return out;
}

/** Route -> kilobytes: the page, every layout above it, and what they wait for. */
function measure() {
  const byPiece = filesByPiece();
  const roots = JSON.parse(fs.readFileSync(path.join(build, "build-manifest.json"), "utf8")).rootMainFiles;
  const app = path.join(chunks, "app");
  const entries = new Map();
  for (const full of entryFiles(app)) {
    const inside = path.relative(app, full);
    const folder = path.dirname(inside) === "." ? "" : path.dirname(inside);
    entries.set(`${folder}|${path.basename(inside).split("-")[0]}`, path.relative(build, full));
  }
  const pages = [];
  for (const [key, file] of entries) {
    const [folder, kind] = key.split("|");
    if (kind !== "page") continue;
    const needed = new Set(roots);
    const add = (entry) => {
      needed.add(entry);
      for (const id of neededPieces(entry)) if (byPiece.has(id)) needed.add(byPiece.get(id));
    };
    const parts = folder ? folder.split(path.sep) : [];
    for (let depth = 0; depth <= parts.length; depth += 1) {
      const layout = entries.get(`${parts.slice(0, depth).join(path.sep)}|layout`);
      if (layout) add(layout);
    }
    add(file);
    const route = `/${parts.filter((part) => !/^\(.*\)$/.test(part)).join("/")}`;
    pages.push({ route, size: Math.round([...needed].reduce((sum, item) => sum + kilobytes(item), 0)) });
  }
  return pages.sort((a, b) => b.size - a.size);
}

/** The budget of the longest address that fits: "/dashboard/reports" also counts for what is under it. */
function budgetFor(route, budget) {
  const fits = Object.keys(budget).filter((start) => route === start || start === "/" || route.startsWith(`${start}/`));
  return budget[fits.sort((a, b) => b.length - a.length)[0]];
}

const budget = JSON.parse(fs.readFileSync(path.join(__dirname, "page-size-budget.json"), "utf8"));
const pages = measure();
// A build tool that names its files in another way would otherwise pass with nothing measured.
if (pages.length < 100 || pages[0].size < 200) {
  console.error(`Only ${pages.length} pages found in ${build}: this script no longer understands the build.`);
  process.exit(1);
}
const over = pages.filter((page) => page.size > budgetFor(page.route, budget));
for (const page of all ? pages : over) console.log(`${String(page.size).padStart(5)} KB of ${budgetFor(page.route, budget)}  ${page.route}${page.size > budgetFor(page.route, budget) ? "  TOO LARGE" : ""}`);
if (over.length) {
  console.error(`\n${over.length} of ${pages.length} pages need more script than their budget (scripts/page-size-budget.json).`);
  process.exit(1);
}
console.log(`${pages.length} pages within their budget; the largest needs ${pages[0].size} KB (${pages[0].route}).`);
