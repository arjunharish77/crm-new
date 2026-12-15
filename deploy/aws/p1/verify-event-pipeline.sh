#!/bin/bash
# Read-only: checks all five event-pipeline pieces. Changes nothing.
source "$(cd "$(dirname "$0")" && pwd)/lib.sh"
require_account
verify_topic_policy
verify_queue "$SNS_DLQ" sns-dlq
verify_queue "$MAIN_QUEUE" main-queue
verify_queue "$PROC_DLQ" proc-dlq
verify_subscription
ok "event pipeline verified"
