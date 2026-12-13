/**
 * Builds (or with --reset, rebuilds) the separate demo workspace "Unnati Demo University".
 *   npm run demo:seed                          # local
 *   npm run demo:reset                         # local, rebuild
 *   npm run demo:seed -- --size=small          # a smaller workspace
 *   DEMO_PASSWORD='…' npm run demo:seed -- --confirm-production   # any non-local database (run inside the web container)
 * A non-local database needs --confirm-production and an explicit DEMO_PASSWORD (the default is local-only).
 * Never touches another workspace and never sends anything (see docs/phase-a/d-demo-prefill.md).
 */
import { createRequire } from "module";
import { closePool } from "../src/lib/db/pool";
import { getEffectiveSecurityPolicy } from "../src/lib/server/security-policy";
import { appBaseUrl } from "../src/lib/server/system-email";
import { assertDemoPassword, assertSafeTarget, DEMO_WORKSPACE, demoPassword, parseDemoArgs } from "./demo/config";
import { checkDemoPassword } from "./demo/people";
import { buildDemoWorkspace, formatCredentials } from "./demo/build";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  const args = parseDemoArgs(process.argv.slice(2));
  const urls = [d.appDatabaseUrl(), d.directDatabaseUrl()];
  const { password, isDefault } = demoPassword(process.env);
  // Everything that can refuse does so before anything is written, including before the wipe on --reset.
  assertSafeTarget(urls, args);
  assertDemoPassword(urls, { isDefault });
  const problems = checkDemoPassword(password, await getEffectiveSecurityPolicy(null));
  if (problems.length) throw new Error(`DEMO_PASSWORD doesn't meet the password policy: ${problems.join("; ")}`);
  const started = Date.now();
  const result = await buildDemoWorkspace(DEMO_WORKSPACE, args, password, d.directDatabaseUrl(), (line) => console.log(line));
  console.log("");
  console.log("Safety check passed: no provider, queued message, running campaign, active journey or schedule, webhook, pending automation job or voice bot.");
  console.log(formatCredentials(DEMO_WORKSPACE, (["admin", "head", "senior", "priya", "arjun", "partner"] as const).map((key) => result.people[key]), password, appBaseUrl()));
  console.log(`Counts: ${Object.entries(result.counts).map(([key, value]) => `${value} ${key}`).join(" · ")}`);
  console.log(`Done in ${Math.round((Date.now() - started) / 1000)} s.`);
}

let exitCode = 0;
main()
  .catch((error) => { console.error(error instanceof Error ? error.message : error); exitCode = 1; })
  .finally(async () => {
    // The app pool would keep the process alive; close it and exit with the real code.
    try { await closePool(); } catch { /* already closed */ }
    process.exit(exitCode);
  });
