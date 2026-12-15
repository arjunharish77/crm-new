#!/bin/bash
# Step 1b: the DLQ for SNS deliveries that fail (unnatify-prod-ses-sns-dlq): 14 days, SSE-SQS,
# only the event topic may send to it.
# RETIRED 2026-12-13 (owner decision 3): the administrator built and verified this resource by hand;
# running this would overwrite verified production configuration. Kept only as a historical
# reference for disaster recovery and future infrastructure-as-code. See ../README.md.
if [ "${UNNATIFY_RUN_RETIRED_AWS_SCRIPT:-}" != "yes-overwrite-verified-production" ]; then
  echo "STOP: retired script; it would overwrite the verified production AWS configuration. Use ../verify-event-pipeline.sh (read-only) instead." >&2
  exit 1
fi
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
require_account
make_json sns-dlq-attrs > "$WORK/attrs.json"
if url="$(queue_url "$SNS_DLQ")"; then
  aws sqs set-queue-attributes --queue-url "$url" --attributes "file://$WORK/attrs.json"
  ok "$SNS_DLQ existed; attributes updated"
else
  aws sqs create-queue --queue-name "$SNS_DLQ" --attributes "file://$WORK/attrs.json" --query QueueUrl --output text
  ok "$SNS_DLQ created"
fi
verify_queue "$SNS_DLQ" sns-dlq
