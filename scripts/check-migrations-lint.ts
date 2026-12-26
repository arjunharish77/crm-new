#!/usr/bin/env tsx
// A check of the migration files themselves (old checklist item 149). It reads migrations/*.sql and
// never connects to a database; scripts/check-migrations-applied.js is the other half (applied and
// unchanged on a database).
//
//   npx tsx scripts/check-migrations-lint.ts                    every file; exit 1 on a problem
//   npx tsx scripts/check-migrations-lint.ts --since <git ref>  also: files of that commit are still
//                                                               here and unchanged, and every new file
//                                                               is numbered after them
//   npx tsx scripts/check-migrations-lint.ts --json             the result as JSON
//
// The rules come from how this project's migrations are written and run (0165 to 0211 are the style):
//   - the runner (scripts/db-migrate-local.js) applies files in name order, each in ONE transaction with a
//     lock timeout, and records each by file name. So: one file per number, no gaps, the name pattern, no
//     transaction control and nothing that can't run inside a transaction (CREATE INDEX CONCURRENTLY);
//   - every file since 0165 sets `set local lock_timeout` and `set local statement_timeout`;
//   - every file since 0165 says "Idempotent": `if not exists`, `drop ... if exists` first, `or replace`;
//   - an index on a table that already has rows makes writers wait while it is built. 0194 and 0204 say
//     what to do: `create index if not exists`, and build it beforehand with CREATE INDEX CONCURRENTLY
//     when the table is large. The file has to say which it is;
//   - production data matters since 16 Dec 2026 (docs/WORKING_RULES.md section 5): a statement that removes
//     data (drop table, drop column, truncate, delete or update with no where) or rewrites a table needs
//     a reason written beside it.
//
// Accepting an exception:
//   - in a NEW file, a comment directly above the statement (or inside it):
//         -- migration-lint: allow drop-column: copied to "newColumn" by 0213, read by nothing since sha-abc
//     The reason is required. For a rule about the whole file (timeouts) the comment can be anywhere.
//   - for a RELEASED file (it can't be edited: the ledger keeps its checksum), an entry in
//     RELEASED_EXCEPTIONS below, with the reason.
// Duplicate numbers, gaps, names and order can't be allowed by a comment.
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import path from "path";

export const RULES = {
  "file-name": "The file name is NNNN_words_in_lower_case.sql (four digits; the runner applies files in name order).",
  "duplicate-number": "Two files have the same number.",
  gap: "A number is missing from the sequence.",
  "retired-number": "The number was left unused by a released sequence and must stay unused.",
  "out-of-order": "A new file is numbered at or below a file that is already released.",
  "released-changed": "A released file was changed or removed.",
  "drop-table": "Dropping a table removes its rows for good.",
  "drop-column": "Dropping a column removes its values for good, and the previous release may still read it.",
  truncate: "TRUNCATE removes every row.",
  "delete-without-where": "DELETE with no WHERE removes every row.",
  "update-without-where": "UPDATE with no WHERE rewrites every row.",
  "table-rewrite": "The statement rewrites the whole table while nothing else can use it.",
  "index-on-existing-table": "An index on a table that already exists is built while writes to the table wait.",
  "cannot-run-in-transaction": "The statement can't run inside the runner's transaction.",
  "transaction-control": "The runner owns the transaction; a file must not begin, commit or roll back.",
  timeouts: "The file doesn't set `set local lock_timeout` and `set local statement_timeout` (the header of every file since 0165).",
  "not-idempotent": "The statement fails or repeats its effect when it runs a second time.",
  marker: "A `migration-lint: allow` comment is wrong.",
} as const;
export type RuleId = keyof typeof RULES;

/** Rules a comment in the file can never allow. */
const STRUCTURE_RULES: ReadonlySet<RuleId> = new Set<RuleId>(["file-name", "duplicate-number", "gap", "retired-number", "out-of-order", "released-changed", "marker"]);
const FILE_LEVEL_RULES: ReadonlySet<RuleId> = new Set<RuleId>(["timeouts"]);

export type LintProblem = { file: string; line: number | null; rule: RuleId; message: string };
export type AcceptedException = { file: string; line: number | null; rule: RuleId; reason: string; by: "comment" | "list" };

type Numbers = Array<number | [number, number]>;
type ReleasedException = { rule: RuleId; numbers: Numbers; reason: string };

// Released files that break a rule, by number, each with the reason it is accepted. A released file is
// never edited, so this list is the only way to accept one. Don't add a file that isn't released yet:
// give it a comment marker instead.
export const RELEASED_EXCEPTIONS: ReleasedException[] = [
  // ---- the sequence itself (docs/crm/CRM.md, Database)
  { rule: "duplicate-number", numbers: [15], reason: "0015_file_storage.sql and 0015_pre_vps_cleanup.sql were both released in Sep 2026; the ledger keeps them by full file name, so both are applied everywhere." },
  { rule: "gap", numbers: [174, 192], reason: "Never used: the Communications P1-P3 release went out without them (LEDGER, 15 Dec 2026)." },
  // ---- older style: written before 0165 brought the timeouts header and the 'Idempotent' rule
  { rule: "timeouts", numbers: [[1, 164]], reason: "Written before 0165 introduced the timeouts header. Applied everywhere; the runner's own 5 s lock timeout covers a fresh database." },
  { rule: "timeouts", numbers: [168, 198], reason: "Released without the header (telephony disposition push; tenant branding). Applied everywhere." },
  { rule: "index-on-existing-table", numbers: [[1, 211]], reason: "Released before this check; every one of these indexes already exists in production. 0194 and 0204 state the rule new files follow." },
  { rule: "not-idempotent", numbers: [[1, 164]], reason: "Written before 0165 made 'Idempotent' part of every file. Applied everywhere and never run again (the ledger skips an applied file)." },
  { rule: "not-idempotent", numbers: [165], reason: "0165 adds a NOT VALID foreign key with no `drop constraint if exists` first. Applied everywhere (P0, 15 Dec 2026)." },
  // ---- statements that remove or rewrite data, read one by one
  { rule: "table-rewrite", numbers: [19], reason: "The one-time change of every naive timestamp column to timestamptz (Sep 2026, before the VPS go-live, when the tables were small)." },
  { rule: "table-rewrite", numbers: [109], reason: "Three stored generated columns on \"Note\" for its foreign keys (Sep 2026, when the table was small)." },
  { rule: "drop-column", numbers: [82], reason: "\"AssignmentRule\".conditions and \"targetUserIds\": the same file copies them into the Distribution tables first (Sep 2026)." },
  { rule: "update-without-where", numbers: [82], reason: "Moves every rule's round-robin position out of the conditions column before that column is dropped; every row is meant." },
];

// ------------------------------------------------------------------------------------------------
// Reading SQL: statements, comments, strings.
// ------------------------------------------------------------------------------------------------

export type SqlStatement = {
  /** Line of the first word (1-based). */
  line: number;
  /** Lower case, one space between words, comments gone, 'text' as '#n', dollar-quoted text as $#n$. */
  text: string;
  /** Comments since the previous statement ended (above and inside this one). */
  comments: Array<{ line: number; text: string }>;
  /** Contents of the '...' strings, by the n of '#n'. */
  strings: string[];
  /** Contents and starting lines of the dollar-quoted texts, by the n of $#n$. */
  bodies: Array<{ text: string; line: number }>;
};

/** Splits SQL (or the body of a DO block) into statements at each `;` outside strings and comments. */
export function splitSql(sql: string, firstLine = 1): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let line = firstLine;
  let text = "";
  let startLine: number | null = null;
  let comments: SqlStatement["comments"] = [];
  let strings: string[] = [];
  let bodies: SqlStatement["bodies"] = [];
  const push = () => {
    const clean = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (clean) statements.push({ line: startLine ?? line, text: clean, comments, strings, bodies });
    // Comments with no statement yet stay for the next one.
    text = ""; startLine = null; comments = clean ? [] : comments; strings = []; bodies = [];
  };
  const word = (value: string) => { if (startLine === null && value.trim()) startLine = line; text += value; };
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "\n") { line += 1; text += " "; i += 1; continue; }
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      comments.push({ line, text: sql.slice(i + 2, stop).trim() });
      text += " ";
      i = stop;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      const body = sql.slice(i + 2, end === -1 ? sql.length : end);
      comments.push({ line, text: body.trim() });
      line += (body.match(/\n/g) ?? []).length;
      text += " ";
      i = stop;
      continue;
    }
    if (ch === "'") {
      // E'...' strings escape with a backslash; every string escapes a quote by doubling it.
      const escapes = /[eE]$/.test(text) && !/[a-zA-Z0-9_"$][eE]$/.test(text);
      let j = i + 1;
      let value = "";
      while (j < sql.length) {
        if (escapes && sql[j] === "\\") { value += sql.slice(j, j + 2); j += 2; continue; }
        if (sql[j] === "'") { if (sql[j + 1] === "'") { value += "'"; j += 2; continue; } break; }
        value += sql[j]; j += 1;
      }
      word(`'#${strings.length}'`);
      strings.push(value);
      line += (value.match(/\n/g) ?? []).length;
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      word(sql.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 80));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        const stop = end === -1 ? sql.length : end;
        const body = sql.slice(i + tag[0].length, stop);
        word(`$#${bodies.length}$`);
        bodies.push({ text: body, line });
        line += (body.match(/\n/g) ?? []).length;
        i = stop + tag[0].length;
        continue;
      }
    }
    if (ch === ";") { push(); i += 1; continue; }
    word(ch);
    i += 1;
  }
  push();
  // Comments after the last statement: kept (with no statement), so a marker there is still read.
  if (comments.length) statements.push({ line, text: "", comments, strings: [], bodies: [] });
  return statements;
}

const IDENT = `(?:"[^"]+"|[a-z_][a-z0-9_$]*|%[a-z])`;
const NAME = `(?:${IDENT}\\.)?${IDENT}`;

function plainName(name: string): string {
  const last = name.match(new RegExp(`${IDENT}$`))?.[0] ?? name;
  return last.replace(/^"|"$/g, "").toLowerCase();
}

/** From `start` to the end of the clause it is in, with everything in brackets replaced by (). */
function clauseFrom(text: string, start: number): string {
  let depth = 0;
  let out = "";
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") { if (depth === 0) out += "()"; depth += 1; continue; }
    if (ch === ")") { depth -= 1; if (depth < 0) break; continue; }
    if (depth === 0) out += ch;
  }
  return out;
}

/** The comma-separated actions of `alter table x a, b, c` (commas inside brackets don't split). */
function alterActions(text: string): string[] {
  const head = new RegExp(`^alter table (?:if exists )?(?:only )?${NAME} ?\\*? `).exec(text);
  if (!head) return [];
  const actions: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of text.slice(head[0].length)) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) { actions.push(current.trim()); current = ""; continue; }
    current += ch;
  }
  if (current.trim()) actions.push(current.trim());
  return actions;
}

type Finding = { rule: RuleId; message: string };

const VOLATILE_DEFAULT = /\bdefault\b.*\b(gen_random_uuid|uuid_generate_v[0-9a-z]+|random|clock_timestamp|timeofday|nextval)\s*\(/;

/**
 * What one statement does that needs a reason. `created`: tables this file creates (lower case, no
 * schema); they are empty, so an index or a rewrite on them costs nothing.
 */
function riskyParts(text: string, created: ReadonlySet<string>): Finding[] {
  const found: Finding[] = [];
  if (/\bdrop table\b/.test(text)) found.push({ rule: "drop-table", message: "`drop table` removes the table and its rows." });
  if (/(?:^|\b(?:then|else|loop|begin) )truncate\b/.test(text)) found.push({ rule: "truncate", message: "`truncate` removes every row of the table." });
  for (const match of text.matchAll(/\bdelete from\b/g)) {
    if (!/\bwhere\b/.test(clauseFrom(text, match.index))) found.push({ rule: "delete-without-where", message: "`delete from` with no `where` removes every row." });
  }
  for (const match of text.matchAll(new RegExp(`\\bupdate (?:only )?${NAME}(?: (?:as )?${IDENT})? set\\b`, "g"))) {
    const before = text.slice(Math.max(0, match.index - 4), match.index);
    if (/\b(?:do|on) $/.test(before)) continue; // `on conflict ... do update set`, `on update set null`
    if (!/\bwhere\b/.test(clauseFrom(text, match.index))) found.push({ rule: "update-without-where", message: "`update` with no `where` rewrites every row." });
  }
  const alter = new RegExp(`\\balter table (?:if exists )?(?:only )?(${NAME})`).exec(text);
  if (alter) {
    const table = plainName(alter[1]);
    const actions = alterActions(text.slice(alter.index));
    for (const action of actions) {
      if (/^drop (?!constraint\b|not null\b|default\b|identity\b|expression\b)/.test(action) || /^drop column\b/.test(action)) {
        found.push({ rule: "drop-column", message: `\`${action.slice(0, 60)}\` removes the column's values.` });
      }
      if (created.has(table)) continue;
      if (new RegExp(`^alter (?:column )?${IDENT} (?:set data )?type\\b`).test(action)) {
        found.push({ rule: "table-rewrite", message: `\`${action.slice(0, 60)}\` changes a column's type: PostgreSQL rewrites the table (and its indexes) under a lock, unless it is one of the few free changes (for example varchar to text).` });
      }
      if (/^add (?!constraint\b)/.test(action) && (VOLATILE_DEFAULT.test(action) || /\bgenerated always as\b.*\bstored\b/.test(action) || /\b(?:small|big)?serial\b/.test(action))) {
        found.push({ rule: "table-rewrite", message: `\`${action.slice(0, 60)}\` adds a column whose value is worked out for every row: PostgreSQL rewrites the table under a lock.` });
      }
    }
  }
  const index = new RegExp(`\\bcreate (?:unique )?index (?:concurrently )?(?:if not exists )?(?:${NAME} )?on (?:only )?(${NAME})`).exec(text);
  if (index && !created.has(plainName(index[1]))) {
    found.push({ rule: "index-on-existing-table", message: `An index on ${index[1]}, which this file doesn't create: writes to the table wait while it is built. Say in a marker why that is fine (a small table), or that it is built beforehand on production with CREATE INDEX CONCURRENTLY under the same name (as 0194 and 0204).` });
  }
  if (/\bconcurrently\b/.test(text) && /\b(?:create|drop|reindex|refresh)\b/.test(text)) {
    found.push({ rule: "cannot-run-in-transaction", message: "CONCURRENTLY can't run in the one transaction the runner gives a file. Use the plain form with `if not exists`, and build a large index beforehand, out of band." });
  }
  return found;
}

/** Whether an earlier statement of the file matches (used for `drop ... if exists` before a `create`). */
function earlier(seen: readonly string[], pattern: RegExp) {
  return seen.some(text => pattern.test(text));
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Top-level statements only: what stops the file from running a second time. */
function rerunProblems(text: string, seen: readonly string[]): Finding[] {
  const found: Finding[] = [];
  const cant = (what: string, instead: string) => found.push({ rule: "not-idempotent", message: `${what} can't run twice. ${instead}` });
  if (/^create (?:unlogged |temp(?:orary)? )?table (?!if not exists\b)/.test(text)) cant("`create table`", "Write `create table if not exists`.");
  const index = new RegExp(`^create (?:unique )?index (?:concurrently )?(if not exists )?(${NAME})?`).exec(text);
  if (index && !index[1]) {
    const name = index[2] ? escapeRegExp(plainName(index[2])) : null;
    if (!name || !earlier(seen, new RegExp(`^drop index (?:concurrently )?if exists (?:${IDENT}\\.)?"?${name}"?(?: |$)`))) cant("`create index`", "Write `create index if not exists`, or `drop index if exists` first.");
  }
  if (/^create (?:schema|sequence|extension|materialized view) (?!if not exists\b)/.test(text)) cant(`\`${text.split(" ").slice(0, 2).join(" ")}\``, "Add `if not exists`.");
  if (/^create (?:function|procedure|view|aggregate)\b/.test(text)) cant(`\`${text.split(" ").slice(0, 2).join(" ")}\``, "Write `create or replace`.");
  if (/^create (?:type|domain|role|user|rule|cast|operator)\b/.test(text)) cant(`\`${text.split(" ").slice(0, 2).join(" ")}\``, "Put it in a `do $$ ... $$` block that looks first.");
  const policy = new RegExp(`^create policy (${IDENT}) on (${NAME})`).exec(text);
  if (policy && !earlier(seen, new RegExp(`^drop policy if exists ${escapeRegExp(policy[1])} on (?:${IDENT}\\.)?"?${escapeRegExp(plainName(policy[2]))}"?(?: |$)`))) {
    cant("`create policy`", "Write `drop policy if exists` for the same policy first.");
  }
  const trigger = new RegExp(`^create (?:constraint )?trigger (${IDENT})`).exec(text);
  if (trigger && !earlier(seen, new RegExp(`^drop trigger if exists ${escapeRegExp(trigger[1])} on `))) cant("`create trigger`", "Write `create or replace trigger`, or `drop trigger if exists` first.");
  if (/^drop (?:table|index|policy|trigger|function|procedure|view|materialized view|type|domain|schema|sequence|extension|rule|aggregate)\b/.test(text) && !/^drop [a-z ]+? (?:concurrently )?if exists\b/.test(text)) cant(`\`${text.split(" ").slice(0, 2).join(" ")}\``, "Add `if exists`.");
  if (/^insert into\b/.test(text) && !/\bon conflict\b/.test(text) && !/\bnot exists\b/.test(text)) cant("`insert` with neither `on conflict` nor `where not exists`", "A second run adds the rows again or fails on the key.");
  if (/^alter type\b.*\badd value (?!if not exists\b)/.test(text)) cant("`alter type ... add value`", "Add `if not exists`.");
  if (/^alter\b.*\brename\b/.test(text)) cant("A rename", "The previous release also still uses the old name: add the new name and copy instead.");
  const table = new RegExp(`^alter table (?:if exists )?(?:only )?(${NAME})`).exec(text);
  if (table) {
    const tableName = escapeRegExp(plainName(table[1]));
    for (const action of alterActions(text)) {
      if (/^add /.test(action) && !/^add (?:constraint|primary key|unique|check|foreign key|exclude)\b/.test(action) && !/^add (?:column )?if not exists\b/.test(action)) {
        cant(`\`${action.slice(0, 50)}\``, "Write `add column if not exists`.");
      }
      const constraint = new RegExp(`^add constraint (${IDENT})`).exec(action);
      if (constraint) {
        const dropped = new RegExp(`^alter table (?:if exists )?(?:only )?(?:${IDENT}\\.)?"?${tableName}"? .*\\bdrop constraint if exists ${escapeRegExp(constraint[1])}(?: |,|$)`);
        const sameStatement = new RegExp(`\\bdrop constraint if exists ${escapeRegExp(constraint[1])}(?: |,|$)`).test(text.slice(0, text.indexOf(action)));
        if (!sameStatement && !earlier(seen, dropped)) cant(`\`add constraint ${constraint[1]}\``, "Write `drop constraint if exists` for it first, or add it in a `do` block that looks in pg_constraint (as 0205).");
      } else if (/^add (?:primary key|unique|check|foreign key|exclude)\b/.test(action)) {
        cant(`\`${action.slice(0, 50)}\` (a constraint with no name)`, "Give it a name and drop it first if it exists.");
      }
      if (/^drop constraint (?!if exists\b)/.test(action)) cant("`drop constraint`", "Add `if exists`.");
    }
  }
  return found;
}

const MARKER = /migration-lint:\s*allow\s+([a-z-]+)\s*(?::|--|—)?\s*(.*)$/i;

type Marker = { rule: RuleId; reason: string; line: number; used: boolean };

function markersOf(comments: SqlStatement["comments"], file: string, problems: LintProblem[]): Marker[] {
  const markers: Marker[] = [];
  for (const comment of comments) {
    if (!/migration-lint/i.test(comment.text)) continue;
    const match = MARKER.exec(comment.text);
    if (!match) { problems.push({ file, line: comment.line, rule: "marker", message: "Write it as `-- migration-lint: allow <rule>: <reason>`." }); continue; }
    const rule = match[1].toLowerCase() as RuleId;
    if (!(rule in RULES)) { problems.push({ file, line: comment.line, rule: "marker", message: `There is no rule called "${match[1]}". Rules: ${Object.keys(RULES).filter(key => !STRUCTURE_RULES.has(key as RuleId)).join(", ")}.` }); continue; }
    if (STRUCTURE_RULES.has(rule)) { problems.push({ file, line: comment.line, rule: "marker", message: `"${rule}" can't be allowed by a comment.` }); continue; }
    const reason = match[2].trim();
    if (reason.replace(/[^a-z0-9]/gi, "").length < 10) { problems.push({ file, line: comment.line, rule: "marker", message: `The marker for "${rule}" needs a reason (a sentence someone reviewing the release can check).` }); continue; }
    markers.push({ rule, reason, line: comment.line, used: false });
  }
  return markers;
}

function numberOf(file: string): number | null {
  const match = /^(\d+)_/.exec(file);
  return match ? Number(match[1]) : null;
}

function inNumbers(numbers: Numbers, value: number) {
  return numbers.some(entry => (Array.isArray(entry) ? value >= entry[0] && value <= entry[1] : entry === value));
}

export function releasedException(rule: RuleId, number: number | null, exceptions: readonly ReleasedException[] = RELEASED_EXCEPTIONS): ReleasedException | null {
  if (number === null) return null;
  return exceptions.find(entry => entry.rule === rule && inNumbers(entry.numbers, number)) ?? null;
}

export type FileLintResult = { problems: LintProblem[]; accepted: AcceptedException[] };

/** The rules about what one file says. `exceptions`: the released list (tests pass their own). */
export function lintMigrationSql(file: string, sql: string, exceptions: readonly ReleasedException[] = RELEASED_EXCEPTIONS): FileLintResult {
  const problems: LintProblem[] = [];
  const accepted: AcceptedException[] = [];
  const number = numberOf(file);
  const statements = splitSql(sql);
  const created = new Set<string>();
  for (const statement of statements) {
    const table = new RegExp(`^create (?:unlogged |temp(?:orary)? )?table (?:if not exists )?(${NAME})`).exec(statement.text);
    if (table) created.add(plainName(table[1]));
  }
  const allMarkers: Marker[] = [];
  const report = (finding: Finding, line: number, markers: Marker[]) => {
    const marker = markers.find(entry => entry.rule === finding.rule);
    if (marker) {
      marker.used = true;
      if (!accepted.some(entry => entry.by === "comment" && entry.line === marker.line && entry.rule === marker.rule)) accepted.push({ file, line: marker.line, rule: finding.rule, reason: marker.reason, by: "comment" });
      return;
    }
    const listed = releasedException(finding.rule, number, exceptions);
    if (listed) {
      if (!accepted.some(entry => entry.by === "list" && entry.rule === finding.rule)) accepted.push({ file, line: null, rule: finding.rule, reason: listed.reason, by: "list" });
      return;
    }
    problems.push({ file, line, rule: finding.rule, message: finding.message });
  };

  const seen: string[] = [];
  let lockTimeout = false;
  let statementTimeout = false;
  const fileMarkers: Marker[] = [];
  for (const statement of statements) {
    const markers = markersOf(statement.comments, file, problems);
    allMarkers.push(...markers);
    fileMarkers.push(...markers.filter(marker => FILE_LEVEL_RULES.has(marker.rule)));
    const { text } = statement;
    if (/^set local lock_timeout\b/.test(text)) lockTimeout = true;
    if (/^set local statement_timeout\b/.test(text)) statementTimeout = true;
    if (/^set (?:session )?(?:lock_timeout|statement_timeout)\b/.test(text)) {
      report({ rule: "timeouts", message: "Write `set local`, so the timeout ends with this file's transaction instead of staying on the runner's connection." }, statement.line, markers);
    }
    if (/^(?:begin|start transaction|commit|end|rollback|abort|savepoint|release savepoint|prepare transaction)\b/.test(text)) {
      report({ rule: "transaction-control", message: `\`${text.slice(0, 40)}\`: the runner applies the file and records it in one transaction. Remove it.` }, statement.line, markers);
    }
    if (/^(?:vacuum|reindex|cluster|create database|drop database|alter system|create tablespace)\b/.test(text)) {
      report({ rule: "cannot-run-in-transaction", message: `\`${text.split(" ").slice(0, 2).join(" ")}\` can't run in the one transaction the runner gives a file.` }, statement.line, markers);
    }
    for (const finding of riskyParts(text, created)) report(finding, statement.line, markers);
    for (const finding of rerunProblems(text, seen)) report(finding, statement.line, markers);
    // A DO block runs now, so what it does counts. A function's body runs later, when it is called.
    if (/^do\b/.test(text)) {
      for (const body of statement.bodies) {
        for (const inner of splitSql(body.text, body.line)) {
          const innerMarkers = [...markersOf(inner.comments, file, problems), ...markers];
          allMarkers.push(...innerMarkers.filter(marker => !markers.includes(marker)));
          for (const finding of riskyParts(inner.text, created)) report(finding, inner.line, innerMarkers);
          // execute '...' and execute format('...'): the statement is the first string.
          const dynamic = /\bexecute (?:format\()?'#(\d+)'/.exec(inner.text);
          if (dynamic) {
            for (const built of splitSql(inner.strings[Number(dynamic[1])] ?? "", inner.line)) {
              for (const finding of riskyParts(built.text, created)) report(finding, inner.line, innerMarkers);
            }
          }
        }
      }
    }
    seen.push(text);
  }
  if (!lockTimeout || !statementTimeout) {
    const missing = [!lockTimeout ? "`set local lock_timeout`" : "", !statementTimeout ? "`set local statement_timeout`" : ""].filter(Boolean).join(" and ");
    report({ rule: "timeouts", message: `The file doesn't set ${missing}. Every file since 0165 starts with both (for example '5s' and '60s'), so a statement that has to wait fails fast instead of holding up the app.` }, 1, fileMarkers);
  }
  for (const marker of allMarkers) {
    if (!marker.used) problems.push({ file, line: marker.line, rule: "marker", message: `This marker allows "${marker.rule}", but nothing in the statement it belongs to breaks that rule. Put it directly above the statement, or remove it.` });
  }
  return { problems, accepted };
}

export const FILE_NAME = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;

export type ReleasedFile = { name: string; hash?: string | null };

/**
 * The rules about the set of files: names, numbers, order. `names`: everything in the folder.
 * `released` (from --since): the files of the last release, with a content hash when known.
 */
export function lintMigrationSet(
  names: readonly string[],
  options: { released?: readonly ReleasedFile[]; hashOf?: (name: string) => string | null; exceptions?: readonly ReleasedException[] } = {},
): FileLintResult {
  const exceptions = options.exceptions ?? RELEASED_EXCEPTIONS;
  const problems: LintProblem[] = [];
  const accepted: AcceptedException[] = [];
  const visible = names.filter(name => !name.startsWith(".")).sort();
  const sqlFiles: Array<{ name: string; number: number }> = [];
  for (const name of visible) {
    const match = FILE_NAME.exec(name);
    if (!match) {
      problems.push({
        file: name, line: null, rule: "file-name",
        message: name.endsWith(".sql")
          ? "Rename it to four digits, an underscore and lower-case words: 0212_what_it_does.sql."
          : "Only .sql files belong in migrations/: the runner skips anything else without saying so.",
      });
      continue;
    }
    sqlFiles.push({ name, number: Number(match[1]) });
  }
  const byNumber = new Map<number, string[]>();
  for (const file of sqlFiles) byNumber.set(file.number, [...(byNumber.get(file.number) ?? []), file.name]);
  const retired = exceptions.filter(entry => entry.rule === "gap");
  for (const [number, files] of byNumber) {
    if (files.length > 1) {
      const listed = releasedException("duplicate-number", number, exceptions);
      // The released pair stays accepted; a third file with the number is a new problem.
      if (listed && files.length === 2) accepted.push({ file: files.join(" + "), line: null, rule: "duplicate-number", reason: listed.reason, by: "list" });
      else problems.push({ file: files[files.length - 1], line: null, rule: "duplicate-number", message: `${files.join(" and ")} have the same number. Give the new one the next free number.` });
    }
    const unused = retired.find(entry => inNumbers(entry.numbers, number));
    if (unused) problems.push({ file: files[0], line: null, rule: "retired-number", message: `${String(number).padStart(4, "0")} was left unused by a released sequence: on a new database this file would run before the files after it, on production after them. Take the next free number.` });
  }
  const numbers = [...byNumber.keys()].sort((a, b) => a - b);
  const highest = numbers[numbers.length - 1] ?? 0;
  for (let number = 1; number < highest; number += 1) {
    if (byNumber.has(number)) continue;
    const listed = releasedException("gap", number, exceptions);
    if (listed) accepted.push({ file: `${String(number).padStart(4, "0")}`, line: null, rule: "gap", reason: listed.reason, by: "list" });
    else problems.push({ file: `${String(number).padStart(4, "0")}`, line: null, rule: "gap", message: `No file has the number ${String(number).padStart(4, "0")}, but ${String(highest).padStart(4, "0")} exists. Number new files one after the other.` });
  }
  if (options.released) {
    const releasedNames = new Set(options.released.map(file => file.name));
    const lastReleased = Math.max(0, ...options.released.map(file => numberOf(file.name) ?? 0));
    for (const file of options.released) {
      if (!visible.includes(file.name)) { problems.push({ file: file.name, line: null, rule: "released-changed", message: "This released file is gone. Databases that applied it would report it; put it back unchanged." }); continue; }
      const now = options.hashOf?.(file.name);
      if (file.hash && now && file.hash !== now) problems.push({ file: file.name, line: null, rule: "released-changed", message: "This file was released and has changed since. The runner refuses a changed file (\"checksum changed after apply\"). Put the change in a new file." });
    }
    for (const file of sqlFiles) {
      if (releasedNames.has(file.name) || file.number > lastReleased) continue;
      if (retired.some(entry => inNumbers(entry.numbers, file.number))) continue; // already reported as retired-number
      if ((byNumber.get(file.number) ?? []).length > 1) continue; // already reported as duplicate-number
      problems.push({ file: file.name, line: null, rule: "out-of-order", message: `New, but numbered at or below the last released file (${String(lastReleased).padStart(4, "0")}). Take the next free number.` });
    }
  }
  return { problems, accepted };
}

export type LintResult = FileLintResult & { files: number };

/** Lints a folder. `read` and `list` are replaceable for tests. */
export function lintMigrations(input: { names: readonly string[]; read: (name: string) => string; released?: readonly ReleasedFile[]; hashOf?: (name: string) => string | null; exceptions?: readonly ReleasedException[] }): LintResult {
  const set = lintMigrationSet(input.names, { released: input.released, hashOf: input.hashOf, exceptions: input.exceptions });
  const problems = [...set.problems];
  const accepted = [...set.accepted];
  const sqlFiles = input.names.filter(name => FILE_NAME.test(name)).sort();
  for (const name of sqlFiles) {
    const result = lintMigrationSql(name, input.read(name), input.exceptions);
    problems.push(...result.problems);
    accepted.push(...result.accepted);
  }
  return { problems, accepted, files: sqlFiles.length };
}

// What the file's own comments say about running the previous release against it, for the release notes.
const ROLLBACK_WORDS = /\b(?:older|old|previous|earlier)\s+(?:crm\s+)?(?:image|release|version)s?\b|\broll(?:ed|ing|s)?[\s-]?back\b|\brelease order\b/i;

export function rollbackSentences(sql: string): string[] {
  const statements = splitSql(sql);
  const lines = statements.flatMap(statement => statement.comments.map(comment => comment.text)).filter(line => !/migration-lint/i.test(line));
  // The file header is one paragraph per blank comment line; sentences are split inside a paragraph.
  const paragraphs = lines.join("\n").split(/\n\s*\n/).map(paragraph => paragraph.replace(/\s+/g, " ").trim()).filter(Boolean);
  const sentences = paragraphs.flatMap(paragraph => paragraph.split(/(?<=[.!?])\s+(?=[A-Z"'(])/));
  return [...new Set(sentences.map(sentence => sentence.trim()).filter(sentence => ROLLBACK_WORDS.test(sentence)))];
}

// ------------------------------------------------------------------------------------------------
// Command line.
// ------------------------------------------------------------------------------------------------

/** The hash git gives a file's content (so a working file can be compared with a commit without a checkout). */
export function gitBlobHash(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** Migration files of a commit, with their content hashes. Read-only git. */
export function releasedFilesAt(ref: string, root: string): ReleasedFile[] {
  if (!/^[A-Za-z0-9._\/~^-]+$/.test(ref) || ref.startsWith("-")) throw new Error(`Not a git ref: ${ref}`);
  const out = execFileSync("git", ["ls-tree", ref, "migrations/"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return out.split("\n").map(line => /^\d+ blob ([0-9a-f]+)\tmigrations\/(.+)$/.exec(line)).filter((match): match is RegExpExecArray => !!match).map(match => ({ name: match[2], hash: match[1] }));
}

export function lintFolder(root: string, since?: string | null): LintResult {
  const dir = path.join(root, "migrations");
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
  return lintMigrations({
    names,
    read: name => fs.readFileSync(path.join(dir, name), "utf8"),
    released: since ? releasedFilesAt(since, root) : undefined,
    hashOf: name => (fs.existsSync(path.join(dir, name)) ? gitBlobHash(fs.readFileSync(path.join(dir, name))) : null),
  });
}

export function formatProblem(problem: LintProblem): string {
  return `${problem.file}${problem.line ? `:${problem.line}` : ""} [${problem.rule}] ${problem.message}`;
}

function main() {
  const args = process.argv.slice(2);
  const sinceAt = args.indexOf("--since");
  const since = sinceAt >= 0 ? args[sinceAt + 1] : null;
  if (sinceAt >= 0 && !since) { process.stderr.write("--since needs a git ref (a commit or a tag)\n"); process.exit(2); }
  const root = path.join(__dirname, "..");
  const result = lintFolder(root, since);
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.problems.length ? 1 : 0);
  }
  const marked = result.accepted.filter(entry => entry.by === "comment");
  if (marked.length) {
    process.stdout.write(`Accepted by a comment in the file (${marked.length}); read them when you review the release:\n`);
    for (const entry of marked) process.stdout.write(`  - ${entry.file}:${entry.line} [${entry.rule}] ${entry.reason}\n`);
  }
  if (result.problems.length) {
    process.stderr.write(`Migration check failed (${result.problems.length} problem(s)):\n`);
    for (const problem of result.problems) process.stderr.write(`  - ${formatProblem(problem)}\n`);
    process.stderr.write("\nFix the file, or accept the statement with a comment directly above it:\n  -- migration-lint: allow <rule>: <reason>\n(names, numbers and order can't be accepted that way).\n");
    process.exit(1);
  }
  const listed = result.accepted.filter(entry => entry.by === "list").length;
  process.stdout.write(`Migration check passed. ${result.files} file(s)${since ? `, compared with ${since}` : ""}; ${listed} known exception(s) in released files, ${marked.length} accepted by a comment.\n`);
}

if (process.argv[1] && /check-migrations-lint\.ts$/.test(process.argv[1])) main();
