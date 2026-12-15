/**
 * Old name of the G5 rewrap job, kept so existing runbooks still find it: it runs
 * scripts/secrets-rewrap.ts with the same flags. Like the new name it is a DRY RUN unless --apply
 * is given (G5 review item 6); it used to write by default.
 *   npx tsx scripts/encrypt-secrets-at-rest.ts                    # dry run: counts only
 *   npx tsx scripts/encrypt-secrets-at-rest.ts --apply [--tenant=<id>]
 */
import { runRewrapCli } from "./secrets-rewrap";

runRewrapCli(process.argv.slice(2)).then(
  code => process.exit(code),
  error => { console.error(error instanceof Error ? error.message.slice(0, 300) : "SECRET_REWRAP_FAILED"); process.exit(1); },
);
