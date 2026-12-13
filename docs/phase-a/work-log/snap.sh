#!/bin/bash
# snap.sh NAME -> copies the code folders of crm/ into $WORK/snapshots/NAME (for per-task diffs; no git writes)
WORK=${WORK:-/private/tmp/phase-a-work}
R=/Users/arjunh/Documents/crm/crm
set -e
mkdir -p "$WORK/snapshots/$1"
for d in src tests scripts migrations voice-bot/app ml-service/app deploy docs; do mkdir -p "$WORK/snapshots/$1/$d"; rsync -a --delete --exclude node_modules --exclude __pycache__ --exclude .venv "$R/$d/" "$WORK/snapshots/$1/$d/"; done
for f in package.json package-lock.json next.config.ts eslint.config.mjs vitest.config.ts tsconfig.json Dockerfile .env.example; do cp "$R/$f" "$WORK/snapshots/$1/$f" 2>/dev/null || true; done
echo "snapshot $1 ok -> $WORK/snapshots/$1"
