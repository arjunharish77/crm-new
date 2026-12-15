#!/usr/bin/env bash
# Communications P0 group 5 (G5_CREDENTIAL_CONTRACT.md §3.4): change the CRM keyring for a rotation.
#
#   sudo deploy/vps/scripts/keyring-add-key.sh                         # rotation step 1: add k<yyyymm>, NOT current
#   sudo deploy/vps/scripts/keyring-add-key.sh --key-id k202703b       #   ... with an explicit id
#   sudo deploy/vps/scripts/keyring-add-key.sh --make-current k202703  # rotation step 2 (rollback: the old id)
#   sudo deploy/vps/scripts/keyring-add-key.sh --remove-key k202612 --yes   # step 5, 31 days after the rewrap
#   sudo deploy/vps/scripts/keyring-add-key.sh --remove-legacy --yes        # G5 step 6
#   sudo deploy/vps/scripts/keyring-add-key.sh --status                # ids, dates, owner and mode only
#
# Every change validates the file, writes a new one (owner uid 1001, mode 0400) and renames it into
# place, so a failed run leaves the old file untouched. It refuses to remove the current key. Key
# material is generated inside keyring_tool.py and is never printed. After each change web and worker
# must be recreated (they keep the old file until then) and the offline copies updated:
# docs/runbooks/SECRET_KEYS.md.
#
# Exit codes: 0 ok, 2 usage/config, 3 refused or invalid, 4 write failed.
# Must run on bash 3.2 (the tests use macOS's /bin/bash).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

usage() {
  echo "Usage: $0 [--key-id ID] | --make-current ID | --remove-key ID --yes | --remove-legacy --yes | --status" >&2
  exit 2
}

if [ "$(id -u)" != 0 ] && [ "${KEYRING_ALLOW_NON_ROOT:-0}" != 1 ]; then
  echo "keyring-add-key: run as root (sudo); the keyring folder is root-only" >&2
  exit 2
fi
command -v python3 > /dev/null 2>&1 || { echo "keyring-add-key: python3 is required" >&2; exit 2; }

ACTION=add
KEY_ID=""
YES=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --key-id) [ "$#" -ge 2 ] && [ "$ACTION" = add ] || usage; KEY_ID="$2"; shift 2 ;;
    --make-current) [ "$#" -ge 2 ] && [ "$ACTION" = add ] && [ -z "$KEY_ID" ] || usage; ACTION=make-current; KEY_ID="$2"; shift 2 ;;
    --remove-key) [ "$#" -ge 2 ] && [ "$ACTION" = add ] && [ -z "$KEY_ID" ] || usage; ACTION=remove-key; KEY_ID="$2"; shift 2 ;;
    --remove-legacy) [ "$ACTION" = add ] && [ -z "$KEY_ID" ] || usage; ACTION=remove-legacy; shift ;;
    --status) [ "$ACTION" = add ] && [ -z "$KEY_ID" ] || usage; ACTION=status; shift ;;
    --yes) YES=--yes; shift ;;
    *) usage ;;
  esac
done
if [ -n "$KEY_ID" ]; then
  printf '%s' "$KEY_ID" | grep -Eq '^[a-z0-9]{2,16}$' || { echo "keyring-add-key: a key id must match ^[a-z0-9]{2,16}\$" >&2; exit 2; }
  [ "$KEY_ID" != legacyv1 ] || { echo "keyring-add-key: legacyv1 is a reserved key id" >&2; exit 2; }
fi
if [ -n "$YES" ] && [ "$ACTION" != remove-key ] && [ "$ACTION" != remove-legacy ]; then usage; fi

umask 077
TOOL=(python3 -I "$SCRIPT_DIR/keyring_tool.py")
case "$ACTION" in
  add)
    if [ -n "$KEY_ID" ]; then exec "${TOOL[@]}" add --key-id "$KEY_ID"; fi
    exec "${TOOL[@]}" add ;;
  make-current) exec "${TOOL[@]}" make-current "$KEY_ID" ;;
  remove-key)
    if [ -n "$YES" ]; then exec "${TOOL[@]}" remove-key "$KEY_ID" --yes; fi
    exec "${TOOL[@]}" remove-key "$KEY_ID" ;;
  remove-legacy)
    if [ -n "$YES" ]; then exec "${TOOL[@]}" remove-legacy --yes; fi
    exec "${TOOL[@]}" remove-legacy ;;
  status) exec "${TOOL[@]}" status ;;
esac
