import { describe, expect, it } from "vitest";
import {
  RELEASED_EXCEPTIONS,
  RULES,
  gitBlobHash,
  lintFolder,
  lintMigrationSet,
  lintMigrationSql,
  lintMigrations,
  rollbackSentences,
  splitSql,
} from "../scripts/check-migrations-lint";

// The check of the migration files themselves (old checklist item 149). Small made-up SQL per rule;
// the last block runs the real folder, which must pass as it is.

const HEADER = "set local lock_timeout = '5s';\nset local statement_timeout = '60s';\n";
const NONE: never[] = [];
/** Rules broken by a made-up new file (no released exceptions apply). */
const rules = (sql: string, header = HEADER) => lintMigrationSql("0900_made_up.sql", header + sql, NONE).problems.map(problem => problem.rule);
const lint = (sql: string) => lintMigrationSql("0900_made_up.sql", HEADER + sql, NONE);

describe("reading SQL", () => {
  it("splits at semicolons outside strings, comments and dollar-quoted text", () => {
    const statements = splitSql(`-- first; not a split
select 'a;b', "odd;name" from t; /* block; comment */
do $body$ begin delete from x; end $body$;
select E'it\\'s; fine';`);
    expect(statements.map(statement => statement.text)).toEqual([
      `select '#0', "odd;name" from t`,
      "do $#0$",
      "select e'#0'",
    ]);
    expect(statements[0].strings).toEqual(["a;b"]);
    expect(statements[0].comments.map(comment => comment.text)).toEqual(["first; not a split"]);
    expect(statements[1].bodies[0].text).toContain("delete from x");
    expect(statements[1].comments.map(comment => comment.text)).toEqual(["block; comment"]);
    expect(statements[2].strings).toEqual(["it\\'s; fine"]);
  });

  it("keeps the line each statement starts on, and comments after the last statement", () => {
    const statements = splitSql("select 1;\n\n-- about the next\nselect\n  2;\n-- the end");
    expect(statements.map(statement => statement.line)).toEqual([1, 4, 6]);
    expect(statements[2]).toMatchObject({ text: "", comments: [{ line: 6, text: "the end" }] });
  });
});

describe("statements that remove data", () => {
  it("drop table, drop column, truncate", () => {
    expect(rules(`drop table if exists public."Old";`)).toEqual(["drop-table"]);
    expect(rules(`alter table public."Lead" drop column if exists "legacy";`)).toEqual(["drop-column"]);
    expect(rules(`alter table "Lead" add column if not exists a text, drop "legacy";`)).toEqual(["drop-column"]);
    expect(rules(`truncate public."Queue";`)).toEqual(["truncate"]);
  });

  it("dropping a constraint, a default or NOT NULL is not dropping a column", () => {
    expect(rules(`alter table "Lead" drop constraint if exists "Lead_x_check";`)).toEqual([]);
    expect(rules(`alter table "Lead" alter column "x" drop not null, alter column "y" drop default;`)).toEqual([]);
  });

  it("truncate in a trigger or a revoke is not a TRUNCATE statement", () => {
    expect(rules(`drop trigger if exists keep on "Log";\ncreate trigger keep before update or delete or truncate on "Log" for each statement execute function refuse();`)).toEqual([]);
    expect(rules(`revoke update, delete, truncate on public."Log" from public;`)).toEqual([]);
  });

  it("delete and update need a where of their own", () => {
    expect(rules(`delete from "Stale";`)).toEqual(["delete-without-where"]);
    expect(rules(`delete from "Stale" where "createdAt" < now() - interval '30 days';`)).toEqual([]);
    expect(rules(`update "Lead" set status = 'NEW';`)).toEqual(["update-without-where"]);
    expect(rules(`update "Lead" l set status = 'NEW' from "Other" o where o.id = l.id;`)).toEqual([]);
    // a where inside a sub-select doesn't count
    expect(rules(`update "Lead" set status = (select s from "Other" where id = 'x');`)).toEqual(["update-without-where"]);
    // a case expression has its own then/else
    expect(rules(`update "Lead" set status = case when score > 5 then 'HOT' else 'COLD' end where "tenantId" = 't';`)).toEqual([]);
  });

  it("looks inside a CTE", () => {
    expect(rules(`with gone as (delete from "Stale" returning id) insert into "Log" (id) select id from gone on conflict do nothing;`)).toEqual(["delete-without-where"]);
    expect(rules(`with keep as (select id from "A" where x) update "B" b set y = 1 from keep where keep.id = b.id;`)).toEqual([]);
  });

  it("an upsert, a foreign key action and a row lock are not updates without where", () => {
    expect(rules(`insert into "S" (id, v) values ('a', 1) on conflict (id) do update set v = excluded.v;`)).toEqual([]);
    expect(rules(`alter table "A" drop constraint if exists a_fk, add constraint a_fk foreign key (b) references "B"(id) on update set null on delete set null not valid;`)).toEqual([]);
  });

  it("looks inside a DO block, and into the statements it builds", () => {
    expect(rules(`do $$ begin if exists (select 1 from "T" where a) then delete from "Stale"; end if; end $$;`)).toEqual(["delete-without-where"]);
    expect(rules(`do $$ declare t text; begin for t in select 'A' loop execute format('truncate public.%I', t); end loop; end $$;`)).toEqual(["truncate"]);
    expect(rules(`do $$ begin execute format('delete from %s where %I = any($1)', 'x', 'y') using array['a']; end $$;`)).toEqual([]);
    expect(rules(`do $$ begin execute 'alter table "Lead" drop column old'; end $$;`)).toEqual(["drop-column"]);
  });

  it("does not look inside a function: it runs later, when it is called", () => {
    expect(rules(`create or replace function public.clean() returns void language plpgsql as $$ begin delete from "Stale"; truncate "Queue"; end $$;`)).toEqual([]);
  });
});

describe("statements that lock for long", () => {
  it("a column type change on a table that exists", () => {
    expect(rules(`alter table "Lead" alter column score type bigint;`)).toEqual(["table-rewrite"]);
    expect(rules(`alter table "Lead" alter "score" set data type numeric(10,2) using score::numeric;`)).toEqual(["table-rewrite"]);
    expect(rules(`alter table "Lead" alter column score set default 0;`)).toEqual([]);
  });

  it("a new column that is worked out for every row", () => {
    expect(rules(`alter table "Lead" add column if not exists ref uuid not null default gen_random_uuid();`)).toEqual(["table-rewrite"]);
    expect(rules(`alter table "Lead" add column if not exists key text generated always as (lower(email)) stored;`)).toEqual(["table-rewrite"]);
    // a constant or now() is stored once, not per row
    expect(rules(`alter table "Lead" add column if not exists "seenAt" timestamptz not null default now(), add column if not exists n integer not null default 0;`)).toEqual([]);
  });

  it("nothing of this matters on a table the same file creates", () => {
    expect(rules(`create table if not exists public."New" (id text primary key);
alter table public."New" alter column id type varchar(40);
create index if not exists "New_id" on public."New" (id);`)).toEqual([]);
  });

  it("an index on a table that exists needs a reason", () => {
    expect(rules(`create index if not exists "Lead_x" on public."Lead" ("x");`)).toEqual(["index-on-existing-table"]);
    const marked = lint(`-- migration-lint: allow index-on-existing-table: built beforehand on production with CREATE INDEX CONCURRENTLY (step 2 of the release notes)
create index if not exists "Lead_x" on public."Lead" ("x");`);
    expect(marked.problems).toEqual([]);
    expect(marked.accepted).toEqual([expect.objectContaining({ rule: "index-on-existing-table", by: "comment", line: 3 })]);
  });

  it("CONCURRENTLY and the like can't run in the runner's transaction", () => {
    expect(rules(`create index concurrently if not exists "New_x" on "Lead" (x);`)).toEqual(["index-on-existing-table", "cannot-run-in-transaction"]);
    expect(rules(`vacuum analyze "Lead";`)).toEqual(["cannot-run-in-transaction"]);
  });

  it("a file must not manage the transaction", () => {
    expect(rules(`begin;\nselect 1;\ncommit;`)).toEqual(["transaction-control", "transaction-control"]);
    // the begin of a DO block is not a transaction
    expect(rules(`do $$ begin perform 1; end $$;`)).toEqual([]);
  });

  it("the timeouts header", () => {
    expect(rules(`select 1;`, "")).toEqual(["timeouts"]);
    expect(rules(`select 1;`, "set local lock_timeout = '5s';\n")).toEqual(["timeouts"]);
    expect(rules(`select 1;`, "set lock_timeout = '5s';\nset local statement_timeout = '60s';\n")).toEqual(["timeouts", "timeouts"]);
    expect(rules(`select 1;`)).toEqual([]);
    const allowed = lintMigrationSql("0900_made_up.sql", "select 1;\n-- migration-lint: allow timeouts: one statement on a table this file creates\n", NONE);
    expect(allowed.problems).toEqual([]);
  });
});

describe("statements that can't run twice", () => {
  it("create without if not exists / or replace", () => {
    expect(rules(`create table "New" (id text);`)).toEqual(["not-idempotent"]);
    expect(rules(`create table if not exists "New" (id text);\ncreate index "New_id" on "New" (id);`)).toEqual(["not-idempotent"]);
    expect(rules(`create table if not exists "New" (id text);\nalter table "New" add column more text;`)).toEqual(["not-idempotent"]);
    expect(rules(`create function public.f() returns int language sql as $$ select 1 $$;`)).toEqual(["not-idempotent"]);
    expect(rules(`create type public.mood as enum ('a');`)).toEqual(["not-idempotent"]);
    expect(rules(`create or replace function public.f() returns int language sql as $$ select 1 $$;\ncreate or replace view v as select 1;`)).toEqual([]);
  });

  it("drop first, then create (the style of 0206 to 0211)", () => {
    const ok = `create table if not exists public."New" (id text primary key, "tenantId" text);
alter table public."New" enable row level security;
drop policy if exists tenant_scope on public."New";
create policy tenant_scope on public."New" using ("tenantId" = 'x');
drop index if exists "New_key";
create unique index "New_key" on public."New" ("tenantId");
alter table public."New" drop constraint if exists "New_check";
alter table public."New" add constraint "New_check" check (id <> '');
drop trigger if exists new_guard on public."New";
create trigger new_guard before update on public."New" for each row execute function public.guard();`;
    expect(rules(ok)).toEqual([]);
    expect(rules(ok.replace("drop policy if exists tenant_scope on public.\"New\";\n", ""))).toEqual(["not-idempotent"]);
    expect(rules(ok.replace("drop index if exists \"New_key\";\n", ""))).toEqual(["not-idempotent"]);
    expect(rules(ok.replace("alter table public.\"New\" drop constraint if exists \"New_check\";\n", ""))).toEqual(["not-idempotent"]);
    expect(rules(ok.replace("drop trigger if exists new_guard on public.\"New\";\n", ""))).toEqual(["not-idempotent"]);
  });

  it("a constraint added in a DO block that looks first is fine (0205)", () => {
    expect(rules(`do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'Lead_x_check') then
    alter table public."Lead" add constraint "Lead_x_check" check (x is null or x > 0) not valid;
  end if;
end $$;`)).toEqual([]);
  });

  it("insert, drop and rename", () => {
    expect(rules(`insert into "Setting" (id, v) values ('a', 1);`)).toEqual(["not-idempotent"]);
    expect(rules(`insert into "Setting" (id, v) values ('a', 1) on conflict (id) do nothing;`)).toEqual([]);
    expect(rules(`insert into "Setting" (id, v) select 'a', 1 where not exists (select 1 from "Setting" where id = 'a');`)).toEqual([]);
    expect(rules(`drop index "Old_idx";`)).toEqual(["not-idempotent"]);
    expect(rules(`drop index if exists "Old_idx";`)).toEqual([]);
    expect(rules(`alter table "Lead" rename column a to b;`)).toEqual(["not-idempotent"]);
  });
});

describe("accepting an exception", () => {
  it("a marker above the statement, with a reason", () => {
    const result = lint(`-- The values were copied to "fullName" by 0899.
-- migration-lint: allow drop-column: copied to "fullName" by 0899; nothing has read it since sha-1234567
alter table public."Lead" drop column if exists "legacyName";`);
    expect(result.problems).toEqual([]);
    expect(result.accepted).toEqual([{ file: "0900_made_up.sql", line: 4, rule: "drop-column", by: "comment", reason: 'copied to "fullName" by 0899; nothing has read it since sha-1234567' }]);
  });

  it("a marker covers its own statement only", () => {
    const result = lint(`-- migration-lint: allow drop-column: copied to "fullName" by 0899 first
alter table public."Lead" drop column if exists "legacyName";
alter table public."Lead" drop column if exists "other";`);
    expect(result.problems.map(problem => [problem.rule, problem.line])).toEqual([["drop-column", 5]]);
  });

  it("a marker inside a DO block, or above the block", () => {
    const inside = `do $$ begin
  -- migration-lint: allow delete-without-where: the table only holds a cache that is rebuilt
  delete from public."Cache";
end $$;`;
    expect(lint(inside).problems).toEqual([]);
    expect(lint(`-- migration-lint: allow delete-without-where: the table only holds a cache that is rebuilt\n${inside.split("\n").filter(line => !line.includes("migration-lint")).join("\n")}`).problems).toEqual([]);
  });

  it("refuses a marker with no reason, an unknown rule, a structure rule, or nothing to allow", () => {
    const problems = (sql: string) => lint(sql).problems.map(problem => `${problem.rule}: ${problem.message}`);
    expect(problems(`-- migration-lint: allow truncate\ntruncate "Queue";`)).toEqual([expect.stringContaining("needs a reason"), expect.stringMatching(/^truncate/)]);
    expect(problems(`-- migration-lint: allow truncate: ok\ntruncate "Queue";`)[0]).toContain("needs a reason");
    expect(problems(`-- migration-lint: allow everything: because I say so, really\nselect 1;`)[0]).toContain('no rule called "everything"');
    expect(problems(`-- migration-lint: allow duplicate-number: two of us took the number\nselect 1;`)[0]).toContain("can't be allowed by a comment");
    expect(problems(`-- migration-lint: allow truncate: the queue is rebuilt by the worker\nselect 1;`)).toEqual([expect.stringContaining("nothing in the statement")]);
    expect(problems(`-- migration-lint: please ignore\nselect 1;`)[0]).toContain("Write it as");
  });

  it("the list in the script accepts a released file by number, and only that rule", () => {
    const exceptions = [{ rule: "drop-column" as const, numbers: [[10, 12] as [number, number], 20], reason: "released" }];
    const sql = `${HEADER}alter table "Lead" drop column if exists old;\ntruncate "Queue";`;
    expect(lintMigrationSql("0011_old.sql", sql, exceptions).problems.map(problem => problem.rule)).toEqual(["truncate"]);
    expect(lintMigrationSql("0011_old.sql", sql, exceptions).accepted).toEqual([{ file: "0011_old.sql", line: null, rule: "drop-column", reason: "released", by: "list" }]);
    expect(lintMigrationSql("0020_old.sql", sql, exceptions).problems.map(problem => problem.rule)).toEqual(["truncate"]);
    expect(lintMigrationSql("0013_new.sql", sql, exceptions).problems.map(problem => problem.rule)).toEqual(["drop-column", "truncate"]);
  });

  it("every listed exception names a real rule and gives a reason", () => {
    for (const entry of RELEASED_EXCEPTIONS) {
      expect(Object.keys(RULES)).toContain(entry.rule);
      expect(entry.reason.length).toBeGreaterThan(30);
      expect(entry.numbers.length).toBeGreaterThan(0);
    }
  });
});

describe("the set of files", () => {
  const set = (names: string[], options: Parameters<typeof lintMigrationSet>[1] = {}) => lintMigrationSet(names, { exceptions: NONE, ...options }).problems.map(problem => `${problem.rule} ${problem.file}`);

  it("accepts a clean sequence", () => {
    expect(set(["0001_a.sql", "0002_b_c.sql", "0003_d2.sql", ".DS_Store"])).toEqual([]);
  });

  it("file names", () => {
    expect(set(["0001_a.sql", "002_b.sql"])).toEqual(["file-name 002_b.sql"]);
    expect(set(["0001_a.sql", "0002_Add-Thing.sql"])).toEqual(["file-name 0002_Add-Thing.sql"]);
    expect(set(["0001_a.sql", "0002.sql"])).toEqual(["file-name 0002.sql"]);
    expect(set(["0001_a.sql", "0002_b.sql.bak", "notes.md"])).toEqual(["file-name 0002_b.sql.bak", "file-name notes.md"]);
  });

  it("two files with one number", () => {
    expect(set(["0001_a.sql", "0002_b.sql", "0002_c.sql"])).toEqual(["duplicate-number 0002_c.sql"]);
  });

  it("a gap", () => {
    expect(set(["0001_a.sql", "0002_b.sql", "0004_d.sql"])).toEqual(["gap 0003"]);
    expect(set(["0002_b.sql"])).toEqual(["gap 0001"]);
  });

  it("the released pair and the unused numbers stay accepted, and stay closed", () => {
    const exceptions = [
      { rule: "duplicate-number" as const, numbers: [2], reason: "released twice" },
      { rule: "gap" as const, numbers: [4], reason: "never used" },
    ];
    const names = ["0001_a.sql", "0002_b.sql", "0002_c.sql", "0003_d.sql", "0005_e.sql"];
    const fine = lintMigrationSet(names, { exceptions });
    expect(fine.problems).toEqual([]);
    expect(fine.accepted.map(entry => entry.rule).sort()).toEqual(["duplicate-number", "gap"]);
    // a third file with the number, and a file that takes the unused number
    expect(lintMigrationSet([...names, "0002_z.sql"], { exceptions }).problems.map(problem => problem.rule)).toEqual(["duplicate-number"]);
    expect(lintMigrationSet([...names, "0004_late.sql"], { exceptions }).problems.map(problem => `${problem.rule} ${problem.file}`)).toEqual(["retired-number 0004_late.sql"]);
  });

  it("compared with the last release: nothing released is gone or changed, nothing new is slipped in below", () => {
    const released = [{ name: "0001_a.sql", hash: "h1" }, { name: "0003_c.sql", hash: "h3" }];
    const hashOf = (name: string) => ({ "0001_a.sql": "h1", "0003_c.sql": "h3" } as Record<string, string>)[name] ?? "new";
    const exceptions = [{ rule: "gap" as const, numbers: [2], reason: "never used" }];
    expect(lintMigrationSet(["0001_a.sql", "0003_c.sql", "0004_d.sql"], { released, hashOf, exceptions }).problems).toEqual([]);
    expect(lintMigrationSet(["0001_a.sql", "0004_d.sql"], { released, hashOf, exceptions }).problems.map(problem => `${problem.rule} ${problem.file}`)).toEqual(["gap 0003", "released-changed 0003_c.sql"]);
    expect(lintMigrationSet(["0001_a.sql", "0003_c.sql"], { released, hashOf: () => "edited", exceptions }).problems.map(problem => problem.rule)).toEqual(["released-changed", "released-changed"]);
    // 0002 was free in this made-up history (no exception): a new file there runs out of order on production
    expect(lintMigrationSet(["0001_a.sql", "0002_new.sql", "0003_c.sql"], { released, hashOf, exceptions: NONE }).problems.map(problem => `${problem.rule} ${problem.file}`)).toEqual(["out-of-order 0002_new.sql"]);
  });

  it("the content hash is git's own", () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(gitBlobHash(Buffer.from("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  it("lintMigrations joins the set rules and the file rules", () => {
    const files: Record<string, string> = {
      "0001_a.sql": `${HEADER}create table if not exists "A" (id text);`,
      "0003_c.sql": `${HEADER}drop table "A";`,
    };
    const result = lintMigrations({ names: Object.keys(files), read: name => files[name], exceptions: NONE });
    expect(result.files).toBe(2);
    expect(result.problems.map(problem => `${problem.rule} ${problem.file}`)).toEqual(["gap 0002", "drop-table 0003_c.sql", "not-idempotent 0003_c.sql"]);
  });
});

describe("what a file says about a rollback", () => {
  it("finds the sentences about the previous release", () => {
    expect(rollbackSentences(`-- Recycle bin for deleted leads (owner decision).
--
-- One new table, so an older image keeps working and a rollback leaves it unused. Nothing to bring
-- over: records deleted before this were not kept.
--
-- Row security: enabled. Idempotent.
set local lock_timeout = '5s';`)).toEqual(["One new table, so an older image keeps working and a rollback leaves it unused."]);
    expect(rollbackSentences(`-- Adds a column.\nselect 1;`)).toEqual([]);
    expect(rollbackSentences(`-- Release order: this migration before the CRM image that reads the columns.\nselect 1;`)).toHaveLength(1);
  });
});

describe("the real migrations folder", () => {
  it("passes as it is", () => {
    const result = lintFolder(process.cwd());
    expect(result.problems).toEqual([]);
    expect(result.files).toBeGreaterThanOrEqual(210);
    // the documented oddities are accepted by the list, not silently
    expect(result.accepted.filter(entry => entry.rule === "gap").map(entry => entry.file)).toEqual(["0174", "0192"]);
    expect(result.accepted.some(entry => entry.rule === "duplicate-number" && entry.file.includes("0015_file_storage.sql"))).toBe(true);
  });

  it("0165 to the newest released file need no exception for a statement that removes data", () => {
    const removing = new Set(["drop-table", "drop-column", "truncate", "delete-without-where", "update-without-where"]);
    const result = lintFolder(process.cwd());
    const recent = result.accepted.filter(entry => removing.has(entry.rule) && Number(entry.file.slice(0, 4)) >= 165);
    expect(recent).toEqual([]);
  });
});
