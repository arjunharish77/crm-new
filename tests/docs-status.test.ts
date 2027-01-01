import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The module docs said "not released" about work that had been live for days (audit of January 2027, DOC-05). The
// one place that says what runs is "Currently running" in docs/LEDGER.md; every other doc names a release that is in
// its table. What is not live yet is called "committed, not deployed" or a later status of WORKING_RULES section 10.
const DOCS = path.join(process.cwd(), "docs");
const read = (file: string) => readFileSync(path.join(DOCS, file), "utf8");
const ledger = read("LEDGER.md");
const table = ledger.slice(ledger.indexOf("## Production release history"), ledger.indexOf("## Old ledgers"));
const modules = readdirSync(path.join(DOCS, "crm/modules")).filter((file) => file.endsWith(".md")).map((file) => `crm/modules/${file}`);

describe("what the docs say about releases", () => {
  it("has the running version and its rollback in the release table", () => {
    const running = /\*\*Currently running[^*]*\*\* CRM `(sha-[0-9a-f]+)`, rollback `(sha-[0-9a-f]+)`/.exec(table);
    expect(running).not.toBeNull();
    const rows = [...table.matchAll(/^\| .*?`(sha-[0-9a-f]+)`/gm)].map((match) => match[1]);
    expect(rows.at(-1)).toBe(running![1]);
    expect(rows).toContain(running![2]);
  });

  it("names only releases that were deployed", () => {
    const unknown = modules.flatMap((file) => [...read(file).matchAll(/deployed [^|\n]{0,40}?`(sha-[0-9a-f]{7,8})`/g)].filter((match) => !table.includes(match[1]!)).map((match) => `${file}: ${match[1]}`));
    expect(unknown).toEqual([]);
  });

  it("doesn't leave \"not released\" in a module doc", () => {
    const left = modules.flatMap((file) => read(file).split("\n").flatMap((line, index) => /not released|waits? for the release|\| none yet \|/i.test(line) ? [`${file}:${index + 1}`] : []));
    expect(left).toEqual([]);
  });
});
