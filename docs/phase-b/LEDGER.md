# Phase B ledger

Plan: [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md) (sections in this folder). Handoff: [HANDOFF.md](HANDOFF.md).

Format, one line per event, newest at the bottom:
- `YYYY-MM-DD HH:MM Task B<n>-<m>: dispatched | implementer DONE | review … | complete` (snapshot names, suite counts, smokes run);
- `Ruling: <what> — <why> — <cost if wrong>`;
- `Decision D<n>: <answer> (owner, <date>)`;
- `Operator evidence:`, followed by pasted outputs (B2-1 baseline, B1-5 backup/restore/rehearsal results, B2-6 `check-db-roles.sql` output). **Never paste secrets, keys, heartbeat URLs or personal data.**

## Setup

2026-12-13 Plan written (docs/PHASE_B_PLAN.md + b1–b4). No code changed. Decisions D1–D11 not asked yet.

Planner rulings (from index §6; the owner may object):
- Ruling: `age` (host apt package) for client-side encryption; upload with the existing `@aws-sdk/client-s3` in a one-off `backup` compose service — authenticated encryption with no new npm dependency; backup keys never reach web/worker — cost if wrong: one more host package to keep updated.
- Ruling: the backup IAM user has no delete right; S3 lifecycle rules enforce the 30 days — a compromised server can't erase backups — cost if wrong: a bad set can't be removed early without the owner's console.
- Ruling: RPO ≤ 24 h, RTO target 4 h; WAL archiving deferred to about 10 customers — matches the owner's "nightly" decision and spec §19 — cost if wrong: up to a day of data lost in a disaster.
- Ruling: alerts are delivered by the external monitor from heartbeats, not sent by the server — a dead server still alerts; no email or WhatsApp credentials on the VPS — cost if wrong: depends on one external service.
- Ruling: automatic restarts only for web and worker, after 3 unhealthy checks — never auto-restart the database, Redis or Caddy — cost if wrong: a hung Redis waits for a human.
- Ruling: after erasure, suppression entries keep the plain normalised address; hashing is handed to Communications P2 — the minimum needed to honour opt-outs without editing Communications-owned send checks — cost if wrong: one address per opted-out person stays stored.
- Ruling: consent `evidence` stores SHA-256 of IP and user agent (salted with tenant id), never raw values — proof without extra personal data — cost if wrong: a weaker link to a specific device in disputes.
- Ruling: platform legal pages are unbranded and not linked from the sign-in page — white-label (phase C) forbids an Unnatify mention in customer workspaces — cost if wrong: customers' staff find the terms only through the contract and the user menu.
- Ruling: the B2-2 memory limits and PostgreSQL flags are starting values, adjusted from the B2-1 measurements — cost if wrong: an early OOM kill or wasted memory until tuned.

## Log

*(empty)*
OWNER (2026-12-13): D1 = A (backup key: a root-only file on the server + a password-manager copy + a sealed printout).
OWNER (2026-12-13): D2 = A (S3 Object Lock, governance, 30 days; set at bucket creation).
OWNER (2026-12-13): D3 = A (Better Stack).
OWNER (2026-12-13): D4 = A (email to the owner + one technical contact, plus phone push for CRM down / Backup failed).
OWNER (2026-12-13): D5 = A (crm_app loses superuser, ownership/DDL, other-database access and TEMP; RLS stays bypassed until phase F).
OWNER (2026-12-13): D6 = B (the owner adapts templates from the facts sheet; lawyer review before the first customer signs).
OWNER (2026-12-13): D7 = A (signed order form/MSA with the DPA; no click-through migration).
OWNER (2026-12-13): D8 = A (notice above Submit, optional unticked per-channel boxes, publishing needs a notice link).
OWNER (2026-12-13): D9 = C (minimal age question/guardian tick, off by default, switchable per form).
OWNER (2026-12-13): D10 = A (mandatory recording notice; 90-day default retention).
OWNER (2026-12-13): D11 = A (retire the website tracker).
ALL PHASE B DECISIONS ANSWERED (D1 A, D2 A, D3 A, D4 A, D5 A, D6 B, D7 A, D8 A, D9 C, D10 A, D11 A). Waiting for the owner's "start phase B".
OWNER (2026-12-13): Communications is the priority; phase B is on hold EXCEPT B1 (backups/restore), approved now as Communications P0 group 6. B1-1..B1-4 dispatched to an implementer.
