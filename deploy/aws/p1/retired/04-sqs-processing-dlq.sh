#!/bin/bash
# Step 1d: the existing processing DLQ (unnatify-ses-events-dlq): 14 days, SSE-SQS, account-IAM
# policy, and only the main queue may redrive failed messages into it.
# RETIRED 2026-12-13 (owner decision 3): the administrator built and verified this resource by hand;
# running this would overwrite verified production configuration. Kept only as a historical
# reference for disaster recovery and future infrastructure-as-code. See ../README.md.
if [ "${UNNATIFY_RUN_RETIRED_AWS_SCRIPT:-}" != "yes-overwrite-verified-production" ]; then
  echo "STOP: retired script; it would overwrite the verified production AWS configuration. Use ../verify-event-pipeline.sh (read-only) instead." >&2
  exit 1
fi
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
require_account
url="$(queue_url "$PROC_DLQ")" || die "the processing DLQ $PROC_DLQ does not exist"
queue_url "$MAIN_QUEUE" >/dev/null || die "the main queue $MAIN_QUEUE must exist first (run 03)"
make_json proc-dlq-attrs > "$WORK/attrs.json"
aws sqs set-queue-attributes --queue-url "$url" --attributes "file://$WORK/attrs.json"
ok "$PROC_DLQ updated"
verify_queue "$PROC_DLQ" proc-dlq
