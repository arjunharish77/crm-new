#!/usr/bin/env bash
# Communications P0 group 5 (G5_CREDENTIAL_CONTRACT.md §3.3, §4.1 step 1): create the CRM keyring file.
#
#   sudo deploy/vps/scripts/keyring-init.sh                       # legacyV1 from deploy/vps/.env
#   sudo deploy/vps/scripts/keyring-init.sh --key-id k202612b     # another id for the new key
#   sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T web \
#     printenv MARKETPLACE_SECRET_ENCRYPTION_KEY | sudo deploy/vps/scripts/keyring-init.sh --legacy-from-stdin
#   sudo deploy/vps/scripts/keyring-init.sh --no-legacy           # ONLY a new install with no stored secrets
#
# Creates /opt/unnatify-secrets/crm (root:root 0700) and in it `secret_keyring` (owner uid 1001, the
# image's nextjs user; mode 0400) holding:
#   legacyV1 = the CURRENT MARKETPLACE_SECRET_ENCRYPTION_KEY, so every existing v1 secret stays readable;
#   k<yyyymm> = a new random 32-byte key, marked current.
# It refuses to overwrite an existing keyring, prints key ids only and never echoes key material
# (keys are generated inside keyring_tool.py; the legacy value is read from the file or stdin).
# Nothing is switched on: the operator then makes the offline copies and sets
# CRM_SECRET_KEYRING_HOST_FILE in deploy/vps/.env (docs/runbooks/SECRET_KEYS.md).
#
# Exit codes: 0 created, 2 usage/config, 3 refused (exists, placeholder, ambiguous value), 4 write failed.
# Must run on bash 3.2 (the tests use macOS's /bin/bash).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VPS_DIR="$(dirname "$SCRIPT_DIR")"

if [ "$(id -u)" != 0 ] && [ "${KEYRING_ALLOW_NON_ROOT:-0}" != 1 ]; then
  echo "keyring-init: run as root (sudo); the keyring folder is root-only" >&2
  exit 2
fi
command -v python3 > /dev/null 2>&1 || { echo "keyring-init: python3 is required" >&2; exit 2; }

umask 077
exec python3 -I "$SCRIPT_DIR/keyring_tool.py" init --env-file "$VPS_DIR/.env" "$@"
