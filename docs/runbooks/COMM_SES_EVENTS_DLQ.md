# Replaying SES events from the dead-letter queues

Written 22 Dec 2026 (Communications review, finding 1).

**What the queues hold.** SES events (deliveries, bounces, complaints, opens, clicks) flow through SNS topic `unnatify-ses-events` into the SQS queue `unnatify-ses-events-queue`. The events container reads them into the comm database inbox.
- A message that fails processing 5 times, 120 s apart, moves to the processing dead-letter queue **`unnatify-ses-events-dlq`** (kept 14 days).
- A message SNS couldn't deliver to the queue goes to **`unnatify-prod-ses-sns-dlq`**.

Since the 22 Dec fix, a comm-database outage no longer drives events into the DLQ: intake stops receiving until the database answers. A DLQ can still fill after an SNS-certificate outage longer than about 20 minutes, a bug, or an SNS-to-SQS delivery problem.

**Why replay matters.** Bounces and complaints set suppressions and Do not Email. An event left in a DLQ means the next campaign mails that address again, which hurts the shared SES account's reputation.

**Replaying is safe.** The inbox de-duplicates on both the SNS message id and the event fingerprint, so an event that was already recorded is skipped.

Always use profile `unnatify-production` (account 433464105528, region ap-south-1). Replaying is an AWS change: do it only with the owner's approval, after the cause is fixed.

## 1. Look (read-only)

```sh
aws sts get-caller-identity --profile unnatify-production --query Account --output text   # must print 433464105528
for q in unnatify-ses-events-dlq unnatify-prod-ses-sns-dlq unnatify-ses-events-queue; do
  url=$(aws sqs get-queue-url --profile unnatify-production --region ap-south-1 --queue-name "$q" --query QueueUrl --output text)
  echo "$q: $(aws sqs get-queue-attributes --profile unnatify-production --region ap-south-1 --queue-url "$url" --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible --query Attributes --output text)"
done
```

Also check the events container is healthy and receiving before you replay:

```sh
cd /opt/unnatify-crm
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env --profile comm logs --since 30m communications-events | grep -E 'sqs_intake_(paused|resumed)|sqs_message_retained' | tail -20
```

If messages are still being retained, fix that first. Replaying into a failing intake only sends them back to the DLQ.

## 2. Replay (owner-approved AWS change)

Move the messages back to the main queue. SQS moves them in the background:

```sh
ACCOUNT=433464105528; REGION=ap-south-1
aws sqs start-message-move-task --profile unnatify-production --region $REGION \
  --source-arn arn:aws:sqs:$REGION:$ACCOUNT:unnatify-ses-events-dlq \
  --destination-arn arn:aws:sqs:$REGION:$ACCOUNT:unnatify-ses-events-queue \
  --max-number-of-messages-per-second 20
aws sqs list-message-move-tasks --profile unnatify-production --region $REGION \
  --source-arn arn:aws:sqs:$REGION:$ACCOUNT:unnatify-ses-events-dlq
```

For `unnatify-prod-ses-sns-dlq`, use the same commands with that source ARN. Its messages are the SNS notifications as SNS tried to deliver them, so the intake reads them the same way.

A slow rate (20 per second) keeps the replay from crowding out live events. The move task can be cancelled with `aws sqs cancel-message-move-task --task-handle <handle>`.

## 3. Confirm

- The DLQ depth goes to 0 (step 1).
- The events log shows `ses_event_recorded` lines, plus duplicates for events that were already recorded.
- Platform admin › Communications › Email health shows no new stuck UNKNOWN or manual-decision counts. Suppressions for the replayed bounces and complaints appear under Settings › Email preferences.

Record the replay in `docs/LEDGER.md`: queue, message count, date, cause. No message contents.
