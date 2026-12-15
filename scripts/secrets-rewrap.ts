/**
 * G5 §4.2 rewrap job (G5_CREDENTIAL_CONTRACT.md): moves every registered secret to the current
 * write format and key: plain text -> sealed, v1 -> current, v2 under an older key -> current.
 * Registry-driven (src/lib/server/secret-locations.ts), batches of 100, compare-and-swap updates,
 * idempotent and resumable. Values are never printed: only ids, purposes, key ids and counts.
 * Rows that can't be opened are reported (exit 2) and never overwritten.
 *
 *   npx tsx scripts/secrets-rewrap.ts --dry-run              # counts per location and key id (the default)
 *   npx tsx scripts/secrets-rewrap.ts --apply                # rewrap every workspace
 *   npx tsx scripts/secrets-rewrap.ts --apply --tenant=<id>  # one workspace
 *   add --json for the machine-readable report
 * Production (VPS): docker compose exec worker node_modules/.bin/tsx scripts/secrets-rewrap.ts --dry-run
 * It needs the same keyring (SECRET_KEYRING_FILE) and SECRET_WRITE_FORMAT as web and worker.
 * scripts/encrypt-secrets-at-rest.ts is the old name for this job and runs it unchanged (also a dry
 * run unless --apply). Once a v2 key is in use it refuses to run with SECRET_WRITE_FORMAT=v1 or unset.
 */
import { createRequire } from "module";
import { getPool } from "../src/lib/db/pool";
import { rewrapSecrets, type RewrapReport } from "../src/lib/server/secret-rewrap";

export function parseRewrapArgs(argv: string[]) {
  const tenantArg = argv.find(arg => arg.startsWith("--tenant="));
  const apply = argv.includes("--apply") && !argv.includes("--dry-run");
  return { dryRun: !apply, tenantId: tenantArg ? tenantArg.slice("--tenant=".length) || undefined : undefined, json: argv.includes("--json") };
}

export function formatRewrapReport(report: RewrapReport) {
  const lines = [
    `${report.dryRun ? "Dry run (nothing written)" : "Rewrap"}: write format ${report.writeFormat}, current key ${report.currentKeyId}${report.tenantId ? `, workspace ${report.tenantId}` : ", all workspaces"}`,
  ];
  for (const entry of report.entries) {
    const states = Object.entries(entry.values).map(([state, count]) => `${state}=${count}`).join(" ") || "none";
    lines.push(`  ${entry.purpose.padEnd(36)} rows=${entry.rows} values: ${states}; ${report.dryRun ? "would rewrap" : "rewrapped"}=${entry.rewrapped} updated=${entry.rowsUpdated} raced=${entry.raced} unreadable=${entry.failed.length}`);
    for (const failure of entry.failed) lines.push(`    unreadable: ${entry.table} id=${failure.id} workspace=${failure.tenantId ?? "platform"} ${failure.column}${failure.field ? `.${failure.field}` : ""} (${failure.code})`);
  }
  lines.push(`Totals: rows=${report.totals.rows} ${report.dryRun ? "would rewrap" : "rewrapped"}=${report.totals.rewrapped} updated=${report.totals.rowsUpdated} raced=${report.totals.raced} unreadable=${report.totals.failed}`);
  return lines.join("\n");
}

export async function runRewrapCli(argv: string[]) {
  // Loads .env.local / .env the same way the smoke scripts do (inside the containers the env is already set).
  createRequire(import.meta.url)("./db-utils.js");
  const options = parseRewrapArgs(argv);
  try {
    const report = await rewrapSecrets({ dryRun: options.dryRun, tenantId: options.tenantId });
    console.log(options.json ? JSON.stringify(report, null, 2) : formatRewrapReport(report));
    return report.totals.failed ? 2 : 0;
  } finally {
    await getPool().end().catch(() => undefined);
  }
}

if (process.argv[1] && /secrets-rewrap\.ts$/.test(process.argv[1])) {
  runRewrapCli(process.argv.slice(2)).then(
    code => process.exit(code),
    error => { console.error(error instanceof Error ? error.message.slice(0, 300) : "SECRET_REWRAP_FAILED"); process.exit(1); },
  );
}
