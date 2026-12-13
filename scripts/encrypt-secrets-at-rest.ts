/**
 * Encrypt every secret still stored as plain text: API key secrets, provider and integration
 * secretConfig, inbound-webhook secrets, telephony webhook secrets and click-to-call header
 * values, and TOTP seeds. Idempotent.
 *   npx tsx scripts/encrypt-secrets-at-rest.ts --dry-run          # counts only
 *   npx tsx scripts/encrypt-secrets-at-rest.ts                    # all workspaces
 *   npx tsx scripts/encrypt-secrets-at-rest.ts --tenant=<id>      # one workspace
 * Production (VPS): docker compose exec worker node_modules/.bin/tsx scripts/encrypt-secrets-at-rest.ts
 * Needs the same MARKETPLACE_SECRET_ENCRYPTION_KEY as the web and worker containers.
 */
import { createRequire } from "module";
import { getPool } from "../src/lib/db/pool";
import { encryptPlaintextSecrets } from "../src/lib/server/secret-backfill";

// Loads .env.local / .env the same way the smoke scripts do (inside the containers the env is already set).
createRequire(import.meta.url)("./db-utils.js");

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const tenantArg = process.argv.find((arg) => arg.startsWith("--tenant="));
  const counts = await encryptPlaintextSecrets({ dryRun, tenantId: tenantArg ? tenantArg.slice("--tenant=".length) : undefined });
  console.log(`${dryRun ? "Would encrypt" : "Encrypted"}: ${JSON.stringify(counts)}`);
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await getPool().end().catch(() => undefined); process.exit(process.exitCode ?? 0); });
