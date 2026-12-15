#!/bin/bash
# Step 1c: the main event queue (unnatify-ses-events-queue): 7 days, 20 s long polling, 120 s
# visibility, SSE-SQS, redrive to the processing DLQ after 5 receives, only the topic may send.
# RETIRED 2026-12-13 (owner decision 3): the administrator built and verified this resource by hand;
# running this would overwrite verified production configuration. Kept only as a historical
# reference for disaster recovery and future infrastructure-as-code. See ../README.md.
if [ "${UNNATIFY_RUN_RETIRED_AWS_SCRIPT:-}" != "yes-overwrite-verified-production" ]; then
  echo "STOP: retired script; it would overwrite the verified production AWS configuration. Use ../verify-event-pipeline.sh (read-only) instead." >&2
  exit 1
fi
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
require_account
queue_url "$PROC_DLQ" >/dev/null || die "the processing DLQ $PROC_DLQ must exist first"
make_json main-queue-attrs > "$WORK/attrs.json"
if url="$(queue_url "$MAIN_QUEUE")"; then
  aws sqs set-queue-attributes --queue-url "$url" --attributes "file://$WORK/attrs.json"
  ok "$MAIN_QUEUE existed; attributes updated"
else
  aws sqs create-queue --queue-name "$MAIN_QUEUE" --attributes "file://$WORK/attrs.json" --query QueueUrl --output text
  ok "$MAIN_QUEUE created"
fi
verify_queue "$MAIN_QUEUE" main-queue
