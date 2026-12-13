/**
 * Phase B B1-3 (spec §19, G5 contract): prove the LIVE master key opens the sealed values found in a
 * restored backup. The master key is never part of a backup set; the weekly restore test reads it
 * from the server's protected env file at run time and pipes it here on stdin, so it never appears
 * in a process list, a log or `docker inspect`.
 *
 * stdin: line 1 = the live key; every further non-empty line = one sealed value ("v1:iv:tag:data").
 * stdout: one JSON line {"ok", "checked", "opened", "failed"}: never a key or a plaintext.
 * Exit: 0 all opened (or none to check), 1 any failed, 2 no key on stdin.
 *
 * Run (by backup-restore-test.sh, in the CRM image with no network):
 *   docker run --rm -i --network none <crm image> node_modules/.bin/tsx scripts/ops/secret-key-check.ts
 *
 * When G5 (versioned keyring + SecretKeyCheck canary) lands, this check moves to the canary.
 */
import { decryptSecretAtRest } from "../../src/lib/server/secret-encryption";

export function checkSealedValues(key: string, sealed: string[]) {
  const previous = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
  process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = key;
  let opened = 0;
  try {
    for (const value of sealed) {
      try {
        decryptSecretAtRest(value);
        opened++;
      } catch {
        // counted as failed below; the reason (wrong key or tampered) is not printed
      }
    }
  } finally {
    if (previous === undefined) delete process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
    else process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = previous;
  }
  return { checked: sealed.length, opened, failed: sealed.length - opened };
}

export async function main(input: string, out: (line: string) => void = line => console.log(line)) {
  const lines = input.split("\n").map(line => line.replace(/\r$/, ""));
  const key = lines[0] ?? "";
  if (!key) {
    out(JSON.stringify({ ok: false, error: "SECRET_KEY_MISSING" }));
    return 2;
  }
  const result = checkSealedValues(key, lines.slice(1).map(line => line.trim()).filter(Boolean));
  out(JSON.stringify({ ok: result.failed === 0, ...result }));
  return result.failed === 0 ? 0 : 1;
}

async function readStdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && /secret-key-check\.ts$/.test(process.argv[1])) {
  readStdin().then(main).then(
    code => { process.exitCode = code; },
    () => { console.log(JSON.stringify({ ok: false, error: "SECRET_KEY_CHECK_FAILED" })); process.exitCode = 1; },
  );
}
