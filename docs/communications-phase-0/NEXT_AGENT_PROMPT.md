# Communications P0: prompt for the next agent

**Snapshot:** 13 December 2026; latest implementation **P0-39 / B21** (platform-wide audit trail, migration 0169 fixture-applied only). Group 1's named items are complete. Group 2 design approved (P0-33) and its P0 pieces done (P0-34). B21/G5 designs owner-approved (P0-38). Next: **G5 credential storage/rotation**, then owner/operator inputs for groups 3-7, one question at a time. Owner decisions P0-28: spec order, go-live waits for Communications, launch line P0–P3. **P0 incomplete; P1 not started.**

Copy the entire fenced prompt into the receiving agent's session when you want it to continue. For a status-only review, request that explicitly instead. The linked [detailed handoff](AGENT_HANDOFF.md) is the living current-state record; this prompt is not a replacement for the specification or authorization for production changes. If the repository or records have moved on, use the latest verified snapshot and update this prompt after the slice.

```text
Continue the Unnatify Communications P0 work against the latest working files.
Complete the next bounded, authorized local engineering slice and keep the
handoff and evidence current. Do not start P1 or make production changes.

Repository and authority
- Workspace: /Users/arjunh/Documents/crm; actual Git repository:
  /Users/arjunh/Documents/crm/crm. Verify the location before using commands.
- Read AGENTS.md, docs/communications-phase-0/AGENT_HANDOFF.md and the current
  dashboard/latest entries in docs/communications-phase-0/PROGRESS.md first.
- Read docs/Unnatify_Communications_Engineering_Spec.md completely. All 23
  decisions D01-D23 and acceptance scenarios T01-T30 remain mandatory.
- Read docs/COMMUNICATIONS_PHASE_0_AUDIT.md, the phase-0 TRACEABILITY.md and
  SYSTEM_CALLER_PERMISSION_MATRIX.md, plus the relevant specialist contracts.
- Preserve the latest dirty working tree, including unrelated edits and the
  existing deletion of src/components/bulk-actions/bulk-update-status-dialog.tsx.
  Historical audit HEAD is not a replacement for current source. Do not reset,
  restore, stage, commit or push unrelated work. Do not edit the approved spec
  simply to make an implementation appear compliant.

Current state to verify, not blindly assume
- Latest local implementation is P0-39 / B21 (B21_PLATFORM_AUDIT_CONTRACT.md):
  append-only PlatformAuditLog (migration 0169, trigger-enforced; runner revokes
  UPDATE/DELETE/TRUNCATE), writePlatformAuditRow joined to each platform caller's
  transaction, GET /api/platform-admin/audit (view/filter only, no export). It fixed
  suspend/reactivate and sign-in networks 500s after saving, dropped impersonation
  audits, the always-empty platform audit page and the global security-policy PATCH.
  Owner B21 answers: no hash chain, keep everything, view only. Before that
  P0-32 / B20 (B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md:
  knowledge passages tenant-scoped and serialized). Before that P0-31 / B18-B19 (see
  B18_B19_SYSTEM_AUTOMATIONS_CONTRACT.md): system-started automations act as
  the automation's author (else first user), resolved once per run; the
  add-opportunity step now gets a stage (it failed for every actor). Earlier
  slices: P0-30 B16/B17 communication producers (campaign save scope, system
  actor for survey/fallback/inbound case), P0-29 B15 key administration.
  Preserve their harness fixes and checks.
- P0-31 recorded an incident: a zsh env-string variable was not word-split and
  a migration run reached the normal dev DB (no-op steps only; verified with
  read-only db:check-migrations). Always pass env vars explicitly and assert the
  target before running anything against a database.
- Owner decisions (P0-28, recorded in the handoff): follow the spec order (full
  P0 exit, then P1); customer go-live waits for Communications; launch line is
  P0-P3 (email incl. campaigns); WhatsApp P4-P5 after launch. Do not re-ask.
- Last evidence (P0-39; Node 24.24.0, disposable PG16.14): 372 unit files /
  4,524 tests, TypeScript, full CRM lint; focused harness 0 (26 PASS), expanded
  ID-only audit 0, historical producer 2 for B07 only; seven related smokes pass
  on a ci-seed disposable DB. Fixture platform tokens in the B21 check carry
  "gitleaks:allow" comments (CI runs gitleaks). Two phase A smokes have stale assertions
  (form-submit fixture, voice-bot-knowledge unknown-site wording); see the
  phase A ledger. Not P0 readiness.
- The shell's default Node may be 23; use a Node 24 binary on PATH for checks.
- Seven P0 work groups remain (handoff section 8).
- Migration 0169 (B21) is fixture-applied only: not normal-dev, not production.
- Migrations 0165-0168 are applied to the normal local dev DB (P0-28). VPS
  migrations, flags, roles and producer activation are unchanged.

Next local task
0. G5 credential storage/rotation (G5_CREDENTIAL_CONTRACT.md; owner answers Q1-Q5
   in the handoff). Reproduce its measured gaps first in the harness. Its access
   audit uses writePlatformAuditRow (add registry entries); next migration 0170.
   Do not touch files another agent is editing (deploy/vps, phase-b ledger).
1. Read the handoff's "Concrete next starting brief: remaining P0 groups need
   owner/operator inputs" (table of groups 3-7 and the input each needs).
2. Storage provider is decided (P0-35): AWS S3, Mumbai (ap-south-1), same AWS
   account as SES; separate buckets/keys for backups vs app files. Plan groups
   5 and 6 against it, reusing the existing storage abstraction (verify its S3
   mode). Then ask the next missing input, one question at a time.
3. While waiting on the owner, the secondary phase A stream (telephony review,
   final gate) may proceed under the phase A prompt.
4. Any database run: disposable migrated DB only, every env var passed
   explicitly and quoted, target asserted first (P0-31 incident).

Authorization and boundaries
- Local P0 continuation on current working files is approved. Do not repeat
  already answered approval questions. A01 ledger/manual-settlement direction,
  A02 opaque-ID compatible reader, A03 durable platform-alert bridge and A04
  requester completion stand; see the detailed handoff for exact limits.
- Ask the owner one question at a time for a genuine new architectural conflict
  or missing product requirement. New service identities, private RPC/job-proof
  contracts, grants or a platform-wide audit domain require a concrete design
  decision before dependent implementation. Continue independent review first.
- No production access/mutation, deployment, role demotion, global RLS switch,
  environment change, actual provider resource creation or live sending.
  No normal-development database mutation as part of fixture tests.
- Never modify or restart the independent apps/unnatividya website or shared
  services. Do not resume unrelated telephony, ML, voice-bot or website work.
- No new communications service receives CRM owner credentials, API-key secrets
  or broad user-management/table access. Do not grant around a failing test.
- Known operator facts are already in handoff section 6. Do not ask for the same
  VPS CPU/memory/HEAD/clean status again without a specific need to remeasure.
  VPS web role was superuser/BYPASSRLS, enforcement off, restricted URL absent;
  owner has local plus production only and reports demo data/no backups. These
  observations do not waive isolation/recovery/release gates or prove current state.

Verification and delivery
- Read handoff section 7 before commands. Verify supported Node 24/npm 11;
  normal shell previously resolved an unsupported Node. Use current dependencies;
  do not replace installations or builds merely to refresh documentation.
- Run relevant focused tests, then the required regression/type/lint checks.
  Use the native harness only against an explicitly selected DISPOSABLE loopback
  PostgreSQL 16 cluster via LOCAL_POSTGRES_ADMIN_URL. Loopback alone is not proof
  of safety; never use normal dev or a forwarded production database. Keep
  credentials out of logs. Consult handoff for commands and exit semantics.
- Existing native probes include scripts/lib/api-key-administration-check.ts,
  api-key-approval-check.ts and delegated-api-key-check.ts. Preserve all earlier
  controls. Do not remove assertions/findings to make a check green. Verify and
  record generated resource cleanup; temporary /tmp logs are not durable handoff.
- No browser, proxy, live provider, Docker, remote CI, load or real recovery
  certification follows from unit/native tests. Report unrun/failed checks plainly.
- After a meaningful slice, update AGENT_HANDOFF.md, append PROGRESS.md (next
  entry P0-40 unless already taken), update affected contracts/matrices and
  TRACEABILITY.md, and refresh NEXT_AGENT_PROMPT.md. Distinguish implemented,
  tested, fixture-applied, normal-dev-applied, deployed and production-activated.
- Report the result, relevant paths, verification and limits, remaining groups
  and next concrete task. Leave P0 incomplete until exit evidence is satisfied.
```

For command details, use [handoff section 7](AGENT_HANDOFF.md#7-verification-recorded-and-how-to-reproduce). For the seven open work groups, use [handoff section 8](AGENT_HANDOFF.md#8-p0-exit-and-later-phase-dependencies). Maintaining these records is part of each Communications slice; no background updater is running or requested.
