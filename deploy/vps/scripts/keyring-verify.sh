#!/usr/bin/env bash
# Communications P0 group 5 (G5_CREDENTIAL_CONTRACT.md §3.3): check the secret files exactly as web
# and worker see them, before and after switching them on.
#
#   sudo deploy/vps/scripts/keyring-verify.sh
#
# Runs ONE throwaway `web` container (the deployed image, `run --rm --no-deps`, as the image's own
# nextjs user) with the same secrets and environment as web and worker, and prints one JSON line with
# names, ids, owners and modes only. Never a key, a password or an AWS key id:
#   keyring: uid/mode of /run/secrets/crm_secret_keyring (expect 1001 / 400), current id, key ids,
#            and whether legacyV1 equals the MARKETPLACE_SECRET_ENCRYPTION_KEY the app has
#            ("matches-env" before G5 step 4; "env-unset" after it);
#   aws:     uid/mode of /run/secrets/crm_aws_app_files, whether profile [crm-files] has both keys,
#            and whether AWS_ACCESS_KEY_ID is still set in .env as well (remove it once s3 is "ok");
#   s3:      a HeadBucket on FILE_STORAGE_S3_BUCKET with the configured credentials (s3 driver only).
# Works with the image deployed BEFORE G5 too (it only needs node and the AWS SDK), so it can run
# before the readers release. Exit 0 when nothing is wrong, 1 when a check failed, 2 usage/config.
# Must run on bash 3.2 (the tests use macOS's /bin/bash).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VPS_DIR="$(dirname "$SCRIPT_DIR")"
ENV_FILE="$VPS_DIR/.env"

[ "$#" = 0 ] || { echo "Usage: $0" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "keyring-verify: missing $ENV_FILE" >&2; exit 2; }

# Inside the container: reads files and env, prints names/ids/modes, never values.
read -r -d '' JS <<'NODE' || true
const fs = require("fs");
const out = { keyring: "not-configured", aws: "not-configured", s3: "skipped" };
const bad = [];
const meta = (file) => { const s = fs.statSync(file); return { uid: s.uid, mode: (s.mode & 0o777).toString(8) }; };
const kf = process.env.SECRET_KEYRING_FILE || "";
if (kf) {
  try {
    const m = meta(kf);
    const ring = JSON.parse(fs.readFileSync(kf, "utf8"));
    const ids = Object.keys(ring.keys || {}).sort();
    const sizes = ids.map((id) => Buffer.from(String((ring.keys[id] || {}).key || ""), "base64").length);
    const env = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY || "";
    const legacy = ring.legacyV1 === undefined ? "absent" : !env ? "env-unset" : ring.legacyV1 === env ? "matches-env" : "DIFFERS-FROM-ENV";
    out.keyring = { file: kf, uid: m.uid, mode: m.mode, current: ring.current, keys: ids, legacyV1: legacy };
    if (m.uid !== 1001 || m.mode !== "400") bad.push("keyring owner/mode");
    if (!ids.includes(ring.current)) bad.push("keyring current");
    if (sizes.some((n) => n !== 32)) bad.push("keyring key length");
    if (legacy === "DIFFERS-FROM-ENV") bad.push("keyring legacyV1");
  } catch (e) { out.keyring = { file: kf, error: e.code || e.name }; bad.push("keyring unreadable"); }
}
const af = process.env.AWS_SHARED_CREDENTIALS_FILE || "";
if (af) {
  try {
    const m = meta(af);
    const profile = process.env.AWS_PROFILE || "default";
    let section = "", hasId = false, hasSecret = false, found = false;
    for (const raw of fs.readFileSync(af, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      const head = line.match(/^\[(.+)\]$/);
      if (head) { section = head[1].trim(); if (section === profile) found = true; continue; }
      if (section !== profile) continue;
      if (/^aws_access_key_id\s*=\s*\S/.test(line)) hasId = true;
      if (/^aws_secret_access_key\s*=\s*\S/.test(line)) hasSecret = true;
    }
    out.aws = { file: af, uid: m.uid, mode: m.mode, profile, profileFound: found, hasKeyId: hasId, hasSecret, envKeysAlsoSet: Boolean(process.env.AWS_ACCESS_KEY_ID) };
    if (m.uid !== 1001 || m.mode !== "400") bad.push("aws owner/mode");
    if (!found || !hasId || !hasSecret) bad.push("aws profile");
  } catch (e) { out.aws = { file: af, error: e.code || e.name }; bad.push("aws unreadable"); }
}
const finish = () => { out.ok = bad.length === 0; if (bad.length) out.failed = bad; console.log(JSON.stringify(out)); process.exit(bad.length ? 1 : 0); };
if (process.env.FILE_STORAGE_DRIVER === "s3" && process.env.FILE_STORAGE_S3_BUCKET) {
  const { S3Client, HeadBucketCommand } = require("@aws-sdk/client-s3");
  const client = new S3Client({ region: process.env.FILE_STORAGE_S3_REGION || "ap-south-1" });
  client.send(new HeadBucketCommand({ Bucket: process.env.FILE_STORAGE_S3_BUCKET }), { abortSignal: AbortSignal.timeout(10000) })
    .then(() => { out.s3 = "ok"; }, (e) => { out.s3 = "FAILED:" + (e.name || "Error"); bad.push("s3"); })
    .then(finish);
} else finish();
NODE

exec docker compose -f "$VPS_DIR/docker-compose.yml" --env-file "$ENV_FILE" run --rm --no-deps -T web node -e "$JS"
