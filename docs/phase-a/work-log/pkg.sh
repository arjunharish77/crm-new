#!/bin/bash
# pkg.sh FROM_SNAPSHOT OUTNAME -> $WORK/packages/OUTNAME.diff : changed-file list + unified diff of crm/ vs the snapshot
WORK=${WORK:-/private/tmp/phase-a-work}
R=/Users/arjunh/Documents/crm/crm
S="$WORK/snapshots/$1"; mkdir -p "$WORK/packages"; OUT="$WORK/packages/$2.diff"
{
  echo "# Review package: changes since snapshot $1"; echo; echo "## Changed files"
  for d in src tests scripts migrations voice-bot/app ml-service/app deploy docs; do
    (cd "$R" && diff -ruN -x node_modules -x __pycache__ -x .venv "$S/$d" "$d" 2>/dev/null | /usr/bin/grep '^+++ ' | sed "s#^+++ #+++ #")
  done
  echo; echo "## Diff (unified)"
  for d in src tests scripts migrations voice-bot/app ml-service/app deploy docs; do
    (cd "$R" && diff -ruN -x node_modules -x __pycache__ -x .venv "$S/$d" "$d" 2>/dev/null)
  done
} > "$OUT"
echo "$OUT ($(wc -l < "$OUT") lines)"
