# AWS P1 event pipeline: read-only verification

The P1 SES event pipeline (SNS topic `unnatify-ses-events`, main queue `unnatify-ses-events-queue`,
processing DLQ `unnatify-ses-events-dlq`, SNS-failure DLQ `unnatify-prod-ses-sns-dlq`, subscription with
raw delivery off) was **built and verified by the administrator by hand on 2026-12-13** in account
433464105528 (evidence: the archived P1 ledger, `docs-archive/crm-repo/docs/communications-p1/LEDGER.md`; current AWS state in `docs/ops/OPERATIONS.md` §4). Since 15 Dec 2026 the topic policy also allows `configuration-set/unnatify-prod-tenant-*` (approval A1); the verifier accepts both patterns. AWS changes need the owner's explicit approval.

**Active:** `verify-event-pipeline.sh` (read-only). It refuses to run unless the account is 433464105528,
the profile `unnatify-production` and the region `ap-south-1`, and stops on the first failed command. It
judges each policy by what it allows (no principal outside the account, SES only from approved
configuration sets, SNS only from the event topic), not by statement names.

```bash
cd /Users/arjunh/Documents/crm/crm
export AWS_PROFILE=unnatify-production AWS_REGION=ap-south-1
bash deploy/aws/p1/verify-event-pipeline.sh
```

**Retired (owner decision 3, 2026-12-13):** `retired/01–05` once provisioned the same resources. They are
kept only as a historical reference for disaster recovery and future infrastructure-as-code, are not part
of any procedure, and refuse to run (they would overwrite the verified production configuration) unless
`UNNATIFY_RUN_RETIRED_AWS_SCRIPT=yes-overwrite-verified-production` is set deliberately.
