# G5 operations report: Compose secrets, keyring helpers, runbooks

**Date:** 13 December 2026.

**Scope:** Communications P0 group 5, the deployment and operations part ([G5_CREDENTIAL_CONTRACT.md](../G5_CREDENTIAL_CONTRACT.md)):
- §3.3: where the master key lives, the keyring file, and other platform keys moved into secret files;
- §3.4: rotation runbooks;
- §4.1 steps 1–6: the operator release order;
- §6, the row "Compose secrets: wiring … runbooks".

**Owner decisions applied:** Q1 = A, Q2 = C, Q3 = A.

**State: implemented and tested in the repository only.** Nothing was run on the VPS or in production. `docker compose config` was **not** run, because Docker is not installed on this machine. The compose file was checked only as parsed YAML (the secrets are declared and attached to web and worker only), and the Compose behaviour it relies on was checked against the Compose source (below).

## Files

**New:**
- `deploy/vps/scripts/keyring_tool.py`: does the keyring work (init, add, make-current, remove-key, remove-legacy, status). Key material comes from Python's `secrets`; each change is an atomic rename of a 0400 file; it prints key ids only.
- `deploy/vps/scripts/keyring-init.sh` (root): creates `/opt/unnatify-secrets/crm` (root:root 0700) and `secret_keyring` (uid 1001, 0400).
  - `legacyV1` = the current `MARKETPLACE_SECRET_ENCRYPTION_KEY`, taken from `.env`, or with `--legacy-from-stdin` piped from the running container. It refuses values Compose could rewrite.
  - A new random 32-byte key `k<yyyymm>` is made current. `--no-legacy` is only for a brand-new install.
  - It refuses to overwrite an existing keyring. The JSON is exactly the contract's §3.3 shape, on one compact line.
- `deploy/vps/scripts/keyring-add-key.sh` (root):
  - rotation step 1, adding a key that is not current (`--key-id`);
  - `--make-current ID` (also its rollback);
  - `--remove-key ID --yes` (refuses the current key);
  - `--remove-legacy --yes` (G5 step 6);
  - `--status`.
- `deploy/vps/scripts/keyring-verify.sh`: one throwaway web container (`run --rm --no-deps`, as the image user). It reports:
  - keyring uid and mode, current id, key ids;
  - `legacyV1` as `matches-env`, `env-unset` or `DIFFERS-FROM-ENV`;
  - the AWS profile check;
  - an S3 HeadBucket.

  It prints no values, and it works with the image deployed before G5.
- `docs/runbooks/SECRET_KEYS.md`:
  - where each key lives;
  - Q3 custody and offline copies;
  - G5 release steps 1–6, with checks and rollbacks;
  - master-key rotation (Q2 = C triggers);
  - the app-files AWS key: the one-time move from `.env` and the 90-day rotation;
  - reissuing a shared `.env` secret without showing it (`ML_SERVICE_SECRET`, `JWT_SECRET`, …);
  - the compromise procedure;
  - a script reference.
- `tests/keyring-scripts.test.ts` (20 tests) and `tests/check-upgrade-env-script.test.ts` (8 tests).
- This report.

**Changed:**
- `deploy/vps/docker-compose.yml`:
  - top-level `secrets:` `crm_secret_keyring` and `crm_aws_app_files`, attached to **web and worker only**;
  - for both services, env `SECRET_KEYRING_FILE`, `AWS_SHARED_CREDENTIALS_FILE` and `AWS_PROFILE=crm-files` (opt-in, below);
  - the P1 placeholder `crm_comm_signing_keys`, commented out and not mounted.
- `deploy/vps/scripts/check-upgrade-env.py`: new warnings (never failures, never values):
  - `ML_SERVICE_SECRET` equal to `JWT_SECRET` or to the master key;
  - any other key sharing the master key's value;
  - a configured secret file that is missing, has a mode other than 0400, an owner other than 1001, a folder that is not 0700 or not root-owned, sits inside the repo, or uses a relative path;
  - cannot inspect (run with sudo);
  - `SECRET_KEYRING_FILE`, `AWS_SHARED_CREDENTIALS_FILE` or `AWS_PROFILE` set directly in `.env`;
  - AWS keys still in `.env` next to the file;
  - `aws_app_files.created` 80 or more days old;
  - a bad `SECRET_WRITE_FORMAT`, or `v2` without a keyring;
  - the master key missing with no keyring;
  - `.env` lines holding keyring key material (root only; compared in memory).
- `deploy/vps/.env.example`:
  - `CRM_SECRET_KEYRING_HOST_FILE` and `SECRET_WRITE_FORMAT` (v1 default, v2), with the warning that v2 can't be read by images from before step 1;
  - `SECRET_KEYRING_FILE` listed as set by Compose;
  - the master-key line documented as removed at G5 step 4 (still present, since it is required today);
  - the AWS shared-credentials option (`CRM_AWS_APP_FILES_HOST_FILE`, profile `crm-files`, the SDK ignoring env keys while `AWS_PROFILE` is set);
  - an "own random value" note for `ML_SERVICE_SECRET`.
- `.env.example` (repo): `SECRET_KEYRING_FILE`, `SECRET_WRITE_FORMAT`, and the AWS shared-credentials option.
- `docs/runbooks/REBUILD_ON_NEW_HOST.md`:
  - "you need" now includes the keyring offline copy;
  - §3 step 4 is amended for after G5 step 4;
  - new §3 step 6: **restore the keyring from its offline copy before web starts**;
  - a `keyring-verify.sh` check in §7;
  - the compromise step points to SECRET_KEYS §7.
- `docs/runbooks/BACKUP_AND_RESTORE.md`:
  - §1.7: the keyring password-manager entry, kept apart from the `age` key;
  - §6: custody table rows for the keyring and the app-files key, the master-key row updated, and the rotation pointer;
  - §7: the keyring and G5 secret files are never in backups.
- `deploy/vps/README.md` and `docs/VPS_DEPLOYMENT.md`: one pointer each to SECRET_KEYS.md.

## The opt-in mechanism, and why

The switch is **one variable per file in `deploy/vps/.env`**, interpolated in the base compose file:

```yaml
secrets:
  crm_secret_keyring: { file: ${CRM_SECRET_KEYRING_HOST_FILE:-/dev/null} }
  crm_aws_app_files:  { file: ${CRM_AWS_APP_FILES_HOST_FILE:-/dev/null} }
# web and worker:
SECRET_KEYRING_FILE: ${CRM_SECRET_KEYRING_HOST_FILE:+/run/secrets/crm_secret_keyring}
AWS_SHARED_CREDENTIALS_FILE: ${CRM_AWS_APP_FILES_HOST_FILE:+/run/secrets/crm_aws_app_files}
AWS_PROFILE: ${CRM_AWS_APP_FILES_HOST_FILE:+crm-files}
```

**Why not an override file:** `deploy.sh`, `rollback.sh`, `migrate-postgres.sh` and the backup scripts all run `docker compose -f docker-compose.yml` explicitly. That flag also overrides any `COMPOSE_FILE`, so a `docker-compose.secrets.yml` added by hand would be **silently dropped by the next deploy**. After G5 step 4 that would stop the CRM. Those scripts were off-limits for this task. The interpolated switch works with every existing script unchanged.

**Compose facts checked** (docker/compose `main` = v5 module and compose-go, read from source, not run):
- A `file:` secret is **bind-mounted read-only** at `/run/secrets/<name>`, so the container sees the host file's own uid and mode. Long-syntax `uid`/`gid`/`mode` are ignored outside Swarm, with a warning, so they are not used.
- A missing `file:` gives only a Compose warning. The engine then fails to create the bind mount, so a configured but missing file stops web and worker from starting (fail closed).
- `/dev/null` passes the existence check and mounts as an empty file.
- Compose has no `required: false` for secrets; it exists only for `env_file`.
- `${VAR:+replacement}` is supported by compose-go interpolation.

**Unset (today's install):** the secrets are `/dev/null`, and the three variables are **empty strings** in web and worker.
- AWS SDK v3.972 (checked in `node_modules`) treats an empty `AWS_PROFILE` and `AWS_SHARED_CREDENTIALS_FILE` as unset.
- With `AWS_PROFILE` set, it **skips** the env keys and uses the profile.

**Requirement on the G5 core code (other agent):** the keyring loader must treat an **empty** `SECRET_KEYRING_FILE` exactly like an unset one.

## Operator steps in order (full detail in SECRET_KEYS.md)

1. **Before step 1:**
   - the G5 core release is published;
   - a recent backup exists;
   - `sudo python3 deploy/vps/scripts/check-upgrade-env.py` runs. The shared-value warnings are expected at this point.
2. **Step 1 (readers):**
   1. `sudo deploy/vps/scripts/keyring-init.sh`.
   2. Make the offline copies (Q3).
   3. Add `CRM_SECRET_KEYRING_HOST_FILE=…` and `SECRET_WRITE_FORMAT=v1` to `.env`.
   4. Run `sudo deploy/vps/scripts/keyring-verify.sh`. Expect uid 1001, mode 400, `matches-env`.
   5. `deploy.sh <G5 version>`.
   6. Checks: health, logs, integrations, and the `SecretKeyCheck` row.
3. **Step 2:** `SECRET_WRITE_FORMAT=v2`, then force-recreate web and worker. From here, never roll back to an image from before step 1.
4. **Step 3:** rewrap: dry-run, real run, dry-run showing 0. Note the date.
5. **Step 4:** preconditions first:
   - the step-5 restore-test change is deployed;
   - `JWT_SECRET`, `ML_SERVICE_SECRET` and any other line sharing the master value have been reissued.

   Then delete the master-key line, force-recreate, and check for `env-unset` and no key-material warning.
6. **Step 5:** run the restore test by hand: exit 0, canary checked.
7. **Step 6:** 31 days after step 3, run `keyring-add-key.sh --remove-legacy --yes`, recreate, and update the offline copies.

**Separately, at any time:**
- move the app-files key into `aws_app_files` (SECRET_KEYS §5.1);
- reissue `ML_SERVICE_SECRET` (§6), which the coordinator gives the owner separately.

## Findings that need other owners

1. **Step 4 versus the restore test (blocking order).** Today `backup-restore-test.sh` reads `MARKETPLACE_SECRET_ENCRYPTION_KEY` from `.env` (lines 128–131) and exits 2 without it. The step-5 change must be on the server **before** step 4. The runbook says so.
2. **`backup-offsite.sh` strips env lines by the master key's value** (lines 224–252). After step 4 there is no value to strip by, so `JWT_SECRET`, which today equals the master key and therefore `legacyV1`, would go into `env.age`. Together with an older set's `v1` rows, that reopens G-4. The runbook therefore makes "reissue every line sharing the master value" a step-4 precondition. The checker warns, and when run as root it also flags `.env` lines that equal keyring material. A defence-in-depth option for the backup-script owner: also strip any line equal to the keyring's `legacyV1`, read as root.
3. **`ML_SERVICE_SECRET`** equals `JWT_SECRET` and the master key in production. It is therefore also stripped from `env.age` today, which matters for a rebuild. The checker warns, and the runbook covers both the reissue and the rebuild.
4. **`scripts/check-env-documented.js`** (CI `env:check`) will need `SECRET_KEYRING_FILE` and `SECRET_WRITE_FORMAT` listed once the core code reads them. Both are now in `deploy/vps/.env.example` as commented `NAME=` lines, and the check passes today (56 settings).

## The pending restore-test change (not made; for after the G5 core code exists)

`deploy/vps/scripts/backup-restore-test.sh` should change in four places:

1. **Configuration (lines 128–131).** Stop reading `LIVE_KEY` from `.env`. Use the keyring host file instead:
   - path: `CRM_SECRET_KEYRING_HOST_FILE` from `.env`, defaulting to `/opt/unnatify-secrets/crm/secret_keyring`;
   - `[ -r ]` as root, otherwise exit 2 with "keyring missing";
   - keep a fallback to `MARKETPLACE_SECRET_ENCRYPTION_KEY` only while no keyring is configured (before step 1).
2. **§3 env-copy check (lines 174–179).** Keep the `MARKETPLACE_SECRET_ENCRYPTION_KEY=` line check. Replace the `grep -F "$LIVE_KEY"` value check with a check that no line of the decrypted `env` equals the keyring's `legacyV1` or any `keys.*.key`. Do this inside the no-network CRM container with the keyring mounted, or in host `python3`, reading values only in memory and printing names.
3. **§8 key check (lines 254–279).** Replace "pipe `LIVE_KEY` plus sampled `v1:` values into `scripts/ops/secret-key-check.ts`" with the canary:
   - select `"keyId", ciphertext` from `"SecretKeyCheck"` in the restored database and pipe them in;
   - run `docker run --rm -i --network none -v <keyring>:/run/secrets/crm_secret_keyring:ro -e SECRET_KEYRING_FILE=/run/secrets/crm_secret_keyring <CRM image> node_modules/.bin/tsx scripts/ops/secret-key-check.ts --canary`. The image user is uid 1001, so it can read the 0400 file.

   It must open the canary for every key id present in the keyring and fail when the keyring's `current` has no canary row. It should also keep opening a few sampled sealed values (`v2:<id>` through their key, `v1` through `legacyV1` while present). A sampled `v2` value whose key id is absent from the keyring (retired too early) fails the test.
4. **Output.** The JSON summary gains `canaryKeyIds` (ids only). BACKUP_AND_RESTORE §3 and the script header change to match.

Tests: update `tests/backup-restore-test-script.test.ts`. Its stdin fixture `keycheck.stdin` becomes the canary rows, and a keyring fixture file is added.

## Validation (exact results)

- `npx vitest run tests/keyring-scripts.test.ts tests/check-upgrade-env-script.test.ts tests/backup-offsite-script.test.ts tests/backup-restore-test-script.test.ts`: **4 files, 56 tests passed**. The new files have 20 and 8 tests. The existing backup tests are unaffected.
- `npx eslint tests/keyring-scripts.test.ts tests/check-upgrade-env-script.test.ts`: clean.
- `bash -n` on the three new shell scripts: ok. `python3 -m py_compile` on both Python files: ok. shellcheck is not installed, so it was not run.
- `node scripts/check-env-documented.js`: "All 56 settings the code reads are documented".
- `npx tsc --noEmit`: **185 errors, none in files touched here.** All are in the secret-encryption seal/open call sites and their tests (for example `tests/secret-at-rest-helpers.test.ts` 24, `tests/secret-encryption.test.ts` 17, `src/lib/server/secret-backfill.ts` 10). That is the G5 core API change in progress by another agent.
- Full `npx vitest run`: **28 files and 95 tests failed; 350 files and 4560 tests passed (4655 tests in total).** Every failing file is in that same area: secret-encryption, secret-at-rest, MFA, API keys, marketplace, webhooks, telephony secrets and `secret-key-check`. The stack frames point into `src/lib/server/secret-encryption.ts`. None of them is a file touched here, so they were not fixed.
- Compose: YAML parsed (js-yaml); secrets are on web and worker only. **`docker compose config` was not validated** (no Docker here). On the VPS, run `docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env config --quiet` before and after adding the `.env` lines.

## Not done

- **`backup-restore-test.sh`:** the canary change, by instruction (spec above).
- **Backup scripts and `deploy.sh`:** not edited (off-limits).
- **Shared records:** not updated, by instruction: the PROGRESS, AGENT_HANDOFF, TRACEABILITY and NEXT_AGENT_PROMPT files.
- **`comm_signing_keys`:** a placeholder only (P1).
- **The "daily ops check warns at 80 days" from the contract:** implemented only as a `check-upgrade-env.py` warning that reads `<file>.created`. There is no scheduled job.
- **Rehearsal:** the master-key rotation has not been rehearsed on a scratch server. The runbook asks for one rehearsal.
- **G5 core names:** the runbook's `scripts/secrets-rewrap.ts`, `SecretKeyCheck` column names and loader log lines follow the contract. Check them against the G5 core release notes.
