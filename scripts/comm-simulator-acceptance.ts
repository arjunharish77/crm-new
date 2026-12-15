/**
 * Communications P1 simulator acceptance (p1-3 Task P1-3.6; release runbook Phase H; closes gap G-1).
 *
 * Creates one platform intent per SES mailbox-simulator scenario (success, bounce, complaint,
 * suppressionlist, ooto @simulator.amazonses.com; a hard-coded allowlist, no other recipient is
 * possible), then waits for the communications service to send them, the event intake to store the
 * SES events and the CRM projection job to project them, and prints a PASS/FAIL table with timings.
 * Simulator bounces and complaints are expected to be IGNORED_SIMULATOR and never suppressed.
 * Logic and the full rules: scripts/lib/comm-simulator-acceptance.ts.
 *
 * Runs in a one-off CRM `worker` container (it has the CRM database login, the secret keyring that
 * seals the intent payload, APP_URL and the COMM_PLATFORM_* settings; `run --rm --no-deps` leaves
 * the running worker alone). On the VPS (runbook Phase H, sender in COMM_SES_SEND_MODE=simulator):
 *
 *   sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts \
 *     --subject-user-id <your platform-admin user id> --dry-run
 *   sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts \
 *     --subject-user-id <your platform-admin user id> --confirm simulator-only
 *   sudo $DC run --rm --no-deps worker node_modules/.bin/tsx scripts/comm-simulator-acceptance.ts \
 *     --cleanup --confirm simulator-only
 *
 * Exit code: 0 every scenario PASS, 1 a scenario failed, 2 refused or usage error.
 * Output: codes, ids, event types and simulator addresses only; never a payload, subject or other address.
 */
import dotenv from "dotenv";
import { closePool, getPool } from "../src/lib/db/pool";
import { parseSimArgs, runSimulatorAcceptance, SimAcceptanceError } from "./lib/comm-simulator-acceptance";

// Outside a container (local use) the usual env files; inside one they don't exist (no-op).
dotenv.config({ path: ".env.local", override: false, quiet: true });
dotenv.config({ path: ".env", override: false, quiet: true });

async function main(): Promise<number> {
  let args: ReturnType<typeof parseSimArgs>;
  try {
    args = parseSimArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof SimAcceptanceError) {
      console.error(`REFUSED ${error.code}: ${error.detail ?? ""}`.trimEnd());
      return 2;
    }
    throw error;
  }
  try {
    const pool = getPool();
    return await runSimulatorAcceptance(args, { connect: () => pool.connect(), query: pool, print: line => console.log(line) });
  } finally {
    await closePool().catch(() => undefined);
  }
}

main().then(
  code => { process.exitCode = code; },
  (error: unknown) => {
    // Stable codes only: a database error message can carry values.
    const value = error as { code?: unknown; name?: unknown } | null;
    if (error instanceof SimAcceptanceError) {
      console.error(`REFUSED ${error.code}`);
      process.exitCode = 2;
      return;
    }
    console.error(`ERROR ${typeof value?.code === "string" ? value.code : typeof value?.name === "string" ? value.name : "SIM_ACCEPTANCE_FAILED"}`);
    process.exitCode = 1;
  },
);
