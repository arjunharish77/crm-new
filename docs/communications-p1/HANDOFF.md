# Communications P1: handoff

**Last updated:** 13 December 2026. **State:** planning only. **P1 implementation: not started.** **P0 release exit: incomplete** (see the [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md) §8). Nothing in this folder has been built, tested, migrated, deployed or activated.

## Read first

1. [P1_PLAN.md](P1_PLAN.md): goals, entry criteria, exit evidence, ordered work packages, migrations, flags, D/T mapping, engineering choices, owner decisions.
2. The full [approved specification](../Unnatify_Communications_Engineering_Spec.md). D01–D23 and T01–T30 stay mandatory.
3. The [P0 handoff](../communications-phase-0/AGENT_HANDOFF.md) and the latest [P0 PROGRESS](../communications-phase-0/PROGRESS.md) entries, the [P0 execution contract](../communications-phase-0/P0_IMPLEMENTATION.md#2-p1-execution-contract-defined-by-p0) and the owner-approved [Group 2 design](../communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md).
4. The section file for the work package you are on (p1-1 … p1-5).

## What is decided (do not re-ask)

- Follow the spec order: P1 starts only after P0 exit (P0-28).
- Go-live waits for P0–P3 (P0-28).
- AWS S3 in Mumbai (ap-south-1), same AWS account as SES; separate buckets/keys for backups vs app files (P0-35).
- Group 2: split data access (`comm_service` sees only schema `comm`), signed requests (rotating HMAC key, nonce, claim fence), `crm_app` hardening as its own release before go-live after group 6 (P0-33).
- Engineering choices E1–E17 in [P1_PLAN §10](P1_PLAN.md#10-engineering-choices-recorded-not-owner-decisions-object-if-needed) are recorded, not owner decisions; the owner may object.

## Open owner decisions (ask one at a time, recommended option first; full text in P1_PLAN §11)

| # | Question | Recommended | Blocks |
|---|---|---|---|
| Q1 | Who performs the manual AWS steps; when to request SES production access | Owner does the console steps from the checklist; request access only after the simulator acceptance passes | WP-11 |
| Q2 | How non-production SES sends are isolated | Separate small dev/test AWS account kept in the SES sandbox | WP-7 smokes, WP-11 |
| Q3 | How the VPS holds AWS credentials | Separate restricted IAM users per role, keys in Docker secret files, 90-day rotation | WP-7, WP-11 |
| Q4 | Platform sending subdomains | `auth.<crm-domain>` and `notify.<crm-domain>` | WP-10, WP-11 |
| Q5 | System email From name/addresses and Reply-To | `Unnatify <no-reply@auth…>`, `Unnatify <notifications@notify…>`, Reply-To a monitored support mailbox if one exists | WP-10 |
| Q6 | Invitation email and email OTP (neither exists today) | Add an invitation email; no email OTP (TOTP stays), OTP recorded as not a product flow | WP-10, exit evidence 1 |
| Q7 | Move existing system emails to SES in P1 or keep SMTP until P2 | Move in P1 via staff canary; SMTP as temporary rollback (14 days), then removed | WP-12 |
| Q8 | Reserved auth send rate | max(1/s, 20% of `MaxSendRate`) and 10% of the rolling 24-hour quota | WP-6 |

Inputs (facts) I1–I6 are listed in P1_PLAN §11: apex domain and DNS editor, whether `SYSTEM_SMTP_HOST` is configured on the VPS, alarm recipients and incident owner, support mailbox, public URLs and forecast volume, AWS account id.

## Next action

1. P0 continues first (groups 1, 3–7; see the P0 handoff's next starting brief). This plan does not change that order.
2. When the owner is ready to create the AWS account for P0 group 5, ask **Q1**, then run [p1-5](p1-5-aws-runbook.md) Step 1 (it serves both S3 and SES). Ask Q2 and Q3 before Step 5.
3. When P0 exit is recorded, start WP-1, WP-2 and WP-4 (independent of each other), asking Q8 before WP-6 and Q4–Q6 before WP-10.

## Rules for whoever continues

- Never write to git; the owner commits once at the end. Read-only git commands are fine.
- Database tests: a disposable migrated PostgreSQL 16 database only, every variable passed inline on one command line (zsh does not word-split an env string), target asserted first. Recipe in [P1_PLAN §9](P1_PLAN.md#9-test-and-tooling-rules-apply-to-every-task).
- New dependency: edit `package.json`, run `npm run lockfile:update`, then the owner runs the safe install. Engineering never runs `npm install`/`npm ci` in `crm/crm`.
- No AWS, DNS or network action by engineering; no production change without the owner's explicit approval for that step.
- Do not modify the independent `apps/unnatividya` website or restart it; do not touch its `ZEPTOMAIL_*` settings.
- Keep implemented / tested / fixture-applied / normal-dev-applied / deployed / production-activated separate in every record. Do not claim readiness from a narrow passing test.
- At the end of each slice: update this file's state and next action, append to [LEDGER.md](LEDGER.md), and update the affected P0 TRACEABILITY rows (D01, D02, D03, D05, D09, D15, D23; T01, T03, T05, T06, T07, T08, T25, and partial T26/T28/T29) without marking a whole requirement passed.
