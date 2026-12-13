#!/bin/bash
# brief.sh SECTIONFILE TASKID  (e.g. a3-automations.md A3-1) -> briefs/TASKID-brief.md
W=${WORK:-/private/tmp/phase-a-work}; mkdir -p "$W/briefs"
F=/Users/arjunh/Documents/crm/crm/docs/phase-a/$1
OUT="$W/briefs/$2-brief.md"
awk -v id="$2" '
  $0 ~ "^### Task " id ":" {on=1}
  on && /^### Task / && $0 !~ "^### Task " id ":" {exit}
  on && /^## / {exit}
  on {print}
' "$F" > "$OUT"
echo "$OUT ($(wc -l < "$OUT") lines)"
