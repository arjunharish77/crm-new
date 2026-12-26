#!/usr/bin/env tsx
// Release notes written from the tree (old checklist items 152 and 167). Compares two git points and
// prints what a release and its rollback need, in the plain style of the docs/LEDGER.md entries.
// It writes nothing and changes nothing: read-only git commands (rev-parse, diff --name-status,
// ls-files, ls-tree, show, grep) and file reads.
//
//   npx tsx scripts/release-notes.ts                  the commit docs/crm/CRM.md names as production,
//                                                     against the working tree (uncommitted files too)
//   npx tsx scripts/release-notes.ts <from>           that commit against the working tree
//   npx tsx scripts/release-notes.ts <from> <to>      commit against commit
//
// What it reads: migrations/ (with scripts/check-migrations-lint.ts), the settings lists
// (deploy/vps/*.env.example, deploy/vps/scripts/check-upgrade-env.py, `process.env.X` in src/ and
// scripts/worker.ts), the job list (src/lib/server/job-registry.ts, scripts/worker.ts), the database
// checks (scripts/*-smoke.ts), .github/workflows/ and deploy/. The rollback part holds only what
// follows from those; read it as a start, not as the whole list.
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { FILE_NAME, formatProblem, gitBlobHash, lintMigrations, rollbackSentences, type AcceptedException, type LintProblem } from "./check-migrations-lint";

// ------------------------------------------------------------------------------------------------
// The two sides of the comparison.
// ------------------------------------------------------------------------------------------------

export type Tree = {
  label: string;
  /** A file's text, or null when it isn't there. */
  read(file: string): string | null;
  /** Files under a folder (paths from the repository root). */
  files(folder: string): string[];
  /** `process.env.X` names read under src/ and in scripts/worker.ts, with the first file that reads each. */
  envReads(): Map<string, string>;
};

const ENV_READ = /process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[["']([A-Z][A-Z0-9_]+)["']\]/g;
// As scripts/check-env-documented.js: names the platform sets, not the operator.
const ENV_IGNORED = new Set(["NODE_ENV", "NEXT_RUNTIME", "NEXT_PHASE", "CI", "PORT", "HOSTNAME", "npm_package_version"]);
const ENV_SOURCE = /\.(?:ts|tsx|js|cjs|mjs)$/;

export function envReadsIn(text: string): string[] {
  return [...text.matchAll(ENV_READ)].map(match => match[1] || match[2]).filter(name => !ENV_IGNORED.has(name));
}

function envReadsOf(tree: Pick<Tree, "read" | "files">): Map<string, string> {
  const reads = new Map<string, string>();
  for (const file of [...tree.files("src").filter(name => ENV_SOURCE.test(name)).sort(), "scripts/worker.ts"]) {
    for (const name of envReadsIn(tree.read(file) ?? "")) if (!reads.has(name)) reads.set(name, file);
  }
  return reads;
}

/** A made-up tree for tests. */
export function memoryTree(label: string, content: Record<string, string>): Tree {
  const tree = {
    label,
    read: (file: string) => (Object.prototype.hasOwnProperty.call(content, file) ? content[file] : null),
    files: (folder: string) => Object.keys(content).filter(file => file.startsWith(`${folder.replace(/\/$/, "")}/`)).sort(),
  };
  return { ...tree, envReads: () => envReadsOf(tree) };
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function assertRef(ref: string) {
  if (!/^[A-Za-z0-9._\/~^-]+$/.test(ref) || ref.startsWith("-")) throw new Error(`Not a git ref: ${ref}`);
}

export function gitTree(root: string, ref: string): Tree {
  assertRef(ref);
  return {
    label: ref,
    read(file) {
      try { return git(root, ["show", `${ref}:${file}`]); } catch { return null; }
    },
    files(folder) {
      try { return git(root, ["ls-tree", "-r", "--name-only", ref, "--", folder]).split("\n").filter(Boolean); } catch { return []; }
    },
    envReads() {
      const reads = new Map<string, string>();
      let out = "";
      // One call for the whole tree instead of one `git show` per file. Exit 1 means no match.
      try { out = git(root, ["grep", "-o", "-E", "process\\.env\\.[A-Z][A-Z0-9_]+|process\\.env\\[[\"'][A-Z][A-Z0-9_]+[\"']\\]", ref, "--", "src", "scripts/worker.ts"]); } catch { return reads; }
      for (const line of out.split("\n")) {
        const match = /^[^:]+:([^:]+):(.*)$/.exec(line);
        if (!match || !ENV_SOURCE.test(match[1])) continue;
        for (const name of envReadsIn(match[2])) if (!reads.has(name)) reads.set(name, match[1]);
      }
      return reads;
    },
  };
}

export function workingTree(root: string): Tree {
  const walk = (folder: string, out: string[] = []): string[] => {
    const full = path.join(root, folder);
    if (!fs.existsSync(full)) return out;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === ".git") continue;
      const relative = `${folder}/${entry.name}`;
      if (entry.isDirectory()) walk(relative, out);
      else if (entry.isFile()) out.push(relative);
    }
    return out;
  };
  const tree = {
    label: "the working tree",
    read: (file: string) => { try { return fs.readFileSync(path.join(root, file), "utf8"); } catch { return null; } },
    files: (folder: string) => walk(folder.replace(/\/$/, "")).sort(),
  };
  return { ...tree, envReads: () => envReadsOf(tree) };
}

export type Change = { status: "added" | "changed" | "removed"; file: string };

/** `git diff --name-status --no-renames` lines (and, for the working tree, the untracked files). */
export function parseNameStatus(output: string, untracked = ""): Change[] {
  const changes: Change[] = [];
  for (const line of output.split("\n")) {
    const match = /^([AMDTU])\t(.+)$/.exec(line);
    if (match) changes.push({ status: match[1] === "A" ? "added" : match[1] === "D" ? "removed" : "changed", file: match[2] });
  }
  for (const file of untracked.split("\n").filter(Boolean)) changes.push({ status: "added", file });
  return changes.sort((a, b) => a.file.localeCompare(b.file));
}

// ------------------------------------------------------------------------------------------------
// Parsers.
// ------------------------------------------------------------------------------------------------

/** The commit docs/crm/CRM.md names as running in production ("**Production:** CRM `sha-b0b244f`"). */
export function releasedCommitFromDoc(crmDoc: string): string | null {
  return /\*\*Production:\*\*\s*CRM\s*`sha-([0-9a-f]{7,40})`/.exec(crmDoc)?.[1] ?? null;
}

/** Settings an env example lists: set, or commented out with its default (as check-env-documented.js reads it). */
export function parseEnvExample(text: string): Map<string, { commented: boolean }> {
  const names = new Map<string, { commented: boolean }>();
  for (const line of text.split("\n")) {
    const match = /^\s*(#?)\s*([A-Z][A-Z0-9_]+)=/.exec(line);
    if (match && !(names.has(match[2]) && !names.get(match[2])!.commented)) names.set(match[2], { commented: match[1] === "#" });
  }
  return names;
}

/** Settings deploy/vps/scripts/check-upgrade-env.py refuses to go on without (`required = [...]`, `required += [...]`). */
export function parseRequiredEnv(python: string): string[] {
  const names = new Set<string>();
  for (const match of python.matchAll(/\brequired\s*\+?=\s*\[([^\]]*)\]/g)) {
    for (const name of match[1].matchAll(/['"]([A-Z][A-Z0-9_]+)['"]/g)) names.add(name[1]);
  }
  return [...names].sort();
}

export type JobEntry = { name: string; queueClass: string; recurring: boolean; repeatMs: number | null; repeatText: string | null };

/** `60 * 60_000` -> 3600000. Anything but numbers multiplied gives null (the text is shown instead). */
export function evaluateMs(expression: string): number | null {
  const parts = expression.replace(/_/g, "").split("*").map(part => part.trim());
  if (!parts.length || parts.some(part => !/^\d+(?:\.\d+)?$/.test(part))) return null;
  return parts.reduce((product, part) => product * Number(part), 1);
}

/** The entries of src/lib/server/job-registry.ts, read as text (no import: it may be another commit's file). */
export function parseJobRegistry(source: string): Map<string, JobEntry> {
  const jobs = new Map<string, JobEntry>();
  for (const match of source.matchAll(/^[ \t]*"([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)":\s*\{/gm)) {
    let depth = 0;
    let end = -1;
    let quote: string | null = null;
    for (let i = match.index + match[0].length - 1; i < source.length; i += 1) {
      const ch = source[i];
      if (quote) { if (ch === "\\") i += 1; else if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
      if (ch === "{") depth += 1;
      if (ch === "}") { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) continue;
    const block = source.slice(match.index, end);
    const queueClass = /\bqueueClass:\s*"([a-z]+)"/.exec(block)?.[1];
    if (!queueClass) continue;
    const repeatText = /\brepeatMs:\s*([^,\n}]+)/.exec(block)?.[1].trim() ?? null;
    jobs.set(match[1], { name: match[1], queueClass, recurring: /\bisRecurring:\s*true\b/.test(block), repeatMs: repeatText ? evaluateMs(repeatText) : null, repeatText });
  }
  return jobs;
}

/** The worker's interval for a recurring job with none of its own (`const DEFAULT_REPEAT_MS = 60_000`). */
export function defaultRepeatMs(workerSource: string): number | null {
  const text = /\bDEFAULT_REPEAT_MS\s*=\s*([^;\n]+)/.exec(workerSource)?.[1];
  return text ? evaluateMs(text) : null;
}

export function every(ms: number | null, text: string | null = null): string {
  if (ms === null) return text ? `at the interval \`${text}\`` : "at the worker's usual interval";
  const units: Array<[number, string]> = [[86_400_000, "day"], [3_600_000, "h"], [60_000, "min"], [1000, "s"]];
  for (const [size, unit] of units) {
    if (ms >= size && ms % size === 0) {
      const count = ms / size;
      return unit === "day" ? (count === 1 ? "every day" : `every ${count} days`) : `every ${count} ${unit}`;
    }
  }
  return `every ${ms} ms`;
}

export type JobChanges = {
  added: JobEntry[];
  removed: JobEntry[];
  intervalChanged: Array<{ job: JobEntry; before: JobEntry }>;
  queueChanged: Array<{ job: JobEntry; before: JobEntry }>;
  /** Recurring on one side only (a job that became scheduled, or stopped being). */
  recurringChanged: Array<{ job: JobEntry; before: JobEntry }>;
};

export function diffJobs(before: Map<string, JobEntry>, after: Map<string, JobEntry>, defaults: { before: number | null; after: number | null }): JobChanges {
  const effective = (job: JobEntry, fallback: number | null) => (job.repeatText ? job.repeatMs : fallback);
  const changes: JobChanges = { added: [], removed: [], intervalChanged: [], queueChanged: [], recurringChanged: [] };
  for (const job of after.values()) {
    const old = before.get(job.name);
    if (!old) { changes.added.push(job); continue; }
    if (old.queueClass !== job.queueClass) changes.queueChanged.push({ job, before: old });
    if (old.recurring !== job.recurring) changes.recurringChanged.push({ job, before: old });
    else if (job.recurring && (effective(old, defaults.before) !== effective(job, defaults.after) || (old.repeatMs === null && job.repeatMs === null && old.repeatText !== job.repeatText))) changes.intervalChanged.push({ job, before: old });
  }
  for (const job of before.values()) if (!after.has(job.name)) changes.removed.push(job);
  return changes;
}

/** Step and job names of a workflow file (`name:` lines), for "what CI runs now". */
export function workflowNames(yaml: string): string[] {
  return [...yaml.matchAll(/^\s*(?:-\s+)?name:\s*(.+?)\s*$/gm)].map(match => match[1].replace(/^["']|["']$/g, ""));
}

// ------------------------------------------------------------------------------------------------
// The facts of one comparison.
// ------------------------------------------------------------------------------------------------

export type MigrationFact = { file: string; problems: LintProblem[]; accepted: AcceptedException[]; rollback: string[] };
export type SettingsFileChange = { file: string; added: Array<{ name: string; commented: boolean }>; removed: string[] };

export type ReleaseFacts = {
  from: string;
  to: string;
  changes: Change[];
  migrations: { added: MigrationFact[]; changedOrRemoved: string[]; setProblems: LintProblem[] };
  settings: {
    files: SettingsFileChange[];
    requiredAdded: string[];
    requiredRemoved: string[];
    readAdded: Array<{ name: string; file: string; documented: boolean }>;
    readRemoved: Array<{ name: string; file: string }>;
  };
  jobs: JobChanges & { defaultBefore: number | null; defaultAfter: number | null; oldWorkerRemovesUnknownSchedules: boolean; oldWorkerRemovesChangedIntervals: boolean };
  smokes: { added: string[]; removed: string[] };
  ci: Array<{ file: string; status: Change["status"]; namesAdded: string[]; namesRemoved: string[] }>;
  deploy: Change[];
  parts: Array<{ part: string; files: number; note: string }>;
};

const ENV_FILES = ["deploy/vps/.env.example", "deploy/vps/communications.env.example", "deploy/vps/backup.env.example", "deploy/vps/db-admin.env.example", "deploy/vps/ops.env.example"];

// Things that are built or deployed apart from `deploy.sh` (docs/ops/OPERATIONS.md sections 2 and 6).
const PARTS: Array<{ part: string; prefixes: string[]; note: string }> = [
  { part: "Communications service", prefixes: ["apps/communications/", "packages/communication-contracts/"], note: "its containers are deployed separately: `sudo deploy/vps/scripts/deploy-communications.sh <sha> --build`" },
  { part: "Voice bot", prefixes: ["voice-bot/"], note: "`deploy.sh` doesn't rebuild it: `build voice-bot`, then `up -d --no-deps voice-bot` (calls in progress drop)" },
  { part: "Unnati Vidya website", prefixes: ["apps/unnatividya/"], note: "its own image and database: docs/unnatividya/UNNATIVIDYA.md, Deploy" },
  { part: "ML service", prefixes: ["ml-service/"], note: "its container is rebuilt on its own" },
  { part: "Caddy", prefixes: ["deploy/vps/caddy/"], note: "after the pull, recreate it (`up -d --no-deps --force-recreate caddy`): a reload reads the old file" },
  { part: "Compose file", prefixes: ["deploy/vps/docker-compose.yml"], note: "`deploy.sh` restarts only web and worker: a change to another service takes effect when that service is recreated (OPERATIONS 1.2)" },
  { part: "Dependencies", prefixes: ["package.json", "package-lock.json", "Dockerfile"], note: "the image build installs them; give the owner the install command for the laptop (WORKING_RULES section 2)" },
];

/** `options.exceptions`: the migration check's list of released exceptions (tests pass their own). */
export function collectFacts(base: Tree, head: Tree, changes: Change[], options: { exceptions?: Parameters<typeof lintMigrations>[0]["exceptions"] } = {}): ReleaseFacts {
  const changed = (prefix: string) => changes.filter(change => change.file === prefix || change.file.startsWith(prefix));

  // ---- migrations
  const inFolder = (tree: Tree) => tree.files("migrations").map(file => file.replace(/^migrations\//, "")).filter(name => !name.startsWith(".") && !name.includes("/"));
  const baseMigrations = inFolder(base);
  const headMigrations = inFolder(head);
  const lint = lintMigrations({
    names: headMigrations,
    read: name => head.read(`migrations/${name}`) ?? "",
    released: baseMigrations.map(name => ({ name, hash: gitBlobHash(Buffer.from(base.read(`migrations/${name}`) ?? "", "utf8")) })),
    hashOf: name => { const text = head.read(`migrations/${name}`); return text === null ? null : gitBlobHash(Buffer.from(text, "utf8")); },
    exceptions: options.exceptions,
  });
  const added = headMigrations.filter(name => !baseMigrations.includes(name)).sort();
  const migrations: ReleaseFacts["migrations"] = {
    added: added.map(file => ({
      file,
      problems: lint.problems.filter(problem => problem.file === file),
      accepted: lint.accepted.filter(entry => entry.file === file && entry.by === "comment"),
      rollback: FILE_NAME.test(file) ? rollbackSentences(head.read(`migrations/${file}`) ?? "") : [],
    })),
    changedOrRemoved: lint.problems.filter(problem => problem.rule === "released-changed").map(problem => problem.file),
    setProblems: lint.problems.filter(problem => !added.includes(problem.file) && problem.rule !== "released-changed"),
  };

  // ---- settings
  const files: SettingsFileChange[] = [];
  for (const file of ENV_FILES) {
    const before = parseEnvExample(base.read(file) ?? "");
    const after = parseEnvExample(head.read(file) ?? "");
    const addedNames = [...after].filter(([name]) => !before.has(name)).map(([name, info]) => ({ name, commented: info.commented }));
    const removedNames = [...before.keys()].filter(name => !after.has(name));
    if (addedNames.length || removedNames.length) files.push({ file, added: addedNames, removed: removedNames });
  }
  const requiredBefore = parseRequiredEnv(base.read("deploy/vps/scripts/check-upgrade-env.py") ?? "");
  const requiredAfter = parseRequiredEnv(head.read("deploy/vps/scripts/check-upgrade-env.py") ?? "");
  const readsBefore = base.envReads();
  const readsAfter = head.envReads();
  const documented = parseEnvExample(head.read("deploy/vps/.env.example") ?? "");
  const settings: ReleaseFacts["settings"] = {
    files,
    requiredAdded: requiredAfter.filter(name => !requiredBefore.includes(name)),
    requiredRemoved: requiredBefore.filter(name => !requiredAfter.includes(name)),
    readAdded: [...readsAfter].filter(([name]) => !readsBefore.has(name)).map(([name, file]) => ({ name, file, documented: documented.has(name) })).sort((a, b) => a.name.localeCompare(b.name)),
    readRemoved: [...readsBefore].filter(([name]) => !readsAfter.has(name)).map(([name, file]) => ({ name, file })).sort((a, b) => a.name.localeCompare(b.name)),
  };

  // ---- scheduled jobs
  const baseWorker = base.read("scripts/worker.ts") ?? "";
  const defaults = { before: defaultRepeatMs(baseWorker), after: defaultRepeatMs(head.read("scripts/worker.ts") ?? "") };
  const jobs = {
    ...diffJobs(parseJobRegistry(base.read("src/lib/server/job-registry.ts") ?? ""), parseJobRegistry(head.read("src/lib/server/job-registry.ts") ?? ""), defaults),
    defaultBefore: defaults.before,
    defaultAfter: defaults.after,
    // Since 24 Dec 2026 (b0b244f) a worker removes, when it starts, the schedules of jobs it doesn't have;
    // the release after it also removes the schedules whose interval is not its own.
    oldWorkerRemovesUnknownSchedules: /\bremoveRepeatableByKey\b/.test(baseWorker),
    oldWorkerRemovesChangedIntervals: /\bremoveRepeatableByKey\b/.test(baseWorker) && /\bscheduled\.every\b/.test(baseWorker),
  };

  // ---- database checks and CI
  const smoke = (tree: Tree) => tree.files("scripts").filter(file => /^scripts\/[^/]+-smoke\.ts$/.test(file));
  const [smokesBefore, smokesAfter] = [smoke(base), smoke(head)];
  const ci = changed(".github/").map(change => {
    const before = workflowNames(base.read(change.file) ?? "");
    const after = workflowNames(head.read(change.file) ?? "");
    return { file: change.file, status: change.status, namesAdded: after.filter(name => !before.includes(name)), namesRemoved: before.filter(name => !after.includes(name)) };
  });

  return {
    from: base.label,
    to: head.label,
    changes,
    migrations,
    settings,
    jobs,
    smokes: { added: smokesAfter.filter(file => !smokesBefore.includes(file)), removed: smokesBefore.filter(file => !smokesAfter.includes(file)) },
    ci,
    deploy: changed("deploy/"),
    parts: PARTS.map(part => ({ part: part.part, note: part.note, files: changes.filter(change => part.prefixes.some(prefix => change.file === prefix || change.file.startsWith(prefix))).length })).filter(part => part.files > 0),
  };
}

// ------------------------------------------------------------------------------------------------
// Writing it down.
// ------------------------------------------------------------------------------------------------

const code = (value: string) => `\`${value}\``;
const list = (values: string[]) => values.map(code).join(", ");
const short = (ref: string) => (/^[0-9a-f]{8,40}$/.test(ref) ? ref.slice(0, 7) : ref);
const fileName = (file: string) => file.replace(/^.*\//, "");

/** The steps a rollback to the `from` release needs, as far as the facts give them. */
export function rollbackSteps(facts: ReleaseFacts): string[] {
  const steps: string[] = [];
  const { jobs } = facts;
  const scheduled = (entries: JobEntry[]) => entries.filter(job => job.recurring);
  const unknownToOld = [...scheduled(jobs.added), ...jobs.recurringChanged.filter(change => change.job.recurring).map(change => change.job)];
  const paceChanged = jobs.intervalChanged.map(change => change.job);
  const byQueue = (entries: JobEntry[]) => {
    const queues = new Map<string, string[]>();
    for (const job of entries) queues.set(job.queueClass, [...(queues.get(job.queueClass) ?? []), job.name]);
    return [...queues].map(([queueClass, names]) => `${list(names)} from the queue ${code(`crm-jobs-${queueClass}`)}`).join("; ");
  };
  if (unknownToOld.length) {
    if (jobs.oldWorkerRemovesUnknownSchedules) steps.push(`Nothing to remove by hand for the new jobs: the old worker removes the repeat schedules it doesn't know (${list(unknownToOld.map(job => job.name))}) when it starts. Its log should say so ("removed the schedule of a job this version doesn't have") and Failed jobs should stay empty.`);
    else steps.push(`First stop the worker and remove the repeat schedules ${byQueue(unknownToOld)}: the old worker can't run them, and every tick would fail as "Unknown job" and add a row to Failed jobs.`);
  }
  if (paceChanged.length) {
    if (jobs.oldWorkerRemovesChangedIntervals) steps.push(`The old worker puts back its own interval for ${list(paceChanged.map(job => job.name))} when it starts (it removes a schedule whose interval is not its own).`);
    else steps.push(`The interval of ${list(paceChanged.map(job => job.name))} changed, and the old worker doesn't remove the new schedule: it adds its own beside it, so the job runs at both intervals. To avoid that, stop the worker and remove the repeat schedules ${byQueue(paceChanged)} before the old version starts.`);
  }
  const onDemand = jobs.added.filter(job => !job.recurring);
  if (onDemand.length) steps.push(`Jobs of the new kind${onDemand.length === 1 ? "" : "s"} ${list(onDemand.map(job => job.name))} that are still queued fail on the old worker ("Unknown job"). Let the ${[...new Set(onDemand.map(job => job.queueClass))].join(" and ")} queue empty first, or expect them in Failed jobs.`);
  if (jobs.removed.filter(job => job.recurring).length) steps.push(`The old worker schedules ${list(jobs.removed.filter(job => job.recurring).map(job => job.name))} again by itself.`);

  const { migrations } = facts;
  if (migrations.added.length) {
    steps.push(`The migrations stay: ${code("rollback.sh")} never undoes one, so the old version runs on the new tables and columns.`);
    for (const migration of migrations.added) {
      const removes = migration.accepted.filter(entry => ["drop-table", "drop-column", "truncate", "delete-without-where", "update-without-where", "table-rewrite"].includes(entry.rule));
      if (removes.length) steps.push(`${code(migration.file)} removes or rewrites data (${removes.map(entry => `${entry.rule}: ${entry.reason}`).join("; ")}). A rollback doesn't bring it back: only a restore of the pre-deploy backup does.`);
      else if (migration.rollback.length) steps.push(`${code(migration.file)}, as the file says: ${migration.rollback.join(" ")}`);
      else steps.push(`${code(migration.file)} doesn't say whether the old version can run on it. Read it before relying on a rollback.`);
    }
  }
  const removedSettings = [...new Set([...facts.settings.files.flatMap(file => file.removed), ...facts.settings.readRemoved.map(entry => entry.name), ...facts.settings.requiredRemoved])].sort();
  if (removedSettings.length) steps.push(`The old version still reads ${list(removedSettings)}: keep ${removedSettings.length === 1 ? "it" : "them"} in ${code("deploy/vps/.env")} until a rollback is no longer needed.`);
  const addedSettings = [...new Set([...facts.settings.files.flatMap(file => file.added.map(entry => entry.name)), ...facts.settings.readAdded.map(entry => entry.name)])].sort();
  if (addedSettings.length) steps.push(`New settings (${list(addedSettings)}) can stay in the env files: the old version doesn't read them.`);
  const outside = facts.deploy.filter(change => !/\.env\.example$|\.example$|README\.md$/.test(change.file));
  if (outside.length) steps.push(`${code("rollback.sh")} starts the old image with the files under ${code("deploy/")} as they are in the checkout then. ${outside.length} of them changed (${list(outside.slice(0, 6).map(change => change.file.replace(/^deploy\//, "")))}${outside.length > 6 ? ", ..." : ""}): if a change there has to go back too, the checkout must be put back first (the owner's git step, never with sudo).`);
  for (const part of facts.parts.filter(entry => ["Communications service", "Voice bot", "Unnati Vidya website", "ML service"].includes(entry.part))) {
    steps.push(`${part.part}: not touched by ${code("rollback.sh")}. If it was deployed with this release, roll it back with its own procedure.`);
  }
  const target = /^[0-9a-f]{7,40}$/.test(facts.from) ? `sha-${short(facts.from)}` : `sha-<the short commit of ${facts.from}>`;
  steps.push(`Then, in tmux and outside 02:30 to 04:00 IST: ${code(`sudo LOCAL_IMAGE=1 deploy/vps/scripts/rollback.sh ${target}`)} (the image must still be on the server: ${code("docker images unnatify-crm")}), and read back ${code("curl -s https://app.unnatify.com/api/health")}.`);
  return steps;
}

export function renderNotes(facts: ReleaseFacts, today = new Date()): string {
  const lines: string[] = [];
  const count = (status: Change["status"]) => facts.changes.filter(change => change.status === status).length;
  const date = today.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  lines.push(`### ${date} — Release notes from the tree: ${code(short(facts.from))} to ${facts.to === "the working tree" ? facts.to : code(short(facts.to))}`);
  lines.push(`- **Written by** ${code("scripts/release-notes.ts")} from the files; nothing was run on production. Check it before it goes into the ledger.`);
  lines.push(`- **Compared:** ${code(short(facts.from))} with ${facts.to === "the working tree" ? "the working tree, uncommitted and new files included" : code(short(facts.to))}: ${facts.changes.length} files (${count("added")} new, ${count("changed")} changed, ${count("removed")} removed).`);

  const { migrations } = facts;
  if (!migrations.added.length) lines.push("- **Migrations:** none.");
  else {
    lines.push(`- **Migrations:** ${migrations.added.length} new (${list(migrations.added.map(entry => entry.file))}). ${code("deploy.sh")} takes a backup, stops web and worker, and applies them.`);
    for (const migration of migrations.added) {
      const check = migration.problems.length ? `**the check fails** (${migration.problems.map(problem => formatProblem(problem).replace(`${migration.file}`, "line").replace(/^line:/, "line ")).join(" | ")})` : "the check passes";
      const accepted = migration.accepted.length ? ` Accepted by a comment in the file: ${migration.accepted.map(entry => `${entry.rule} (${entry.reason})`).join("; ")}.` : "";
      const rollback = migration.rollback.length ? ` About the old version, the file says: ${migration.rollback.join(" ")}` : " The file doesn't say whether the old version can run on it.";
      lines.push(`  - ${code(migration.file)}: ${check}.${accepted}${rollback}`);
    }
  }
  if (migrations.changedOrRemoved.length) lines.push(`  - **Released migrations changed or removed** (the runner will refuse them): ${list(migrations.changedOrRemoved)}.`);
  for (const problem of migrations.setProblems) lines.push(`  - **Check:** ${formatProblem(problem)}`);

  const { settings } = facts;
  const settingLines: string[] = [];
  for (const file of settings.files) {
    const added = file.added.map(entry => `${code(entry.name)}${entry.commented ? " (commented out: has a default)" : " (set in the example: needs a value)"}`).join(", ");
    settingLines.push(`  - ${code(file.file)}: ${[added ? `added ${added}` : "", file.removed.length ? `removed ${list(file.removed)}` : ""].filter(Boolean).join("; ")}.`);
  }
  if (settings.requiredAdded.length || settings.requiredRemoved.length) {
    settingLines.push(`  - ${code("check-upgrade-env.py")} ${[settings.requiredAdded.length ? `now refuses to go on without ${list(settings.requiredAdded)}` : "", settings.requiredRemoved.length ? `no longer asks for ${list(settings.requiredRemoved)}` : ""].filter(Boolean).join("; ")}.`);
  }
  if (settings.readAdded.length) settingLines.push(`  - Read by the code for the first time: ${settings.readAdded.map(entry => `${code(entry.name)} (${entry.file}${entry.documented ? "" : "; **not in deploy/vps/.env.example**"})`).join(", ")}.`);
  if (settings.readRemoved.length) settingLines.push(`  - No longer read by the code: ${settings.readRemoved.map(entry => `${code(entry.name)} (was read in ${entry.file})`).join(", ")}.`);
  if (settingLines.length) lines.push("- **Settings (environment variables):**", ...settingLines);
  else lines.push("- **Settings (environment variables):** none added, none removed.");

  const { jobs } = facts;
  const pace = (job: JobEntry, fallback: number | null) => every(job.repeatText ? job.repeatMs : fallback, job.repeatMs === null ? job.repeatText : null);
  const jobLines: string[] = [];
  for (const job of jobs.added) jobLines.push(`  - New: ${code(job.name)} (${job.queueClass} queue, ${job.recurring ? pace(job, jobs.defaultAfter) : "queued when asked for"}).`);
  for (const job of jobs.removed) jobLines.push(`  - Removed: ${code(job.name)} (${job.queueClass} queue${job.recurring ? `, was ${pace(job, jobs.defaultBefore)}` : ""}).`);
  for (const change of jobs.intervalChanged) jobLines.push(`  - Interval changed: ${code(change.job.name)} from ${pace(change.before, jobs.defaultBefore)} to ${pace(change.job, jobs.defaultAfter)}.`);
  for (const change of jobs.queueChanged) jobLines.push(`  - Moved: ${code(change.job.name)} from the ${change.before.queueClass} queue to the ${change.job.queueClass} queue.`);
  for (const change of jobs.recurringChanged) jobLines.push(`  - ${code(change.job.name)} ${change.job.recurring ? `is now scheduled (${pace(change.job, jobs.defaultAfter)})` : "is no longer scheduled (queued when asked for)"}.`);
  if (jobs.defaultBefore !== jobs.defaultAfter) jobLines.push(`  - The usual interval of jobs with none of their own changed from ${every(jobs.defaultBefore)} to ${every(jobs.defaultAfter)}.`);
  if (jobLines.length) lines.push("- **Scheduled jobs:**", ...jobLines);
  else lines.push("- **Scheduled jobs:** none added, removed or changed.");

  const smokeParts = [facts.smokes.added.length ? `${facts.smokes.added.length} new (${list(facts.smokes.added.map(fileName))})` : "", facts.smokes.removed.length ? `${facts.smokes.removed.length} removed (${list(facts.smokes.removed.map(fileName))})` : ""].filter(Boolean);
  lines.push(`- **Database checks (${code("scripts/*-smoke.ts")}, all run by CI):** ${smokeParts.length ? `${smokeParts.join("; ")}.` : "none added or removed."}`);
  if (!facts.ci.length) lines.push("- **CI:** unchanged.");
  for (const file of facts.ci) {
    const detail = [file.namesAdded.length ? `new steps: ${file.namesAdded.map(name => `"${name}"`).join(", ")}` : "", file.namesRemoved.length ? `steps gone or renamed: ${file.namesRemoved.map(name => `"${name}"`).join(", ")}` : ""].filter(Boolean).join("; ");
    lines.push(`- **CI:** ${code(file.file)} ${file.status}${detail ? `; ${detail}` : "; the same steps, changed inside"}.`);
  }

  if (!facts.deploy.length) lines.push(`- **Files under ${code("deploy/")}:** unchanged.`);
  else lines.push(`- **Files under ${code("deploy/")}:** ${facts.deploy.map(change => `${code(change.file.replace(/^deploy\//, ""))} (${change.status})`).join(", ")}.`);
  if (facts.parts.length) {
    lines.push("- **Not covered by `deploy.sh` alone:**");
    for (const part of facts.parts) lines.push(`  - ${part.part} (${part.files} file${part.files === 1 ? "" : "s"} changed): ${part.note}.`);
  }

  const target = /^[0-9a-f]{7,40}$/.test(facts.from) ? code(`sha-${short(facts.from)}`) : code(facts.from);
  lines.push(`- **Rollback to ${target}** (what follows from the files above; add what only people know):`);
  rollbackSteps(facts).forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));
  return `${lines.join("\n")}\n`;
}

// ------------------------------------------------------------------------------------------------
// Command line.
// ------------------------------------------------------------------------------------------------

function main() {
  const root = path.join(__dirname, "..");
  const args = process.argv.slice(2).filter(arg => !arg.startsWith("--"));
  if (process.argv.includes("--help") || args.length > 2) {
    process.stdout.write("Usage: npx tsx scripts/release-notes.ts [<from commit> [<to commit>]]\nWithout <from>: the commit docs/crm/CRM.md names as production. Without <to>: the working tree.\n");
    process.exit(args.length > 2 ? 2 : 0);
  }
  const named: string | null = args[0] ?? releasedCommitFromDoc(fs.readFileSync(path.join(root, "docs", "crm", "CRM.md"), "utf8"));
  if (!named) { process.stderr.write("docs/crm/CRM.md doesn't name the production commit (\"**Production:** CRM `sha-...`\"). Give it as the first argument.\n"); process.exit(2); }
  const from = named.replace(/^sha-/, "");
  const to = args[1]?.replace(/^sha-/, "") ?? null;
  for (const ref of [from, to]) {
    if (!ref) continue;
    assertRef(ref);
    try { git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]); } catch { process.stderr.write(`${ref} is not a commit in this repository.\n`); process.exit(2); }
  }
  const changes = to
    ? parseNameStatus(git(root, ["diff", "--name-status", "--no-renames", from, to]))
    : parseNameStatus(git(root, ["diff", "--name-status", "--no-renames", from]), git(root, ["ls-files", "--others", "--exclude-standard"]));
  const facts = collectFacts(gitTree(root, from), to ? gitTree(root, to) : workingTree(root), changes);
  process.stdout.write(renderNotes(facts));
}

if (process.argv[1] && /release-notes\.ts$/.test(process.argv[1])) main();
