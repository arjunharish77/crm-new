import { runCredentialCheck } from "../credential-check";

// Command entry for the credential check (see ../credential-check.ts). Exit 0 when this role's
// files and profile check out (and STS confirms the caller, when installed), 1 otherwise.
runCredentialCheck()
  .then(report => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  })
  .catch(() => {
    process.stdout.write(`${JSON.stringify({ ok: false, environment: "CHECK_CRASHED" })}\n`);
    process.exit(1);
  });
