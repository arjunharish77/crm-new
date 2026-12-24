# Telephony

Click-to-call, hidden numbers, call dispositions, call centre (queues, callbacks, call campaigns, scripts), recordings, the custom HTTP connector (used for MCube by UNext), the native Plivo connector, inbound popup and routing. Voice bots are in [voice-bot.md](voice-bot.md).

## What it is

Workspaces connect one phone provider under **Settings › Integrations › Phone system**: **Plivo (native)** or **Custom (HTTP) connector** (any dialler with an HTTP API; UNext uses it for MCube). The screen has a provider card then tabs: Numbers & agents, Call updates, Agent panel & popup, Teams, Compliance & queues, Test. Calls are logged in `TelephonyCallLog`, shown on records as one-line call activities, with recordings, dispositions and change history. Module key `TELEPHONY`.

## How it works

- **Click-to-call** (`telephony-click-to-call.ts`, shared browser hook `useClickToCall`): the number itself is the call button on lead/opportunity pages, the leads list, preview card and phone bar; every call first asks "Do you want to initiate a call with <name>?" (Yes/No). The call is logged first (provider call id saved), then the agent's phone rings, then the customer. Plain text when Telephony is off; no `tel:` links. Checks: Do not Call flag, phone do-not-call list, voice-bot opt-out, **calling quiet hours (default on, 21:00–09:00 workspace time)**.
- **Hidden numbers:** if the user's Leads field permission hides `phone` (`isLeadPhoneHiddenFor`), click-to-call accepts `leadId` / `opportunityId` / `callLogId` without a number and the server dials the stored number (`getLeadDialNumberForTenant`, `getCallDialTargetForUser`). Numbers are emptied (`numbersHidden`) in call-log reads, the call-centre workspace, team call queue, inbound popup and call activity notes (`maskActivityForUser`); the UI shows "Hidden number" but keeps Call / Call back.
- **Custom connector:** request builder with merge tokens in seven phone formats (`phone-tokens.ts`), header values write-only (`********` kept-value protocol), signing secret shown once then audited Reveal (G5 Q4). **Call updates:** a per-workspace secret URL accepting JSON, form or GET with field and status mapping (`telephony-call-updates.ts`); the signed JSON endpoint still works; a new URL stops the old one at once. **Inbound routing lookup (T19, sticky agent):** `GET/POST /api/integrations/telephony/routing/u/<settingId>/<token>?caller=<number>` answers the lead owner's phone (`found:false` when no lead). **Outcome push** to the dialler through the webhook outbox (migration 0168). **Agent panel** frame route (saved URL only, strict CSP, Caddy exclusion) and popup options. **Test tab:** preview of unsaved settings, a confirmed real test call (admin, rate-limited, audited), a read-only call-update checker.
- **Plivo native** (`plivo.ts`): V3 signature check matching plivo-node, nonce replay table (0140, kept 2 days), `<Dial>` with action/timeout/callback, recording up to 4 h, E.164 with default country, opaque CRM call ids in callback URLs, inbound fallback lead owner → default agent → message, missed-callback queue, team numbers (a team number rings up to 10 team phones).
- **Inbound popup** recipients: mapped agent → team of the dialled number → lead owner → queue team → admins; unmatched popup goes to the lead owner, else the queue team, else admins.
- **Dispositions** (migration 0206, `dispositions.ts`, `disposition-admin.ts`): outcomes with sub-outcomes (required or optional), per-outcome form fields (`DispositionField`: text, long text, number, date, date-time, dropdown, multi-select, boolean) shown hidden/shown/required per outcome, optional write-back to a lead or opportunity field, lead status / opportunity stage mapping per type (workspace switch `DispositionSettings.mappingEnabled`, off by default). Saving creates a "Call Disposition" system activity. The button is called "Disposition" everywhere. The mapping is a **system action** (not limited by the agent's template or field rules; history shows "System · Call disposition").
- **Recordings:** CRM-stored recordings and the dialler's https recording links both play through `/api/telephony/call-recordings/<id>/media` (`readCallRecordingMediaForTenant` streams external links server-side with `safeOutboundFetchBytes`: SSRF guard, ≤ 3 redirects, 60 s, 50 MB cap; PLAY/DOWNLOAD audited). Retention per workspace (Compliance & consent).
- **Call feed:** call activities show a one-line summary ("Successful Inbound Call with <agent> for 3m 20s"); people's edits to call activities keep their history; system/dialler entries are hidden from it.
- **Linked calls:** `linkCallLogToLead` fills an empty lead phone from the call's customer number as a system action ("Linked call") — deployed in `05c5c97` (22 Dec).
- Call centre: queues, callbacks, my open leads, call campaigns (`call-campaigns.ts`, batched), call scripts, agent availability.

## Owner decisions

- **Read-only record fields on the Disposition form (22 Dec 2026):** admins choose them in Settings › Calling › Outcomes › **Shown above the outcome** ("Own list in Call outcomes"): lead fields and opportunity fields (standard or custom; not page-only facts like open value). A lead's disposition shows the lead fields; an opportunity's shows its fields, then its lead's. Read-only, field permissions apply, nothing shown until chosen. Deployed `sha-e557fa0`, production accepted 22 Dec (`disposition-context.tsx`, `disposition-context-settings.tsx`; same `recordLayout` setting as Record details).
- **Phase A telephony (12 Dec 2026):** skip MCube native for now and make the custom connector flexible enough for it; make **all** dead settings work (disposition push, agent panel, team assignment, popup options, status mapping); call updates = per-workspace secret URL (JSON, form or GET) with field mapping, signed JSON kept; unmatched inbound popup → lead owner → queue team → admins; settings layout provider first, then tabs; teams have their own caller ID and incoming number. Planner choices accepted: a Plivo team number rings the whole team (≤ 10 phones); a new call-update URL stops the old one immediately.
- **22 Dec 2026 (UNext inbound call shown "with Arjun Admin"):** MCUBE can't change anything, so the CRM copes. When the dialler names no agent, an **inbound call from a lead is attributed to the lead's owner** (the person the routing answer told the dialler to ring); otherwise nobody (never the oldest user). **Old wrongly attributed calls: report first, then a one-off fix only after the owner's yes.**
- **Phase A decision 4:** calling quiet hours on, 21:00–09:00 in the workspace time zone. Decisions 36–42 (phone storage and tokens) are in [core-records.md](core-records.md).
- **T19 (13 Dec 2026):** when the caller is a lead, answer that lead's owner only; ignore availability and calls in progress; no lead → "not found", no team/queue fallback.
- **G5 Q4 (13 Dec 2026):** telephony header values write-only; signing secret shown once at rotate, then audited Reveal.
- **16 Dec 2026:** WhatsApp icon removed from contact blocks; the number places a click-to-call with Yes/No confirmation; email opens Send email; hidden numbers callable and kept hidden "in this same release".
- **Call dispositions plan 1–8 + "sub-outcomes per outcome" (16 Dec 2026):** the rebuild above; **delete "Call (logged manually)" and "Email (logged manually)" types and all their activities in every workspace** (0206).
- **Review ruling #3 (21 Dec 2026):** disposition mapping is a system action, like automations.
- 26 Oct 2026: native Plivo connector approved (round-2 plan §9.7); user chose "fix all of it first" for the Plivo review.
- Voice-bot decisions 9–10 (system activity types locked; call facts read-only, custom fields editable, admin-only delete) also govern call activities.

## Done

| Item | Status | Release |
|---|---|---|
| Plivo native connector + review fixes (0140) | deployed | Oct 2026 (`2677b0d`) |
| Telephony rework T1–T18 (config model 0164, settings validation, secret call-update URL, merge tokens, custom click-to-call, call-update pipeline, popup routing, team numbers, outcome push 0168, agent panel, settings shell and tabs, Test tab), telephony review + fix round | deployed | `c606f5e` (13 Dec) |
| T19 inbound routing lookup; G5 telephony write-only headers + audited reveal; sealed call-update/routing tokens | deployed | `0373aa6` / `sha-7eafaae` |
| Click-to-call from the number with Yes/No; hidden-number calling and masking; linked lead masking fix | deployed | `sha-efd80e7` (16 Dec) |
| Dispositions rebuild (0206) | deployed | `sha-ae8d52b` (16 Dec); UNext shows Disposition button and Call Disposition activities |
| Dialler recordings through the CRM; one-line call summary; change history as a table | deployed | `sha-bff205c` (16 Dec) |
| Review fixes: outcome rules before insert, date-time answers in agent time, mapping as system action, masked note edits keep numbers, call history keeps people's edits, "can't be called back" only with a callLogId | deployed | `sha-ac99871` (21 Dec) |
| Phone fill from linked calls; Applications page click-to-call (Yes/No, "Hidden", no tel:/WhatsApp); Disposition no longer hidden by Activities rights | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| MCube ↔ CRM integration API document (Claude Docs) for UNext | written 13 Dec | outside the repo |
| **Call attribution fix (22 Dec 2026):** the agent is read from the configured field, else `emp_phone` / `empPhone` / `agent_phone` / `agentPhone` / `agent_number` / `agentNumber` (junk values and SIP prefixes cleaned); matched in any number format (E.164 for the workspace's country) against Agents-table ids, Agents-table phones, then active users' profile phones — ambiguous or inactive is no match; else (inbound) the caller's lead owner by the routing rule (shared `callerLeadOwner`); else nobody. The dialler's agent always wins; a lead-owner guess never replaces it; the call's activity follows the attributed agent (activity `createdBy` added to system changes). `metadata.agentSource` = `dialler` / `lead-owner`. The oldest user is only the placeholder author, never the agent. The Test tab uses the same attribution | deployed | `sha-f771274` (22 Dec 2026); old calls corrected 22 Dec (C3: 4 UNext calls → Nikhil Behera, owner decision) (`scripts/telephony-mcube-agent-smoke.ts` 19 checks with MCUBE's exact payloads; `tests/telephony-agent-attribution.test.ts`; telephony smokes pass) |
| **Call center, compact (23–24 Dec 2026):** one line per call, callback and agent; ten at a time with Previous and Next; agents who are online first; empty parts are one sentence (2.0 → 1.3 screens). Call campaign and outcome windows are two-column with the shared pick lists; the bot-dialled note on a call campaign shows again | locally tested | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status) |
| **Phone system and calling settings rebuilt (24 Dec 2026):** Phone system in tabs (Provider, Numbers & agents, Call updates, Agent panel & popup, Teams, Compliance & queues, Test, Recent call logs) with Save and an "Unsaved changes" note in the header; do-not-call list as a table with an Add number window; Call outcomes with groups on the left and outcomes on the right. **Fixed by the release review:** the Disposition window could not be closed once a field had a value (it opened outside the app's dialog provider); it now asks "Discard?" and closes | locally tested | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status), [DESIGN_SYSTEM](../DESIGN_SYSTEM.md) |

## Pending

- **After the attribution fix is released: old-calls report, then fix with the owner's yes** (owner 22 Dec). Read-only report — calls whose agent is the workspace's oldest user with no dialler agent and no attribution (not click-to-call, manual, Plivo or voice bot), grouped by what they would become (inbound from a lead → its unique active owner; else "no agent"): the query is kept in the LEDGER entry of 22 Dec ("call attribution fix"). The one-off correction (agent + activity owner + an audit note) is written only after the owner approves the numbers.

- Owner browser checks: click-to-call confirmation, hidden numbers, phone settings screen, the T19 block in Call updates, inbound popup at 390 px light/dark, masked headers survive save/test call, rotate shows the secret once, Reveal writes an audit row, non-admins get 403 (phase-a HANDOFF; G5 telephony report; P2 ledger 16 Dec).
- Recording fetch not yet tried against a real MCube recording link (P2 ledger 16 Dec).
- Creating a lead from a hidden-number popup: the popup links the call after creating the lead, and `linkCallLogToLead` fills an empty lead phone from the call (SYSTEM action) — production accepted (`05c5c97`, 22 Dec) 21 Dec; a live check with a hidden-number user is owed after deploy.
- Exports/reports rely on existing field masking for hidden numbers (P2 ledger 16 Dec).
- Custom diallers store only `httpStatus` on the call log, not the reply body — product note, owner offered, not decided (P1 ledger 15 Dec).
- Telephony review parked minors: M4 (UX only), M7 (correlation; guide advises echoing `{{call.id}}`), M14 (signed endpoint trusts body `leadId`, tenant-signed), M15 (guide wording), M16 (extra smoke coverage); T10: no admin notification on final outcome-push failure (phase-a ledger 13 Dec).
- Phase A messaging/phone parked minors (status unverified): M-10 inbound phone lookups can't use an index (`regexp_replace`); M-11 inbound popup context is tenant-wide (no OWN/TEAM scope); M-12 a disposition's `leadId`/`opportunityId` from the request overrides the call's own (final-review/messaging-phone.md).
- More Indian providers: MH-8 Exotel plus one of Knowlarity, Ozonetel or MCube native with everything Plivo gets (phase C) (product readiness audit §7.1).
- UI: phone list cards view-only and phone Call button skipping click-to-call logging (UX-66/UX-12), lead bottom-bar Call using a `tel:` anchor (U10), manual call-outcome logging policy (UX-11/U11) — re-check after 16 Dec changes (UI review 14 Dec, UI-06).
- Call-recording disclosure (phase B B4-7, decision D10 A: mandatory recording notice, 90-day default retention) — not built; see [security-secrets.md](security-secrets.md) and BACKLOG phase B.
- AI summaries of human calls (transcription pipeline exists, `TelephonyCallLog.transcript` waiting) — good-to-have (audit §6, §7.3).
- Power/progressive dialler for call campaigns (audit §7.3).
- Run the curl IP check from the phase A plan before any customer enables the sign-in IP allowlist (phase-a HANDOFF §5) — see [access-permissions.md](access-permissions.md).

## Known issues / risks

- Call-update and routing-lookup URLs are secrets; a leaked URL allows forged call updates until rotated (rotate in Call updates → Get a new URL, which changes both).
- Recordings are retained per the workspace's retention setting; blank means kept (check per workspace).

## Where the code is

`src/lib/server/telephony-*.ts`, `plivo.ts`, `dispositions.ts`, `disposition-admin.ts`, `call-center.ts`, `call-queues.ts`, `call-campaigns.ts`, `call-scripts.ts`, `call-recordings.ts`, `call-log-access.ts`, `inbound-caller-context.ts`, `agent-availability.ts`, `phone-tokens.ts`, `safe-fetch.ts`; UI `src/app/dashboard/settings/integrations/phone-system/`, `src/app/dashboard/call-center/`, `src/components/telephony/`, `src/components/detail-shell/`; API `src/app/api/integrations/telephony/`, `src/app/api/telephony/`, `src/app/api/disposition-*`. Migrations 0140, 0164, 0168, 0206. Smokes `scripts/telephony-custom-connector-smoke.ts`, `scripts/plivo-smoke.ts`, `scripts/call-disposition-smoke.ts`, `scripts/call-queue-access-smoke.ts`.

## Setup reference (condensed from the archived guides)

- **Plivo:** enable Telephony for the tenant; `APP_DOMAIN` must be the bare public host (Compose builds `APP_URL=https://${APP_DOMAIN}` for web, worker and voice-bot); Plivo signs callbacks over the exact URL, so use the Answer and Hangup URLs shown in CRM settings (POST) in one XML Application per workspace; assign every workspace/team number to that Application; turn on Plivo "HTTP Auth on recordings" if recording. Indian numbers need Plivo KYC. Status mapping: completed / no-answer (incl. "agent not reached", "caller hung up") / busy / failed. Full guide: `docs-archive/crm-repo/docs/PLIVO_CONNECTOR_SETUP.md`.
- **Custom connector:** provider card (method, URL, headers, body template with merge tokens), Numbers & agents mapping, call-update secret URL + field names + status words, inbound routing lookup URL, outcome push body (default body uses existing tokens; `{{disposition}}` does not exist), agent panel https URL. Samples and curl: `docs-archive/crm-repo/docs/TELEPHONY_CUSTOM_CONNECTOR.md`.

## Older sources

`TELEPHONY_CUSTOM_CONNECTOR.md`, `PLIVO_CONNECTOR_SETUP.md`, `phase-a/t-telephony.md`, `phase-a/work-log/telephony-findings.md`, `mcube-research.md`, `final-review/telephony-review.md`, `reports/T*-report.md`, `FIX-telephony-minors-report.md`, `communications-phase-0/reports/G5_TELEPHONY_REVEAL_REPORT.md`, `communications-p2/LEDGER.md` (16–21 Dec entries), `UI_UX_ROUND_2_PLAN.md` §9.7.
