#!/bin/bash
# Shared by deploy/aws/p1/verify-event-pipeline.sh (read-only) and the retired provisioning scripts in
# retired/ (P1 SES event pipeline). Run from the owner's laptop with the
# unnatify-production profile; never on the VPS. Every script: stops on the first failed command,
# refuses the wrong account/profile/region or ambient AWS keys, can be re-run safely, and ends by
# verifying what it changed. bash 3.2 compatible (macOS /bin/bash).
set -euo pipefail

EXPECTED_ACCOUNT="433464105528"
EXPECTED_PROFILE="unnatify-production"
export AWS_PROFILE="${AWS_PROFILE:-$EXPECTED_PROFILE}"
export AWS_REGION="${AWS_REGION:-ap-south-1}"
export AWS_PAGER=""

# Resource names (owner review 2026-12-13). Customer SES tenants later use configuration sets named
# unnatify-prod-tenant-*, already allowed to publish to the topic.
export EXPECTED_ACCOUNT
export TOPIC_ARN="arn:aws:sns:${AWS_REGION}:${EXPECTED_ACCOUNT}:unnatify-ses-events"
export MAIN_QUEUE="unnatify-ses-events-queue"
export PROC_DLQ="unnatify-ses-events-dlq"
export SNS_DLQ="unnatify-prod-ses-sns-dlq"
export MAIN_QUEUE_ARN="arn:aws:sqs:${AWS_REGION}:${EXPECTED_ACCOUNT}:${MAIN_QUEUE}"
export PROC_DLQ_ARN="arn:aws:sqs:${AWS_REGION}:${EXPECTED_ACCOUNT}:${PROC_DLQ}"
export SNS_DLQ_ARN="arn:aws:sqs:${AWS_REGION}:${EXPECTED_ACCOUNT}:${SNS_DLQ}"
export CONFIG_SET_PATTERNS="unnatify-prod-platform-* unnatify-prod-tenant-*"

die() { echo "STOP: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

require_account() {
  [ "$AWS_PROFILE" = "$EXPECTED_PROFILE" ] || die "AWS_PROFILE is '$AWS_PROFILE'; use $EXPECTED_PROFILE (the default profile is a different account)"
  [ "$AWS_REGION" = "ap-south-1" ] || die "AWS_REGION is '$AWS_REGION'; use ap-south-1"
  if [ -n "${AWS_ACCESS_KEY_ID:-}" ] || [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] || [ -n "${AWS_SESSION_TOKEN:-}" ]; then
    die "AWS key variables are set in this shell and would override the profile; run: unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN"
  fi
  command -v aws >/dev/null || die "the AWS CLI is not installed"
  command -v python3 >/dev/null || die "python3 is not installed"
  local account
  account="$(aws sts get-caller-identity --query Account --output text)" || die "could not read the AWS account; sign in to the $EXPECTED_PROFILE profile first"
  [ "$account" = "$EXPECTED_ACCOUNT" ] || die "wrong AWS account '$account'; expected $EXPECTED_ACCOUNT"
  ok "account $account, region $AWS_REGION, profile $AWS_PROFILE"
}

queue_url() { aws sqs get-queue-url --queue-name "$1" --query QueueUrl --output text 2>/dev/null; }

# make_json <kind> > file : the policy/attribute documents, built in Python so quoting can't break.
make_json() {
  python3 - "$1" <<'PY'
import json, os, sys
e = os.environ
acct, topic = e["EXPECTED_ACCOUNT"], e["TOPIC_ARN"]
root = {"AWS": f"arn:aws:iam::{acct}:root"}  # delegates to IAM in this account (not root-user only)
def queue_policy(arn, from_topic):
    st = [{"Sid": "AccountIam", "Effect": "Allow", "Principal": root, "Action": "SQS:*", "Resource": arn}]
    if from_topic:
        st.append({"Sid": "AllowEventTopic", "Effect": "Allow", "Principal": {"Service": "sns.amazonaws.com"},
                   "Action": "sqs:SendMessage", "Resource": arn, "Condition": {"ArnEquals": {"aws:SourceArn": topic}}})
    return json.dumps({"Version": "2012-10-17", "Statement": st})
kind = sys.argv[1]
if kind == "topic-policy":
    patterns = [f"arn:aws:ses:{e['AWS_REGION']}:{acct}:configuration-set/{p}" for p in e["CONFIG_SET_PATTERNS"].split()]
    doc = {"Version": "2012-10-17", "Statement": [
        {"Sid": "AccountIam", "Effect": "Allow", "Principal": root,
         "Action": ["SNS:GetTopicAttributes", "SNS:SetTopicAttributes", "SNS:AddPermission", "SNS:RemovePermission",
                    "SNS:DeleteTopic", "SNS:Subscribe", "SNS:ListSubscriptionsByTopic", "SNS:Publish"], "Resource": topic},
        {"Sid": "AllowSesConfigSets", "Effect": "Allow", "Principal": {"Service": "ses.amazonaws.com"},
         "Action": "SNS:Publish", "Resource": topic,
         "Condition": {"StringEquals": {"aws:SourceAccount": acct}, "ArnLike": {"aws:SourceArn": patterns}}}]}
elif kind == "sns-dlq-attrs":
    doc = {"MessageRetentionPeriod": "1209600", "SqsManagedSseEnabled": "true", "Policy": queue_policy(e["SNS_DLQ_ARN"], True)}
elif kind == "main-queue-attrs":
    doc = {"MessageRetentionPeriod": "604800", "VisibilityTimeout": "120", "ReceiveMessageWaitTimeSeconds": "20",
           "SqsManagedSseEnabled": "true", "Policy": queue_policy(e["MAIN_QUEUE_ARN"], True),
           "RedrivePolicy": json.dumps({"deadLetterTargetArn": e["PROC_DLQ_ARN"], "maxReceiveCount": 5})}
elif kind == "proc-dlq-attrs":
    doc = {"MessageRetentionPeriod": "1209600", "SqsManagedSseEnabled": "true", "Policy": queue_policy(e["PROC_DLQ_ARN"], False),
           "RedriveAllowPolicy": json.dumps({"redrivePermission": "byQueue", "sourceQueueArns": [e["MAIN_QUEUE_ARN"]]})}
elif kind == "subscription-attrs":
    doc = {"RawMessageDelivery": "false", "RedrivePolicy": json.dumps({"deadLetterTargetArn": e["SNS_DLQ_ARN"]})}
else:
    sys.exit(f"unknown document {kind}")
print(json.dumps(doc))
PY
}

# check_json <file> <check> : read-only verification of what AWS returns; exits non-zero on mismatch.
check_json() {
  python3 - "$1" "$2" <<'PY'
import json, os, sys
e = os.environ
data = json.load(open(sys.argv[1]))
check = sys.argv[2]
def fail(msg): sys.exit(f"STOP: verification failed: {msg}")
def as_list(v): return v if isinstance(v, list) else [v]
def cget(cond, ops, key):
    # Condition operators and keys are case-insensitive in IAM; hand-written policies vary.
    for op, block in (cond or {}).items():
        if op.lower() in [o.lower() for o in ops] and isinstance(block, dict):
            for k, v in block.items():
                if k.lower() == key.lower(): return v
    return None
if check == "topic-policy":
    # Judged by what the policy allows, not by statement names (the production policy was written by hand).
    stmts = json.loads(data)["Statement"]
    acct, region = e["EXPECTED_ACCOUNT"], e["AWS_REGION"]
    allowed_patterns = {f"arn:aws:ses:{region}:{acct}:configuration-set/{p}" for p in e["CONFIG_SET_PATTERNS"].split()}
    platform = f"arn:aws:ses:{region}:{acct}:configuration-set/unnatify-prod-platform-*"
    ses_sources = []
    for s in stmts:
        if s.get("Effect") != "Allow": continue
        principal = s.get("Principal")
        if principal in ("*", {"AWS": "*"}) or (isinstance(principal, dict) and "*" in as_list(principal.get("AWS", []))):
            fail(f"statement {s.get('Sid')!r} allows any principal")
        if isinstance(principal, dict) and principal.get("Service") == "ses.amazonaws.com":
            cond = s.get("Condition", {})
            if cget(cond, ["StringEquals"], "aws:SourceAccount") != acct: fail("SES statement without this account as source")
            src = as_list(cget(cond, ["ArnLike", "ArnEquals"], "aws:SourceArn") or [])
            if not src: fail("SES statement without a configuration-set source restriction")
            if any(x not in allowed_patterns for x in src): fail(f"SES may publish from an unapproved source: {src}")
            ses_sources += src
        elif isinstance(principal, dict) and "AWS" in principal:
            if any(a != f"arn:aws:iam::{acct}:root" for a in as_list(principal["AWS"])): fail(f"statement {s.get('Sid')!r} names a principal outside this account")
        else:
            fail(f"unexpected principal in statement {s.get('Sid')!r}")
    if platform not in ses_sources: fail("SES is not allowed to publish from the platform configuration sets")
    print("verified: topic policy (this account's IAM manages it; SES publishes only from approved configuration sets: " + ", ".join(sorted(set(x.rsplit('/', 1)[1] for x in ses_sources))) + ")")
elif check in ("sns-dlq", "main-queue", "proc-dlq"):
    a = data["Attributes"]
    if a.get("SqsManagedSseEnabled") != "true": fail(f"{check}: encryption off")
    if check == "main-queue":
        for k, v in {"MessageRetentionPeriod": "604800", "VisibilityTimeout": "120", "ReceiveMessageWaitTimeSeconds": "20"}.items():
            if a.get(k) != v: fail(f"main queue {k} = {a.get(k)}")
        r = json.loads(a.get("RedrivePolicy", "{}"))
        if r.get("deadLetterTargetArn") != e["PROC_DLQ_ARN"] or int(r.get("maxReceiveCount", 0)) != 5: fail("main queue redrive")
    else:
        if a.get("MessageRetentionPeriod") != "1209600": fail(f"{check} retention = {a.get('MessageRetentionPeriod')}")
    if check == "proc-dlq":
        r = json.loads(a.get("RedriveAllowPolicy", "{}"))
        if r.get("redrivePermission") != "byQueue" or r.get("sourceQueueArns") != [e["MAIN_QUEUE_ARN"]]: fail("processing DLQ redrive-allow policy")
    pol = json.loads(a.get("Policy", "{}"))
    sns_statements = []
    for s in pol.get("Statement", []):
        principal = s.get("Principal")
        if principal in ("*", {"AWS": "*"}): fail(f"{check} queue policy allows any principal")
        if isinstance(principal, dict) and principal.get("Service") == "sns.amazonaws.com":
            cond = s.get("Condition", {})
            src = cget(cond, ["ArnEquals", "ArnLike"], "aws:SourceArn")
            if as_list(src) != [e["TOPIC_ARN"]]: fail(f"{check}: SNS may send from an unapproved source: {src}")
            sns_statements.append(s)
    want_topic = check != "proc-dlq"
    if bool(sns_statements) != want_topic:
        fail(f"{check}: " + ("the event topic is not allowed to send to it" if want_topic else "SNS must not send directly to the processing DLQ"))
    print(f"verified: {check}")
elif check == "subscription":
    a = data["Attributes"]
    if a.get("RawMessageDelivery", "false") != "false": fail("raw message delivery is on")
    if a.get("PendingConfirmation") not in ("false", None): fail("subscription not confirmed")
    if a.get("Endpoint") != e["MAIN_QUEUE_ARN"]: fail("subscription endpoint")
    if json.loads(a.get("RedrivePolicy", "{}")).get("deadLetterTargetArn") != e["SNS_DLQ_ARN"]: fail("subscription redrive")
    print("verified: subscription (raw delivery off, confirmed, failures to the SNS DLQ)")
else:
    sys.exit(f"unknown check {check}")
PY
}

verify_topic_policy() {
  aws sns get-topic-attributes --topic-arn "$TOPIC_ARN" --query 'Attributes.Policy' --output json > "$WORK/topic.json"
  check_json "$WORK/topic.json" topic-policy
}
verify_queue() { # <queue name> <check>
  local url
  url="$(queue_url "$1")" || die "queue $1 does not exist"
  aws sqs get-queue-attributes --queue-url "$url" --attribute-names All --output json > "$WORK/q.json"
  check_json "$WORK/q.json" "$2"
}
subscription_arn() {
  aws sns list-subscriptions-by-topic --topic-arn "$TOPIC_ARN" --output json \
    --query "Subscriptions[?Protocol=='sqs' && Endpoint=='$MAIN_QUEUE_ARN'].SubscriptionArn | [0]" | python3 -c 'import json,sys; v=json.load(sys.stdin); print(v or "")'
}
verify_subscription() {
  local arn
  arn="$(subscription_arn)"
  [ -n "$arn" ] || die "no subscription from the topic to $MAIN_QUEUE"
  aws sns get-subscription-attributes --subscription-arn "$arn" --output json > "$WORK/sub.json"
  check_json "$WORK/sub.json" subscription
}
