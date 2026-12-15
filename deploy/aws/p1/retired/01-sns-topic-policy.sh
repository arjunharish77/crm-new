#!/bin/bash
# Step 1a: tighten the existing SNS topic's policy (account IAM manages it; SES may publish only from
# unnatify-prod-platform-* and, later, unnatify-prod-tenant-* configuration sets of this account).
# RETIRED 2026-12-13 (owner decision 3): the administrator built and verified this resource by hand;
# running this would overwrite verified production configuration. Kept only as a historical
# reference for disaster recovery and future infrastructure-as-code. See ../README.md.
if [ "${UNNATIFY_RUN_RETIRED_AWS_SCRIPT:-}" != "yes-overwrite-verified-production" ]; then
  echo "STOP: retired script; it would overwrite the verified production AWS configuration. Use ../verify-event-pipeline.sh (read-only) instead." >&2
  exit 1
fi
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
require_account
aws sns get-topic-attributes --topic-arn "$TOPIC_ARN" --query 'Attributes.TopicArn' --output text >/dev/null || die "topic $TOPIC_ARN not found"
make_json topic-policy > "$WORK/topic-policy.json"
aws sns set-topic-attributes --topic-arn "$TOPIC_ARN" --attribute-name Policy --attribute-value "file://$WORK/topic-policy.json"
ok "topic policy set"
verify_topic_policy
