import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { liveLead } from "@/lib/server/live-lead";
import { leadIdsWithNumberSql } from "@/lib/server/telephony-lead-match";

// Audit of January 2027, INT-07 and CQ-02: a merge keeps the merged-away lead's row with its phone and email,
// and three look-ups by phone counted that row as a second lead. Every statement under src/lib that finds
// leads by phone or email has to use the one "live lead" fragment (src/lib/server/live-lead.ts), or be listed
// below with the reason it reads merged-away rows on purpose.

const ROOT = join(__dirname, "..");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? files(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []);

/** Reads the table "Lead". */
const READS_LEAD = /(?:from|join)\s+"Lead"/i;
/** Compares a phone or an email with something: `phone = $2`, `lower(btrim(l.email)) = any(...)`, the indexed digits expression. */
const BY_PHONE_OR_EMAIL = /(?:\b(?:\w+\.)?"?(?:phone|email)"?(?:\s*,\s*'[^']*'|\))*|\$\{LEAD_PHONE_DIGITS_SQL\}|\$\{duplicateFieldSql\("(?:phone|email)"\)\})\s*(?:=|in\b|i?like\b|~)/i;

/** Statements that read merged-away leads on purpose, or that spell the two conditions out themselves. `has`: a piece of the statement. */
const ALLOWED: Array<{ file: string; has: string; why: string }> = [
  { file: "src/lib/server/contact-flags.ts", has: `lower(btrim(email)) = any($2::text[])`, why: "Do not Email is set on, and read from, every row with the address: an opt-out on a merged-away lead still counts" },
  { file: "src/lib/server/contact-flags.ts", has: `regexp_replace(phone, '[^0-9]', '', 'g') = $2 and "\${flag}" = true`, why: "Do not Call, SMS or WhatsApp on any row with the number stops the call or message, a merged-away row included" },
  { file: "src/lib/server/capture/results-send.ts", has: `as "emailFlagged"`, why: "the same do-not-contact rule, before a result is sent to an ad platform; the statement reads \"mergedIntoId\" itself" },
  { file: "src/lib/repositories/privacy-postgres.ts", has: `with recursive found as`, why: "a privacy request finds every row of the person, and follows \"mergedIntoId\" to the merged-away ones" },
  { file: "src/lib/server/application-import.ts", has: `lower(btrim(email)) = any($3::text[])`, why: "spells both conditions out itself (written before the fragment)" },
  { file: "src/lib/server/capture/capture.ts", has: `\${duplicateFieldSql("phone")} = $2`, why: "spells both conditions out itself (written before the fragment)" },
  { file: "src/lib/server/import-duplicates.ts", has: `lower(btrim(email)) = lower(btrim($1))`, why: "names \"mergedIntoId\" itself; an import's duplicate check" },
  { file: "src/lib/server/import-duplicates.ts", has: `lower(btrim(l.email)) in (select key from keys)`, why: "names \"mergedIntoId\" itself; an import's duplicate check" },
];

type Found = { file: string; line: number; sql: string };
function lookUps(): Found[] {
  const found: Found[] = [];
  for (const path of files(join(ROOT, "src/lib"))) {
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(/`((?:[^`\\]|\\.)*)`/g)) {
      const sql = match[1];
      if (READS_LEAD.test(sql) && BY_PHONE_OR_EMAIL.test(sql)) found.push({ file: relative(ROOT, path), line: text.slice(0, match.index).split("\n").length, sql });
    }
  }
  return found;
}

describe("one definition of a live lead", () => {
  it("is not deleted and not merged, with or without the table's alias", () => {
    expect(liveLead()).toBe(`"deletedAt" is null and "mergedIntoId" is null`);
    expect(liveLead("l")).toBe(`l."deletedAt" is null and l."mergedIntoId" is null`);
  });

  it("is used by every statement in src/lib that finds leads by phone or email", () => {
    const all = lookUps();
    // The scan itself still sees the look-ups it was written for.
    for (const file of ["src/lib/server/telephony-lead-match.ts", "src/lib/server/portals/accounts.ts"]) {
      expect(all.some((entry) => entry.file === file), `${file} is scanned`).toBe(true);
    }
    const allowed = (entry: Found) => ALLOWED.some((rule) => rule.file === entry.file && entry.sql.includes(rule.has));
    const without = all.filter((entry) => !/\$\{liveLead\((?:"\w+")?\)\}/.test(entry.sql) && !allowed(entry));
    expect(without.map((entry) => `${entry.file}:${entry.line} reads "Lead" by phone or email without \${liveLead()}: ${entry.sql.replace(/\s+/g, " ").slice(0, 120)}`)).toEqual([]);
  });

  it("keeps no exception that matches nothing", () => {
    const all = lookUps();
    expect(ALLOWED.filter((rule) => !all.some((entry) => entry.file === rule.file && entry.sql.includes(rule.has))).map((rule) => `${rule.file}: ${rule.has}`)).toEqual([]);
  });

  // A number only the merged-away lead had belongs to the kept lead (release C): one statement says so for all of them.
  it("asks one place whose number an incoming call or WhatsApp message has", () => {
    for (const file of ["telephony-lead-match.ts", "whatsapp/store.ts", "inbound-caller-context.ts", "telephony-agents.ts", "telephony-settings.ts", "voice-bot-calls.ts"]) {
      expect(readFileSync(join(ROOT, "src/lib/server", file), "utf8"), file).toContain("= any(${leadIdsWithNumberSql()})");
    }
    const sql = leadIdsWithNumberSql().replace(/\s+/g, " ");
    expect(sql).toContain("and not exists (select 1 from own)"); // a lead that has the number today comes first
    expect(sql).toContain(`and l.id = merged.id and ${liveLead("l")})`); // and only a live lead is ever the answer
  });

  it("writes the phone look-up with the indexed digits expression, so \"Lead_dup_phone_idx\" still serves it", () => {
    const indexed = readFileSync(join(ROOT, "migrations/0117_duplicate_rules_performance.sql"), "utf8").match(/create index if not exists "Lead_dup_phone_idx" on "Lead" \("tenantId", (.+)\);/)?.[1];
    expect(indexed).toBeTruthy();
    expect(leadIdsWithNumberSql()).toContain(`where "tenantId" = $1 and ${liveLead()} and ${indexed} = $2`);
    expect(leadIdsWithNumberSql()).toContain(`"mergedIntoId" is not null and ${indexed} = $2`);
  });
});
