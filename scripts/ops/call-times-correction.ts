/**
 * Corrects the length and ring time of past calls from the phone system's own list (a CSV file on
 * standard input). Without --apply it only reports. Steps: docs/ops/OPERATIONS.md.
 *
 *   node_modules/.bin/tsx scripts/ops/call-times-correction.ts --workspace "<exact name or id>" \
 *     --call-id "<column>" --talk "<column>" --ring "<column>" [--allow-longer] [--apply] < calls.csv
 *   node_modules/.bin/tsx scripts/ops/call-times-correction.ts --workspace "<exact name or id>" --undo [--apply]
 *
 * Prints counts and call IDs only, never a name or a phone number.
 */
import { closePool } from "../../src/lib/db/pool";
import { queryAsSystem } from "../../src/lib/db/query";
import { runInWorkspace } from "../../src/lib/db/tenant-context";
import { applyCorrection, callsForCorrection, planCorrection, readCorrectionFile, undoCorrection } from "../../src/lib/server/call-times-correction";

const args = process.argv.slice(2);
const has = (name: string) => args.includes(`--${name}`);
function value(name: string): string {
  const found = args[args.indexOf(`--${name}`) + 1];
  if (!has(name) || !found || found.startsWith("--")) throw new Error(`--${name} is needed`);
  return found;
}
const time = (seconds: number) => `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
const some = (ids: string[]) => (ids.length ? ` (${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", …" : ""})` : "");

async function input(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("Give the file on standard input: … < calls.csv");
  const parts: Buffer[] = [];
  for await (const part of process.stdin) parts.push(Buffer.from(part));
  return Buffer.concat(parts).toString("utf8");
}

async function main() {
  const wanted = value("workspace");
  const workspaces = await queryAsSystem<{ id: string; name: string }>(`select id, name from public."Tenant" where id = $1 or name = $1`, [wanted]);
  if (workspaces.length !== 1) throw new Error(`${workspaces.length || "No"} workspace(s) named "${wanted}"; use its id`);
  const [{ id: tenantId, name }] = workspaces;
  console.log(`Workspace: ${name}`);

  if (has("undo")) {
    const [{ count }] = await queryAsSystem<{ count: number }>(`select count(*)::int as count from public."TelephonyCallLog" where "tenantId" = $1 and metadata ? 'timesBefore'`, [tenantId]);
    if (!has("apply")) return console.log(`${count} corrected call(s) would get their earlier figures back. Nothing was changed; add --apply to do it.`);
    return console.log(`Done: ${await runInWorkspace(tenantId, () => undoCorrection(tenantId))} call(s) have their earlier figures again.`);
  }

  const columns = { callId: value("call-id"), duration: value("talk"), ring: value("ring") };
  const file = readCorrectionFile(await input(), columns);
  const plan = await runInWorkspace(tenantId, async () => planCorrection(file.rows, await callsForCorrection(tenantId, file.rows.map((row) => row.callId)), { allowLonger: has("allow-longer") }));
  console.log([
    `Calls in the file that can be read: ${file.rows.length}`,
    `Lines left out: ${file.unreadable.length}${file.unreadable.slice(0, 5).map((entry) => `\n  line ${entry.line}: ${entry.why}`).join("")}`,
    `Not in the CRM: ${plan.notFound.length}${some(plan.notFound)}`,
    `More than one call in the CRM has that ID, left alone: ${plan.unclear.length}${some(plan.unclear)}`,
    `The file's talk time is longer than the CRM's length, left alone: ${plan.longer.length}${some(plan.longer)}`,
    `Already right: ${plan.same}`,
    `To correct: ${plan.changes.length}`,
    `Talk time of those calls: ${time(plan.talkBefore)} now, ${time(plan.talkAfter)} after`,
    `Connected calls that become "Answered, no talk time": ${plan.noLongerConnected}`,
    ...(plan.changes.length ? ["Examples (seconds):", ...plan.changes.slice(0, 10).map(({ callId, before, after }) => `  ${callId}: length ${before.duration ?? "none"} to ${after.duration ?? "none"}, ring time ${before.ring ?? "none"} to ${after.ring ?? "none"}`)] : []),
  ].join("\n"));
  if (!has("apply")) return console.log("Nothing was changed. Add --apply to correct these calls.");
  const corrected = await runInWorkspace(tenantId, () => applyCorrection(tenantId, plan.changes));
  console.log(`Done: ${corrected} call(s) corrected.${corrected < plan.changes.length ? ` ${plan.changes.length - corrected} changed meanwhile and were left alone; run it again.` : ""} The earlier figures are kept; --undo puts them back.`);
}

main().then(() => closePool()).then(() => process.exit(0), (error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
