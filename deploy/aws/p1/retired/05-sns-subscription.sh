#!/bin/bash
# Step 1e: subscribe the main queue to the topic: raw message delivery off (the service needs the
# SNS envelope), failed deliveries to the SNS DLQ.
# RETIRED 2026-12-13 (owner decision 3): the administrator built and verified this resource by hand;
# running this would overwrite verified production configuration. Kept only as a historical
# reference for disaster recovery and future infrastructure-as-code. See ../README.md.
if [ "${UNNATIFY_RUN_RETIRED_AWS_SCRIPT:-}" != "yes-overwrite-verified-production" ]; then
  echo "STOP: retired script; it would overwrite the verified production AWS configuration. Use ../verify-event-pipeline.sh (read-only) instead." >&2
  exit 1
fi
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
require_account
queue_url "$MAIN_QUEUE" >/dev/null || die "the main queue $MAIN_QUEUE must exist first (run 03)"
queue_url "$SNS_DLQ" >/dev/null || die "the SNS DLQ $SNS_DLQ must exist first (run 02)"
make_json subscription-attrs > "$WORK/sub.json"
arn="$(subscription_arn)"
if [ -n "$arn" ]; then
  python3 - "$WORK/sub.json" <<'PY' > "$WORK/pairs"
import json, sys
for k, v in json.load(open(sys.argv[1])).items(): print(k + "\t" + v)
PY
  while IFS="$(printf '\t')" read -r name value; do
    aws sns set-subscription-attributes --subscription-arn "$arn" --attribute-name "$name" --attribute-value "$value"
  done < "$WORK/pairs"
  ok "subscription existed; attributes updated"
else
  aws sns subscribe --topic-arn "$TOPIC_ARN" --protocol sqs --notification-endpoint "$MAIN_QUEUE_ARN" \
    --attributes "file://$WORK/sub.json" --return-subscription-arn --query SubscriptionArn --output text
  ok "subscription created"
fi
verify_subscription
