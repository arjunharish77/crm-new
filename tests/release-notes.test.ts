import { describe, expect, it } from "vitest";
import {
  collectFacts,
  defaultRepeatMs,
  diffJobs,
  envReadsIn,
  evaluateMs,
  every,
  memoryTree,
  parseEnvExample,
  parseJobRegistry,
  parseNameStatus,
  parseRequiredEnv,
  releasedCommitFromDoc,
  renderNotes,
  rollbackSteps,
  workflowNames,
  type Change,
} from "../scripts/release-notes";

// Release notes written from the tree (old checklist items 152, 167): the parts that parse, and the
// notes for a made-up release.

describe("parsers", () => {
  it("finds the production commit in docs/crm/CRM.md", () => {
    expect(releasedCommitFromDoc("- **Production:** CRM `sha-b0b244f` (health output 25 Dec), Communications `sha-f99273c`")).toBe("b0b244f");
    expect(releasedCommitFromDoc("- **Communications:** `sha-f99273c`")).toBeNull();
  });

  it("reads git's name-status lines and the untracked files", () => {
    expect(parseNameStatus("M\tsrc/a.ts\nD\tsrc/gone.ts\nA\tsrc/new.ts\n", "scripts/x-smoke.ts\n")).toEqual([
      { status: "added", file: "scripts/x-smoke.ts" },
      { status: "changed", file: "src/a.ts" },
      { status: "removed", file: "src/gone.ts" },
      { status: "added", file: "src/new.ts" },
    ]);
  });

  it("reads an env example: set, or commented out with its default", () => {
    const names = parseEnvExample("# A comment about things\nAPP_DOMAIN=app.example.com\n# WORKER_REPEAT_MS=60000\n  #RATE=5\nlower=no\n");
    expect([...names]).toEqual([["APP_DOMAIN", { commented: false }], ["WORKER_REPEAT_MS", { commented: true }], ["RATE", { commented: true }]]);
  });

  it("reads the required list of check-upgrade-env.py", () => {
    expect(parseRequiredEnv("required = ['APP_DOMAIN', 'JWT_SECRET']\nif values.get('X'):\n    required += [\"SITE_URL\"]\nbad = [key for key in required]")).toEqual(["APP_DOMAIN", "JWT_SECRET", "SITE_URL"]);
  });

  it("finds process.env reads, without the names the platform sets", () => {
    expect(envReadsIn('const a = process.env.REDIS_URL || process.env["OTHER_ONE"]; if (process.env.NODE_ENV) {} process.env.lower')).toEqual(["REDIS_URL", "OTHER_ONE"]);
  });

  it("works out an interval written as a product", () => {
    expect(evaluateMs("5_000")).toBe(5000);
    expect(evaluateMs("6 * 60 * 60 * 1000")).toBe(21_600_000);
    expect(evaluateMs("60 * 60_000")).toBe(3_600_000);
    expect(evaluateMs("FIVE_MINUTES")).toBeNull();
    expect(every(5000)).toBe("every 5 s");
    expect(every(90_000)).toBe("every 90 s");
    expect(every(300_000)).toBe("every 5 min");
    expect(every(21_600_000)).toBe("every 6 h");
    expect(every(86_400_000)).toBe("every day");
    expect(every(1500)).toBe("every 1500 ms");
    expect(every(null)).toBe("at the worker's usual interval");
    expect(every(null, "FIVE_MINUTES")).toBe("at the interval `FIVE_MINUTES`");
    expect(defaultRepeatMs("const DEFAULT_REPEAT_MS = 60_000;\n")).toBe(60_000);
  });

  const REGISTRY = `
const realtimeEntries = makeRegistry({
  "communications.processDue": {
    name: "communications.processDue",
    queueClass: "realtime",
    isRecurring: true,
    isTenantScoped: false,
    description: "Drains the outbox {with braces} and \\"quotes\\".",
  },
  "whatsapp.sendDue": {
    name: "whatsapp.sendDue", queueClass: "realtime", isRecurring: true, repeatMs: 5_000, isTenantScoped: false,
    description: "Sends WhatsApp messages that are due.",
  },
  "housekeeping.run": {
    name: "housekeeping.run",
    queueClass: "operational",
    isRecurring: true,
    repeatMs: 6 * 60 * 60 * 1000,
    isTenantScoped: false,
    description: "x",
  },
  "exports.process": { name: "exports.process", queueClass: "heavy", isRecurring: false, isTenantScoped: true, description: "One export." },
});
export const QUEUE_NAME_BY_CLASS: Record<JobQueueClass, string> = { realtime: "crm-jobs-realtime" };
`;

  it("reads the job registry as text", () => {
    const jobs = parseJobRegistry(REGISTRY);
    expect([...jobs.keys()]).toEqual(["communications.processDue", "whatsapp.sendDue", "housekeeping.run", "exports.process"]);
    expect(jobs.get("communications.processDue")).toEqual({ name: "communications.processDue", queueClass: "realtime", recurring: true, repeatMs: null, repeatText: null });
    expect(jobs.get("whatsapp.sendDue")).toMatchObject({ repeatMs: 5000, repeatText: "5_000" });
    expect(jobs.get("housekeeping.run")).toMatchObject({ queueClass: "operational", repeatMs: 21_600_000 });
    expect(jobs.get("exports.process")).toMatchObject({ queueClass: "heavy", recurring: false });
  });

  it("the real registry parses to the jobs the app has", async () => {
    const { readFileSync } = await import("node:fs");
    const { JOB_REGISTRY } = await import("@/lib/server/job-registry");
    const parsed = parseJobRegistry(readFileSync("src/lib/server/job-registry.ts", "utf8"));
    expect([...parsed.keys()].sort()).toEqual(Object.keys(JOB_REGISTRY).sort());
    for (const [name, entry] of Object.entries(JOB_REGISTRY) as Array<[string, { queueClass: string; isRecurring: boolean; repeatMs?: number }]>) {
      expect(parsed.get(name)).toMatchObject({ queueClass: entry.queueClass, recurring: entry.isRecurring, repeatMs: entry.repeatMs ?? null });
    }
    expect(defaultRepeatMs(readFileSync("scripts/worker.ts", "utf8"))).toBe(60_000);
  });

  it("compares two registries", () => {
    const before = parseJobRegistry(REGISTRY);
    const after = parseJobRegistry(REGISTRY
      .replace("repeatMs: 5_000", "repeatMs: 15_000")
      .replace(/  "housekeeping\.run": \{[\s\S]*?\n  \},\n/, "")
      .replace('"exports.process": { name: "exports.process", queueClass: "heavy"', '"exports.process": { name: "exports.process", queueClass: "ml"')
      .replace("});", '  "archive.purge": { name: "archive.purge", queueClass: "operational", isRecurring: true, isTenantScoped: false, description: "x" },\n});'));
    const changes = diffJobs(before, after, { before: 60_000, after: 60_000 });
    expect(changes.added.map(job => job.name)).toEqual(["archive.purge"]);
    expect(changes.removed.map(job => job.name)).toEqual(["housekeeping.run"]);
    expect(changes.intervalChanged.map(change => [change.job.name, change.before.repeatMs, change.job.repeatMs])).toEqual([["whatsapp.sendDue", 5000, 15_000]]);
    expect(changes.queueChanged.map(change => [change.job.name, change.before.queueClass, change.job.queueClass])).toEqual([["exports.process", "heavy", "ml"]]);
    // a job with no interval of its own follows the worker's usual one
    expect(diffJobs(before, before, { before: 60_000, after: 30_000 }).intervalChanged.map(change => change.job.name)).toEqual(["communications.processDue"]);
    expect(diffJobs(before, before, { before: 60_000, after: 60_000 })).toEqual({ added: [], removed: [], intervalChanged: [], queueChanged: [], recurringChanged: [] });
  });

  it("lists a workflow's job and step names", () => {
    expect(workflowNames("name: CI\njobs:\n  test:\n    name: Unit tests\n    steps:\n      - name: Install (frozen lockfile)\n        run: npm ci\n      - uses: x\n      - name: \"Type check\"\n")).toEqual(["CI", "Unit tests", "Install (frozen lockfile)", "Type check"]);
  });
});

describe("the notes of a made-up release", () => {
  const HEADER = "set local lock_timeout = '5s';\nset local statement_timeout = '60s';\n";
  const registry = (extra: string) => `const entries = makeRegistry({
  "tasks.processReminders": { name: "tasks.processReminders", queueClass: "realtime", isRecurring: true, isTenantScoped: false, description: "x" },
  "housekeeping.run": { name: "housekeeping.run", queueClass: "operational", isRecurring: true, repeatMs: 6 * 60 * 60 * 1000, isTenantScoped: false, description: "x" },
${extra}});`;
  const before: Record<string, string> = {
    "migrations/0001_first.sql": `${HEADER}create table if not exists "A" (id text);`,
    "deploy/vps/.env.example": "APP_DOMAIN=app.example.com\n# OLD_SWITCH=false\n",
    "deploy/vps/ops.env.example": "OPS_HEARTBEAT_URL=\n",
    "deploy/vps/scripts/check-upgrade-env.py": "required = ['APP_DOMAIN']\n",
    "deploy/vps/docker-compose.yml": "services: {}\n",
    "src/lib/server/job-registry.ts": registry(""),
    "scripts/worker.ts": "const DEFAULT_REPEAT_MS = 60_000;\nconst a = process.env.REDIS_URL;\n",
    "src/lib/a.ts": "export const x = process.env.OLD_SWITCH;\n",
    "scripts/first-smoke.ts": "",
    ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - name: Unit tests\n",
  };
  const after: Record<string, string> = {
    ...before,
    "migrations/0002_bin.sql": `-- A bin.\n--\n-- One new table, so an older image keeps working and a rollback leaves it unused.\n${HEADER}create table if not exists "Bin" (id text);`,
    "migrations/0003_cleanup.sql": `${HEADER}-- migration-lint: allow drop-column: copied to "B".x by 0002; unread since the last release\nalter table "A" drop column if exists old;\ncreate index if not exists "A_id" on "A" (id);`,
    "deploy/vps/.env.example": "APP_DOMAIN=app.example.com\n# NEW_LIMIT=10\nNEW_SECRET=\n",
    "deploy/vps/scripts/check-upgrade-env.py": "required = ['APP_DOMAIN', 'NEW_SECRET']\n",
    "deploy/vps/docker-compose.yml": "services: { web: {} }\n",
    "src/lib/server/job-registry.ts": registry(`  "whatsapp.fetchFiles": { name: "whatsapp.fetchFiles", queueClass: "operational", isRecurring: true, repeatMs: 15_000, isTenantScoped: false, description: "x" },
  "bulk.rebuild": { name: "bulk.rebuild", queueClass: "heavy", isRecurring: false, isTenantScoped: true, description: "x" },
`).replace("6 * 60 * 60 * 1000", "60 * 60 * 1000"),
    "src/lib/a.ts": "export const x = process.env.NEW_LIMIT; export const y = process.env.UNDOCUMENTED_ONE;\n",
    "scripts/second-smoke.ts": "",
    ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - name: Unit tests\n      - name: Migration files check\n",
    "voice-bot/app.py": "x",
  };
  const changes: Change[] = [
    { status: "changed", file: ".github/workflows/ci.yml" },
    { status: "changed", file: "deploy/vps/.env.example" },
    { status: "changed", file: "deploy/vps/docker-compose.yml" },
    { status: "changed", file: "deploy/vps/scripts/check-upgrade-env.py" },
    { status: "added", file: "migrations/0002_bin.sql" },
    { status: "added", file: "migrations/0003_cleanup.sql" },
    { status: "added", file: "scripts/second-smoke.ts" },
    { status: "changed", file: "src/lib/a.ts" },
    { status: "changed", file: "src/lib/server/job-registry.ts" },
    { status: "added", file: "voice-bot/app.py" },
  ];
  // What the old worker does at start: nothing; removes schedules it doesn't know (b0b244f); also those with another interval.
  type OldWorker = "keeps" | "removes-unknown" | "removes-unknown-and-changed";
  const worker = (kind: OldWorker) => `const DEFAULT_REPEAT_MS = 60_000;\nconst a = process.env.REDIS_URL;\n${kind === "keeps" ? "" : kind === "removes-unknown" ? "if (known.has(scheduled.name)) continue;\nawait queue.removeRepeatableByKey(scheduled.key);\n" : "if (intervals.get(scheduled.name) === Number(scheduled.every)) continue;\nawait queue.removeRepeatableByKey(scheduled.key);\n"}`;
  const facts = (oldWorker: boolean | OldWorker) => collectFacts(
    memoryTree("abc1234", { ...before, "scripts/worker.ts": worker(oldWorker === true ? "removes-unknown-and-changed" : oldWorker === false ? "keeps" : oldWorker) }),
    memoryTree("the working tree", { ...after, "scripts/worker.ts": worker("removes-unknown-and-changed") }),
    changes,
    { exceptions: [] },
  );

  it("collects the facts", () => {
    const result = facts(false);
    expect(result.migrations.added.map(entry => [entry.file, entry.problems.map(problem => problem.rule), entry.accepted.map(entry2 => entry2.rule), entry.rollback.length])).toEqual([
      ["0002_bin.sql", [], [], 1],
      ["0003_cleanup.sql", ["index-on-existing-table"], ["drop-column"], 0],
    ]);
    expect(result.migrations.changedOrRemoved).toEqual([]);
    expect(result.settings.files).toEqual([{ file: "deploy/vps/.env.example", added: [{ name: "NEW_LIMIT", commented: true }, { name: "NEW_SECRET", commented: false }], removed: ["OLD_SWITCH"] }]);
    expect(result.settings.requiredAdded).toEqual(["NEW_SECRET"]);
    expect(result.settings.readAdded).toEqual([{ name: "NEW_LIMIT", file: "src/lib/a.ts", documented: true }, { name: "UNDOCUMENTED_ONE", file: "src/lib/a.ts", documented: false }]);
    expect(result.settings.readRemoved).toEqual([{ name: "OLD_SWITCH", file: "src/lib/a.ts" }]);
    expect(result.jobs.added.map(job => job.name)).toEqual(["whatsapp.fetchFiles", "bulk.rebuild"]);
    expect(result.jobs.intervalChanged.map(change => change.job.name)).toEqual(["housekeeping.run"]);
    expect(result.smokes).toEqual({ added: ["scripts/second-smoke.ts"], removed: [] });
    expect(result.ci).toEqual([{ file: ".github/workflows/ci.yml", status: "changed", namesAdded: ["Migration files check"], namesRemoved: [] }]);
    expect(result.deploy.map(change => change.file)).toEqual(["deploy/vps/.env.example", "deploy/vps/docker-compose.yml", "deploy/vps/scripts/check-upgrade-env.py"]);
    expect(result.parts.map(part => part.part)).toEqual(["Voice bot", "Compose file"]);
  });

  it("a released migration that changed or went missing is named", () => {
    const result = collectFacts(memoryTree("abc1234", before), memoryTree("the working tree", { ...after, "migrations/0001_first.sql": `${HEADER}select 1;` }), changes);
    expect(result.migrations.changedOrRemoved).toEqual(["0001_first.sql"]);
    expect(renderNotes(result)).toContain("**Released migrations changed or removed** (the runner will refuse them): `0001_first.sql`.");
  });

  it("rollback steps when the old worker can't remove schedules itself", () => {
    const steps = rollbackSteps(facts(false));
    expect(steps[0]).toBe('First stop the worker and remove the repeat schedules `whatsapp.fetchFiles` from the queue `crm-jobs-operational`: the old worker can\'t run them, and every tick would fail as "Unknown job" and add a row to Failed jobs.');
    expect(steps[1]).toContain("so the job runs at both intervals. To avoid that, stop the worker and remove the repeat schedules `housekeeping.run` from the queue `crm-jobs-operational` before the old version starts.");
    expect(steps.some(step => step.startsWith("Jobs of the new kind `bulk.rebuild` that are still queued fail on the old worker"))).toBe(true);
    expect(steps).toContain("The migrations stay: `rollback.sh` never undoes one, so the old version runs on the new tables and columns.");
    expect(steps).toContain("`0002_bin.sql`, as the file says: One new table, so an older image keeps working and a rollback leaves it unused.");
    expect(steps.find(step => step.startsWith("`0003_cleanup.sql`"))).toContain("removes or rewrites data (drop-column: copied to \"B\".x by 0002; unread since the last release). A rollback doesn't bring it back");
    expect(steps.find(step => step.startsWith("The old version still reads"))).toBe("The old version still reads `OLD_SWITCH`: keep it in `deploy/vps/.env` until a rollback is no longer needed.");
    expect(steps.find(step => step.startsWith("New settings"))).toContain("`NEW_LIMIT`, `NEW_SECRET`, `UNDOCUMENTED_ONE`");
    expect(steps.find(step => step.startsWith("`rollback.sh` starts the old image"))).toContain("2 of them changed (`vps/docker-compose.yml`, `vps/scripts/check-upgrade-env.py`)");
    expect(steps.find(step => step.startsWith("Voice bot"))).toContain("not touched by `rollback.sh`");
    expect(steps[steps.length - 1]).toContain("`sudo LOCAL_IMAGE=1 deploy/vps/scripts/rollback.sh sha-abc1234`");
  });

  it("rollback steps when the old worker removes the schedules it doesn't know", () => {
    const steps = rollbackSteps(facts(true));
    expect(steps[0]).toContain("Nothing to remove by hand for the new jobs: the old worker removes the repeat schedules it doesn't know (`whatsapp.fetchFiles`) when it starts.");
    expect(steps[1]).toBe("The old worker puts back its own interval for `housekeeping.run` when it starts (it removes a schedule whose interval is not its own).");
    expect(steps.some(step => step.startsWith("First stop the worker"))).toBe(false);
    // b0b244f: removes what it doesn't know, but keeps a schedule with another interval beside its own
    const mixed = rollbackSteps(facts("removes-unknown"));
    expect(mixed[0]).toContain("Nothing to remove by hand for the new jobs");
    expect(mixed[1]).toContain("the old worker doesn't remove the new schedule: it adds its own beside it");
  });

  it("writes the notes in the ledger's style", () => {
    const notes = renderNotes(facts(false), new Date("2026-12-25T12:00:00Z"));
    expect(notes.split("\n")[0]).toBe("### 25 Dec 2026 — Release notes from the tree: `abc1234` to the working tree");
    expect(notes).toContain("- **Compared:** `abc1234` with the working tree, uncommitted and new files included: 10 files (4 new, 6 changed, 0 removed).");
    expect(notes).toContain("- **Migrations:** 2 new (`0002_bin.sql`, `0003_cleanup.sql`).");
    expect(notes).toContain("  - `0002_bin.sql`: the check passes. About the old version, the file says: One new table, so an older image keeps working and a rollback leaves it unused.");
    expect(notes).toContain("  - `0003_cleanup.sql`: **the check fails** (line 5 [index-on-existing-table]");
    expect(notes).toContain("Accepted by a comment in the file: drop-column (copied to \"B\".x by 0002; unread since the last release). The file doesn't say whether the old version can run on it.");
    expect(notes).toContain("  - `deploy/vps/.env.example`: added `NEW_LIMIT` (commented out: has a default), `NEW_SECRET` (set in the example: needs a value); removed `OLD_SWITCH`.");
    expect(notes).toContain("  - `check-upgrade-env.py` now refuses to go on without `NEW_SECRET`.");
    expect(notes).toContain("`UNDOCUMENTED_ONE` (src/lib/a.ts; **not in deploy/vps/.env.example**)");
    expect(notes).toContain("  - New: `whatsapp.fetchFiles` (operational queue, every 15 s).");
    expect(notes).toContain("  - New: `bulk.rebuild` (heavy queue, queued when asked for).");
    expect(notes).toContain("  - Interval changed: `housekeeping.run` from every 6 h to every 1 h.");
    expect(notes).toContain("- **Database checks (`scripts/*-smoke.ts`, all run by CI):** 1 new (`second-smoke.ts`).");
    expect(notes).toContain('- **CI:** `.github/workflows/ci.yml` changed; new steps: "Migration files check".');
    expect(notes).toContain("- **Files under `deploy/`:** `vps/.env.example` (changed), `vps/docker-compose.yml` (changed), `vps/scripts/check-upgrade-env.py` (changed).");
    expect(notes).toContain("  - Voice bot (1 file changed): `deploy.sh` doesn't rebuild it");
    expect(notes).toContain("- **Rollback to `sha-abc1234`**");
    expect(notes).toMatch(/\n {2}1\. First stop the worker/);
  });

  it("says so when nothing changed", () => {
    const same = collectFacts(memoryTree("abc1234", before), memoryTree("def5678", before), []);
    const notes = renderNotes(same);
    expect(notes).toContain("- **Migrations:** none.");
    expect(notes).toContain("- **Settings (environment variables):** none added, none removed.");
    expect(notes).toContain("- **Scheduled jobs:** none added, removed or changed.");
    expect(notes).toContain("none added or removed.");
    expect(notes).toContain("- **CI:** unchanged.");
    expect(notes).toContain("- **Files under `deploy/`:** unchanged.");
    expect(rollbackSteps(same)).toHaveLength(1);
  });
});
