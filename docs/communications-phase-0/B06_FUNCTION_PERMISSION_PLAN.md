# B06: database function permissions and compatibility

**12 December continuation:** B06 remains passing; B08 password mutations now pass too. Expanded audit is B09 only, historical producer adds B07. [Current handoff](AGENT_HANDOFF.md) and [B08 evidence](B08_PASSWORD_WRITE_CONTRACT.md). No new role/default ACL/schema or service permission introduced.

**P0-16 continuation:** the nine-function remediation remains passing. [Expanded caller/permission review](SYSTEM_CALLER_PERMISSION_MATRIX.md) now reproduces B08/B09 outside B06; the earlier activated zero-findings result below is historical, not the current wider audit total. Actual service grants and production catalog remain unapproved/unperformed.

**11 December 2026 — implemented and tested locally; migration 0167 fixture-applied only.** Owner authorized the recorded B06 next task with “proceed”. This covers the latest working files only; no production or independent website changes. All approved D01–D23 remain mandatory. [Handoff](AGENT_HANDOFF.md) · [runtime review](RUNTIME_PERMISSION_REVIEW.md) · [specification](../Unnatify_Communications_Engineering_Spec.md).

## Current function/caller inventory

The bootstrap defines eight legacy SECURITY DEFINER helpers. Current repository application/worker searches find no calls to them; authentication uses explicit parameterized system queries and A03 uses its own fenced private bridge. This is repository evidence, not proof about external SQL clients on a VPS.

| Function signature | Existing purpose | Local disposition |
|---|---|---|
| `public.ack_automation_event(text)` | Unscoped legacy automation acknowledgement | Retain signature/body/owner; SECURITY INVOKER, fixed search path, owner-only EXECUTE |
| `public.ack_domain_event(text)` | Unscoped legacy domain acknowledgement; reproduced foreign write | Same; never use this for A03 acknowledgement |
| `public.ack_search_event(text)` | Unscoped legacy search acknowledgement | Same |
| `public.fetch_pending_automation_events(integer)` | Legacy cross-tenant claiming and full-row return | Same |
| `public.fetch_pending_domain_events(integer)` | Legacy cross-tenant claiming and full-row return | Same |
| `public.fetch_pending_search_events(integer)` | Legacy cross-tenant claiming and full-row return | Same |
| `public.get_user_by_email(text)` | Legacy full User lookup, including private columns | Same; existing pre-auth repository does not call it |
| `public.get_user_by_id(text)` | Legacy full User lookup | Same |
| `public.crm_lead_status_category(text,text)` | Active SQL helper for lead filters, retention, call queues, NBA and reports | Retain signature/owner/EXECUTE ACL and fallback; switch to caller permissions/RLS with explicit public objects and fixed search path |

Active callers: `leads-postgres.ts`, `retention-postgres.ts`, `next-best-action.ts`, `call-center.ts`, `inbuilt-reports.ts`. Normalization `crm_lead_status_key` remains the existing pure-text invoker helper. Current authentication uses `auth-admin-postgres.ts` explicit system queries; no identity/token/session behavior change.

## Narrow migration and runtime boundary

New forward migration **0167** changes only those nine functions. It preserves original bootstrap/applied migration checksums, signatures, bodies of the eight unused helpers, object ownership and all stored records. Lock/statement timeouts are five/thirty seconds. PUBLIC and explicit non-owner/group/grant-option-chain EXECUTE on the eight unused helpers are revoked, without a hardcoded runtime role. Their invoker security also prevents definer escalation if someone later grants execution accidentally. Required table/RLS permissions still apply.

The active category helper becomes SECURITY INVOKER. Tenant callers must have SELECT on LeadStatusDefinition and matching transaction context; foreign/missing context cannot read another tenant’s custom category and receives only the existing fixed-name fallback. Owner-side background/report queries retain their authorized global reads. The fixed search path is `pg_catalog, public, pg_temp`, and category table/helper references are explicitly schema-qualified. No blanket revocation of required report functions or new generic privileged wrapper.

The existing restricted-role guard gains a check for any executable public-schema SECURITY DEFINER routine, including PUBLIC/direct/inherited access. Such a role is refused before tenant work. There is no allowlist or silent owner-pool fallback. The check shares the existing catalog query, explicitly qualifies catalogs/builtins against temporary-object shadowing, and is not cached across transactions. Catalog cost/production pool budget remains a release measurement gate.

## Default privileges and deliberate limits

The migration does **not** rewrite database-wide or creator default privileges. PostgreSQL normally gives PUBLIC execution on newly created functions; defaults are creator-specific and schema REVOKE cannot cancel a global default grant. Changing defaults would affect future unrelated migrations and helper grants. Instead current unsafe functions are hardened individually, future callable public-schema definers fail the restricted guard, and every new function still requires explicit least-privilege review. This is not certification of other schemas, extensions, future service credentials or direct SQL clients that bypass application guards.

Before production, inventory actual direct/group/default ACLs and external SQL consumers. The migration intentionally removes non-owner access to eight unused repository helpers: approve any real external migration before applying it. Do not restore broad PUBLIC grants as a workaround. The current CRM uses owner/system queries; this work does not approve that credential for the independent service.

PostgreSQL references: [function security/search paths and replacement semantics](https://www.postgresql.org/docs/16/sql-createfunction.html), [privileges and grant chains](https://www.postgresql.org/docs/16/ddl-priv.html), [creator-specific default privileges](https://www.postgresql.org/docs/16/sql-alterdefaultprivileges.html).

## Local acceptance checklist

- [x] Real current bootstrap/migrations applied in a generated PG16 database; all nine functions are invokers with fixed search paths; signatures retained and reapplication preserves owners.
- [x] Restricted own/foreign/null-context execution of all eight unused helpers denied by default; foreign data/status untouched.
- [x] PUBLIC, direct/group/inherited/grant-option-chain regrant followed by migration reapplication removes unintended access.
- [x] Controlled explicit regrant cannot bypass RLS for any acknowledgement/fetch/User helper; revocation restores default denial.
- [x] Category helper preserves own custom categories, fallback/normalization, owner-side cross-tenant reports and ordinary lead-filter shape; foreign/null context and temporary-table shadowing cannot leak custom data.
- [x] A new public-schema definer exposed through PUBLIC or an inherited role is rejected by the runtime guard; revoke restores legitimate tenant work. Defaults themselves remain unchanged.
- [x] Existing auth/B01/B02/B04/B05/A02 and CLI lead-status checks, unit/type/lint/real-PG16 regression tests pass.
- [x] Wider activated audit reports actual remaining findings; no global isolation/release readiness inferred from zero narrow reproductions.

## Executed evidence and failed iteration

Node 24.24.0: **339 unit files / 4,048 tests**, TypeScript/full CRM lint pass. Default PG16.14 focused check exits 0. Activated wider audit exits 0 with no findings; historical-producer mode exits 2 for B07 only. All modes run the new [function checks](../../scripts/lib/function-permission-check.ts), existing auth/user/usage/trial/writer/notification checks and legacy CLI checks. Lead-status smoke adds **21** passing checks for actual creation/filters/category changes; usage 22/lifecycle 30/health 18/sessions 6 remain passing.

The native probes exercise default own/foreign/null denial for all eight helpers, owner calls, deliberate execution regrant with actual RLS on all eight, direct/group/grant-option-chain cleanup, unchanged default ACLs and owner IDs on reapplication, own/foreign/null category lookup, normalization/fallback and temporary category-table shadowing. New PUBLIC/inherited definer exposure refuses runtime work; a fake temporary pg_proc cannot hide it. Revoke/drop restores legitimate tenant work. This is not a general privileged-function allowlist or a production credential test.

Initial native fixture failed because its generated grantor group lacked schema USAGE when granting EXECUTE onward; added/revoked that fixture-only USAGE and reran successfully. No normal roles/schema were affected. Final native databases/roles cleaned up, clusters stopped/removed. Logs `/tmp/comm-p0-b06-*`; [P0-15](PROGRESS.md#p0-15--11-december-2026-b06-function-permissions-and-runtime-guard) is the durable continuity record.

## Release boundary

Implementation is local only. Migration 0167 must remain unapplied to normal development/VPS by this work. No service principal, env/dependency/framework/table, production role/flag/trigger change or provider action. A02 reader-first separate producer cutover remains mandatory. Migration 0167 fails closed if an expected legacy signature is missing; production catalog/schema drift must be resolved before applying it. Final source/image/CI, broader system/auth/SCIM paths, D23 inline dispatch/licensing, actual Redis/load/capacity and protected DB/files/keys/off-host recovery remain separate gates. Handoff/progress/traceability record the actual local outcomes. The P0-15 next task was the caller/service matrix, now completed in P0-16. Next is B08, then B09; zero findings in an earlier narrow audit did not complete P0.
