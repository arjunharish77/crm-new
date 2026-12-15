# G5 backup canary report: B1 backup and restore scripts moved to the keyring

**Date:** 13 December 2026.

**Scope:** [G5 contract](../G5_CREDENTIAL_CONTRACT.md) §3.3 ("How a restore gets it": proof via the `SecretKeyCheck` canary) and §4.1 step 5. This is the "pending restore-test change" from [G5_OPS_REPORT.md](G5_OPS_REPORT.md), plus its finding 2: `backup-offsite.sh` must strip by keyring value.

**State:** implemented and tested in the repository only. Nothing was run on the VPS or in production, and nothing was deployed. Docker isn't installed on this machine, so the `docker run` lines were checked only through the stubs.

## Files changed

- `deploy/vps/scripts/backup-restore-test.sh`: keyring mode, env-copy check against the keyring, `canaryKeyIds` in the JSON line, header updated.
- `deploy/vps/scripts/backup-offsite.sh`: lines holding keyring key material are dropped from the env copy, then a refusal check runs.
- `deploy/vps/scripts/keyring_tool.py`: new subcommand `env-holders`. It compares env lines with `legacyV1` and every `keys.*.key` in memory, and prints names only. Both backup scripts use it.
- `scripts/ops/secret-key-check.ts`: new `--canary` mode. Legacy mode is unchanged.
- `tests/helpers/keyring-fixtures.ts` (new): writes the keyring file and makes canary and sealed values with the app's own `encryptSecretWith`.
- `tests/backup-restore-test-script.test.ts`: +9 tests; the existing first test also checks `canaryKeyIds: null` and that the v1-only SQL is unchanged. Describe block now `{ timeout: 30_000 }`.
- `tests/backup-offsite-script.test.ts`: +5 tests; `{ timeout: 30_000 }`.
- `tests/secret-key-check.test.ts`: +9 tests (canary mode, plus parity of the unwrap with `secret-encryption.ts`).
- `tests/keyring-scripts.test.ts`: +3 tests (`env-holders`).
- `docs/runbooks/BACKUP_AND_RESTORE.md`: the `env.age` row, the restore-test JSON line, and two "common failures" entries.
- `docs/runbooks/SECRET_KEYS.md`: §1 table rows for the master key and `.env` secrets, the §3 step 4 preconditions, the §3 step 5 description, and the §8 script reference row.

Not touched: `src/lib/server/secret-*.ts` (imported only), `docker-compose.yml`, `deploy.sh`, the shared records, and any telephony, communications or voice code.

## Behaviour

**"Keyring configured"** means `CRM_SECRET_KEYRING_HOST_FILE` is non-empty in `deploy/vps/.env` (empty counts as unset).
- If it names a file that is missing or unreadable, both scripts exit 2. They do not fall back silently: web and worker can't start in that state either.
- `backup-restore-test.sh` also requires an absolute path made of `[A-Za-z0-9._/-]`, because the path goes into `docker run -v`.
- Both scripts run as root, which can read the uid-1001, mode-0400 file.

### backup-restore-test.sh

**Without a keyring** (installs before G5 step 1; today's production): behaviour is unchanged.
- The master key from `.env` is still required (otherwise exit 2).
- The env copy must not have the master-key line or the master key's value.
- The SQL samples `v1:` values only (byte-for-byte the same query as before).
- The check runs as `docker run --rm -i --network none <image> … secret-key-check.ts`, with the key on stdin.
- The JSON line gains `"canaryKeyIds":null`.

**With a keyring:**
1. **Configuration.** `MARKETPLACE_SECRET_ENCRYPTION_KEY` becomes optional. With it present (steps 1–3), its value is still checked against the env copy. Without it (after step 4), the keyring alone is used.
2. **Env-copy check.** These checks run in this order:
   - the `MARKETPLACE_SECRET_ENCRYPTION_KEY=` line check, as before;
   - the master-key value check, when the key is present;
   - `keyring_tool.py env-holders` on the decrypted `env`. It runs on the host as root, compares values in memory, and fails on any line that contains `legacyV1` or a keyring key: exit 6, naming the env names or `line:N` only.
3. **Canary check.**
   - The SQL samples `v1:` and `v2:<keyId>:` values. It also reads `select 'canary ' || "keyId" || ' ' || ciphertext from "SecretKeyCheck"` from the restored database; if that fails, it exits 6.
   - Both go on stdin to `docker run --rm -i --network none -v <host keyring>:/run/secrets/crm_secret_keyring:ro -e SECRET_KEYRING_FILE=/run/secrets/crm_secret_keyring <image> node_modules/.bin/tsx scripts/ops/secret-key-check.ts --canary`.
   - Key material never appears in argv, env or logs: only the path is passed.
   - A checker exit of 1 means exit 6, and the checker's JSON line (ids and codes only) is logged first. A checker exit of 2 means exit 2: the keyring is unloadable in the image (uid or mode) or the input was bad.
4. **Pass/fail rules** (in `checkCanary`, using the app's `verifyKeyCheckRows`):
   - every keyring key id with a canary row must open it (`failed`);
   - the keyring's `current` key must have a row (`currentMissing`);
   - a keyring key without a row that is not current is only reported (`missing`);
   - canary rows for ids that are not in the keyring are only reported (`canaryWithoutKey`);
   - sampled `v1` values must open through `legacyV1`. A v1 value with no `legacyV1` is reported as `unknownKeyIds: ["legacyv1"]`;
   - for sampled `v2` values, the key id must be in the keyring (otherwise `unknownKeyIds`, which fails), and that key must unwrap the value's data key.
5. **Output.** The final JSON line gains `"canaryKeyIds":["k…","legacyv1"]`: the ids opened, never key material. `sealedChecked` is the number of sampled values.

**Why the v2 samples are only unwrapped.** A `v2` payload's AAD includes its purpose and workspace (`crm-secret.v2.<keyId>.<purpose>.<scope>`), and only the registry row knows those. The data-key wrap's AAD is `crm-dek.v2.<keyId>` alone, so unwrapping it proves the key.
- `secret-encryption.ts` doesn't export the unwrap, so `unwrapsDataKey` reimplements those ~15 lines.
- A test proves parity: the unwrap succeeds exactly when the app opens the value, and it rejects the wrong key, a relabelled key id, a tampered edk and bad shapes.
- The canary itself goes through the app's own `verifyKeyCheckRows` and `openSecretWithoutRecord`, imported from `src/lib/server/…`. The current script already imported from `src/` this way, and the image ships `src/`, `tsconfig.json` and `scripts/`.

### backup-offsite.sh

**Without a keyring:** unchanged.

**With a keyring:**
- Before the env copy is written, `keyring_tool.py env-holders --equal` names the live `.env` lines whose value equals `legacyV1` or a keyring key. It parses values exactly as the script does: every CR removed, one pair of surrounding quotes stripped.
- Those lines are written as `# NAME=<removed…>`, and their names are recorded in `envRemovedKeys` and in the log line. This is in addition to the master-key name and value rules, which still apply while that line exists.
- After the copy is written, a contains-mode check refuses (exit 3, before encryption or upload) if key material still appears anywhere in it, for example inside a longer value.
- Result: after G5 step 4, `JWT_SECRET` (= `legacyV1` today) can't land in `env.age`.

## Verification (exact results)

- `npx vitest run tests/backup-restore-test-script.test.ts`: **22 passed** (35.6 s for the file; the slowest test 2.3 s; the keyring tests run the **real** `secret-key-check.ts --canary` through the docker stub).
- `npx vitest run tests/backup-offsite-script.test.ts`: **20 passed**.
- `npx vitest run tests/secret-key-check.test.ts tests/keyring-scripts.test.ts tests/secret-keyring.test.ts`: **3 files, 45 passed** (before the last cleanup of one `keyring-scripts` test; the full run below includes the final version).
- One end-to-end check against a **disposable PG16** (port 55434, 127.0.0.1 only, no unix socket, under the scratchpad; stopped and removed afterwards):
  - setup: `SecretKeyCheck` plus a table with a v1 value inside JSON and a v2 value;
  - the script's exact sampling SQL (both variants) and the canary query, run for real;
  - output piped into `secret-key-check.ts --canary` with a 0400 keyring file;
  - result: `ok:true, canaryKeyIds ["k202612","legacyv1"], checked 2, opened 2`;
  - the legacy SQL variant returned only the v1 value.
- `npx tsc --noEmit`: **0 errors**.
- `npx eslint` on the 6 changed or new TS files: clean.
- `bash -n` with `/bin/bash` (GNU bash **3.2.57**) and `/bin/sh` on both scripts: ok. **Bash 5 was not run: no bash 5 is installed on this machine** (no Homebrew bash, no Docker). Nothing bash-4-only is used.
- `python3 -m py_compile deploy/vps/scripts/keyring_tool.py`: ok.
- `node scripts/check-env-documented.js`: all 56 settings documented (no new setting).
- Full `npx vitest run`: **389 files, 4,842 tests, all passed** (112 s).

## Not done, and notes for the operator

- **Not run on the VPS.** The real `docker run -v …:ro` with the uid-1001, mode-0400 file inside the image is untested here. Before G5 step 4, run `sudo deploy/vps/scripts/backup-restore-test.sh` by hand on the server and expect exit 0 with `canaryKeyIds`. That is SECRET_KEYS §3 step 5.
- **Image dependency.** Keyring mode needs a CRM image whose `scripts/ops/secret-key-check.ts` has `--canary` (this change). An older image reads the first canary line as a "key" and fails with exit 6. Keyring mode only starts once `CRM_SECRET_KEYRING_HOST_FILE` is set, which happens at G5 step 1 together with deploying the G5 release, so ship this change in or before that release.
- **Host `python3`** is now needed by both backup scripts, but only when the keyring is configured. The keyring scripts and `check-upgrade-env.py` already need it.
- **Scope.** `docker-compose.yml`, `deploy.sh` and the shared records (PROGRESS, AGENT_HANDOFF, TRACEABILITY, NEXT_AGENT_PROMPT, phase ledgers) were not touched, by instruction. The coordinator should record this slice there.
- **Scratchpad cleanup side effect.** After the PG16 check, the cleanup ran `chmod -R u+w` on the session scratchpad and `rm -f` on its **top-level** `*.sql` files. Only this task's three temporary `.sql` files were meant. If another agent kept a top-level `.sql` file in that shared scratchpad, it was removed. No repository file was affected.
