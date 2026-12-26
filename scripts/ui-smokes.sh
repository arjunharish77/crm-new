#!/bin/bash
# Browser checks before a release: runs every scripts/ui-*.cjs in turn against a LOCAL copy of the
# CRM, each with a time limit, and prints a pass/fail list and a total.
#
#   CRM_UI_BASE_URL=http://localhost:3000 CRM_UI_EMAIL=<workspace admin> CRM_UI_PASSWORD=<password> \
#     bash scripts/ui-smokes.sh            # every check
#   bash scripts/ui-smokes.sh settings-smoke detail-tabs-smoke   # only these
#   bash scripts/ui-smokes.sh --list       # the names
#
# Settings (environment):
#   CRM_UI_BASE_URL         the copy to check; only localhost or 127.0.0.1 is accepted (default http://localhost:3000)
#   CRM_UI_EMAIL, CRM_UI_PASSWORD   a workspace admin of that copy (the demo workspace's admin). Not needed
#                           when CRM_AUDIT_AUTH_STATE already names a saved sign-in.
#   CRM_PLAYWRIGHT_MODULE   the Playwright folder, when Playwright is not installed in this project
#   CRM_CHROMIUM_PATH       the headless browser (Playwright's own when left out)
#   CRM_UI_OUT              where logs, the saved sign-in and last-page pictures go (default: a folder under $TMPDIR)
#   CRM_UI_LIMIT            seconds allowed per check (default 180)
# Checks that need more are skipped, and listed as skipped, unless their setting is given:
#   CRM_UI_AI=1             the workspace has a working AI provider (four checks ask it real questions)
#   CRM_FULL_CHROMIUM_PATH  a full Chrome, for the browser-zoom check
#
# Most checks only replace the API's answers inside the browser. A few write to that copy: a note that
# is deleted again, two teams with their leads and opportunities that are removed again, and five
# test users a run (they cannot be deleted, so they are switched off). Never point this at a shared copy.
set -u
cd "$(dirname "$0")/.." || exit 1

BASE="${CRM_UI_BASE_URL:-${CRM_BASE_URL:-http://localhost:3000}}"
BASE="${BASE%/}"
case "$BASE" in
  http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*) ;;
  *) echo "Refused: browser checks only run against localhost or 127.0.0.1, not \"$BASE\"."; exit 1 ;;
esac
case "${BASE#http://}" in */*|*@*) echo "Refused: give the address without a path, for example http://localhost:3000."; exit 1 ;; esac
export CRM_UI_BASE_URL="$BASE" CRM_BASE_URL="$BASE"

names=()
for file in scripts/ui-*.cjs; do
  name="$(basename "$file" .cjs)"; name="${name#ui-}"
  case "$name" in lib|overflow) continue ;; esac   # shared helpers, not checks
  names+=("$name")
done
if [ "${1:-}" = "--list" ]; then printf '%s\n' "${names[@]}"; exit 0; fi
if [ "$#" -gt 0 ]; then
  for name in "$@"; do [ -f "scripts/ui-$name.cjs" ] || { echo "No such check: $name (see --list)"; exit 1; }; done
  names=("$@")
fi

OUT="${CRM_UI_OUT:-${TMPDIR:-/tmp}/crm-ui-smokes}"
LIMIT="${CRM_UI_LIMIT:-180}"
mkdir -p "$OUT/logs" "$OUT/last" || exit 1
export CRM_UI_EVIDENCE_DIR="$OUT/last" CRM_UI_TIMEOUT_MS="$(( (LIMIT - 5) * 1000 ))"

if ! curl -fsS -m 10 -o /dev/null "$BASE/login"; then echo "The CRM at $BASE does not answer. Start it first."; exit 1; fi

if [ -z "${CRM_AUDIT_AUTH_STATE:-}" ]; then
  state="$(node scripts/ui-lib.cjs sign-in admin "$OUT/state")" || { echo "Could not sign in: $state"; exit 1; }
  export CRM_AUDIT_AUTH_STATE="$state"
fi

# Why a check is skipped here; empty when it can run.
skip_reason() {
  case "$1" in
    ai-report-smoke|ai-workflows-smoke)
      [ "${CRM_UI_AI:-}" = "1" ] || echo "needs a working AI provider (CRM_UI_AI=1)" ;;
    native-zoom-a11y-smoke)
      [ -n "${CRM_FULL_CHROMIUM_PATH:-}" ] || echo "needs a full Chrome (CRM_FULL_CHROMIUM_PATH)" ;;
  esac
}

passed=0; failed=0; skipped=0; failures=(); started=$(date +%s)
printf '%-40s %-6s %s\n' "check" "result" "seconds"
for name in "${names[@]}"; do
  reason="$(skip_reason "$name")"
  if [ -n "$reason" ]; then printf '%-40s %-6s %s\n' "$name" "skip" "$reason"; skipped=$((skipped + 1)); continue; fi
  began=$(date +%s)
  limit="$LIMIT"
  if [ "$name" = "live-acceptance" ]; then
    # Without a working AI provider it stops after its notes part; with one it asks twenty questions
    # ten seconds apart, so it gets more time.
    if [ "${CRM_UI_AI:-}" = "1" ]; then limit=600; else export CRM_NOTES_ONLY=1; fi
  fi
  CRM_UI_TIMEOUT_MS="$(( (limit - 5) * 1000 ))" perl -e 'alarm shift; exec @ARGV' "$limit" node "scripts/ui-$name.cjs" > "$OUT/logs/$name.log" 2>&1
  code=$?
  took=$(( $(date +%s) - began ))
  if [ "$code" -eq 0 ]; then
    printf '%-40s %-6s %s\n' "$name" "pass" "$took"; passed=$((passed + 1))
  else
    [ "$code" -eq 142 ] && echo "Stopped after $limit seconds." >> "$OUT/logs/$name.log"
    printf '%-40s %-6s %s\n' "$name" "FAIL" "$took"; failed=$((failed + 1)); failures+=("$name")
  fi
done

echo
echo "Passed $passed, failed $failed, skipped $skipped, in $(( $(date +%s) - started )) seconds, against $BASE."
if [ "$failed" -gt 0 ]; then
  echo "Failed:"
  for name in "${failures[@]}"; do
    echo "  $name   log: $OUT/logs/$name.log   last page: $OUT/last/ui-$name.png"
    grep -vE '^[[:space:]]+at |^[[:space:]]*$' "$OUT/logs/$name.log" | head -3 | cut -c1-300 | sed 's/^/      /'
  done
  exit 1
fi
exit 0
