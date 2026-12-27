/**
 * Which help pages does this piece of work touch? Lists the help pages, and the pictures to retake, for the
 * screens whose code changed (docs/crm/modules/help-centre.md: a change isn't finished until its help page is).
 *   npx tsx scripts/help/affected.ts                    changes since the last commit, new files included
 *   npx tsx scripts/help/affected.ts --since <commit>   changes since that commit
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { helpArticles } from "../../src/lib/help/content";
import { allBlocks } from "../../src/lib/help/parse";

const ROOT = process.cwd();
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean);
const since = process.argv.includes("--since") ? process.argv[process.argv.indexOf("--since") + 1] : "HEAD";
if (!since) throw new Error("Give a commit after --since.");
const changed = new Set([...git("diff", "--name-only", since), ...git("ls-files", "--others", "--exclude-standard")].filter((file) => /^src\/.*\.(tsx?|css)$/.test(file)));

const isFile = (file: string) => existsSync(file) && statSync(file).isFile();
function resolve(from: string, name: string): string | null {
  const base = name.startsWith("@/") ? path.join("src", name.slice(2)) : name.startsWith(".") ? path.join(path.dirname(from), name) : null;
  if (!base) return null;
  return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")].find((file) => isFile(path.join(ROOT, file))) ?? null;
}
const importsOf = new Map<string, string[]>();
function imports(file: string): string[] {
  let found = importsOf.get(file);
  if (!found) {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    found = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].flatMap((match) => resolve(file, match[1]!) ?? []);
    importsOf.set(file, found);
  }
  return found;
}
function everythingUnder(start: string[]) {
  const seen = new Set(start), queue = [...start];
  for (let file = queue.pop(); file; file = queue.pop()) for (const next of imports(file)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  return seen;
}

const screens = new Map<string, string>();
(function walk(folder: string, address: string) {
  for (const entry of readdirSync(path.join(ROOT, folder), { withFileTypes: true })) {
    if (entry.isDirectory()) walk(path.join(folder, entry.name), entry.name.startsWith("(") ? address : `${address}/${entry.name}`);
    else if (entry.name === "page.tsx") screens.set(address || "/", path.join(folder, entry.name));
  }
})("src/app", "");

const pages = helpArticles();
const touched = new Map<string, Set<string>>(), reach = new Map<string, number>();
for (const [screen, file] of screens) {
  const files = [...everythingUnder([file])].filter((name) => changed.has(name));
  for (const name of files) reach.set(name, (reach.get(name) ?? 0) + 1);
  if (files.length) touched.set(screen, new Set(files));
}
// A file nearly every screen uses says nothing about one page: those are listed once.
const shared = [...reach].filter(([, count]) => count > screens.size * 0.4).map(([file]) => file);
const frame = [...everythingUnder(["src/app/dashboard/layout.tsx"])].filter((file) => changed.has(file) && !shared.includes(file) && /components\/layout|navigation/.test(file));

let listed = 0;
for (const page of pages) {
  const why = new Set(page.screens.flatMap((screen) => [...(touched.get(screen) ?? [])].filter((file) => !shared.includes(file))));
  if (!why.size) continue;
  listed += 1;
  const pictures = allBlocks(page.blocks).flatMap((block) => block.kind === "image" ? [block.id] : []);
  console.log(`\n${page.title}  (src/help/articles/${page.path}.md)`);
  console.log(`  changed: ${[...why].slice(0, 6).join(", ")}${why.size > 6 ? ` and ${why.size - 6} more` : ""}`);
  if (pictures.length) console.log(`  retake:  node scripts/help/shots.cjs ${pictures.join(" ")}`);
}
console.log(`\n${listed ? `${listed} help page${listed === 1 ? "" : "s"} to check.` : "No help page explains a screen that changed."}`);
if (shared.length) console.log(`Used by nearly every screen, so look at a few pictures from each section: ${shared.join(", ")}`);
if (frame.length) console.log(`The menu or the top bar changed, so retake the full-screen pictures: ${frame.join(", ")}`);
