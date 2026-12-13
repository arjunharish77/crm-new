# Phase A — Section T: Telephony (custom HTTP connector, call updates, dead settings made real)

> Written 2026-12-08. Migrations **0164** and **0168** (0165–0167 belong to the Communications P0 work) (the latest applied migration is 0163). Line numbers were read on 2026-12-08 while the A7 agents were editing `src/lib/server/crm.ts`, so crm.ts line numbers **will** drift: locate code by function name.

## Goal

Make the Phone system settings honest and complete. An admin chooses **Plivo** or **Custom (HTTP) connector**, sees only that provider's fields, and every setting on the page does something. The custom connector is flexible enough to set up MCube, Exotel and similar Indian diallers through it, with no provider-specific code: GET or POST, query or header auth, JSON or form body, national 10-digit numbers. Providers send call updates to a per-workspace secret URL, with field names mapped in settings. Inbound popups reach a real person. Teams can have their own numbers.

## Owner decisions (binding)

1. **No MCube connector now.** The custom connector must cover MCube/Exotel-style APIs: GET or POST; auth in the query or in a header; JSON, form or query fields; national 10-digit numbers.
2. **Every dead setting works:** disposition push to the provider; agent panel (embedded web softphone, https only, microphone/autoplay, title, size) with CSP `frame-src` for that host; team-based assignment; popup options (enable popup, hide close, external popup URL); call status mapping (provider words such as ANSWER, NOANSWER, COMPLETED, BUSY → CRM statuses, case-insensitively).
3. **Call updates from providers:** each workspace gets its own secret call-update URL with an unguessable token in the path, built like A4-5's per-connector messaging webhook. It accepts JSON, form-encoded and GET query. Field names are mapped in settings (provider field → CRM field: CRM call id echo, provider call id, direction, from, to, status, duration, recording URL, agent id/extension, started, ended). The existing HMAC-signed JSON endpoint keeps working.
4. **Inbound with no agent mapping:** the popup goes to the matched lead's owner (caller number → lead), else to the members of the default call-queue team, else to the workspace admins.
5. **Layout: provider first, then tabs.** Top: Plivo or Custom (HTTP) connector; only that provider's fields show. Below, tabs: Numbers & agents · Call updates · Agent panel & popup · Teams · Compliance & queues · Test. This replaces the 13-item dropdown.
6. **Teams have their own numbers and routing:** a team can have its own caller ID (outbound) and its own incoming number. A rep's calls use their team's caller ID. Calls to a team's number ring and pop up for that team first.

## Coordinator rulings (binding)

- **Merge fields** for the click-to-call URL, headers, body and the disposition push: lead, agent and owner phone in all 7 formats; agent name, id and extension (from the user-agent mapping); caller ID (team-aware, all 7 formats); lead email, status, owner name; opportunity title, stage, amount (when called from an opportunity); lead and opportunity custom fields, including custom phone fields in all formats; the CRM call log id (the row is written **before** the provider request so the provider can echo it); the callback URL (the workspace's secret call-update URL); tenantId. Both `{{token}}` and the existing `@alias` styles. Fix `lead.id` being empty when the call starts from an opportunity.
- **Correlation:** read the provider's call id from the click-to-call response by a configurable JSON path/key and store it. Match a call update by the echoed CRM call id, else by the provider call id.
- **Inbound phone → lead matching** for the custom connector, the same as Plivo.
- **Status normalisation:** case-insensitive, then the mapping.
- **Agent phone** for the custom connector uses the user-agent mapping, as Plivo does. An empty string falls back.
- **User-agent mapping** becomes a table editor (user, phone, agent id/extension), one shape for Plivo and custom.
- **Editors** for request headers (key/value, values stay encrypted via `telephony-secrets.ts`) and request type (JSON / form / query). Save-time validation: https URL, valid JSON template, E.164-normalised numbers for custom too.
- **Sample bodies** with copy buttons and a curl example for: telephony call updates (signed JSON, secret URL JSON, secret URL form); webhook subscriptions (one sample per event type, built by the same code that builds real deliveries); the automation webhook step. Fix the subscription phone-format drift: **E164** everywhere.
- **Test tab:** preview of the exact request built from the **unsaved** settings; "Place a test call" with explicit confirmation (really dials); a call-update simulator that runs a sample payload through the real parsing/mapping path and shows the result.
- **Docs:** new `docs/TELEPHONY_CUSTOM_CONNECTOR.md`; remove the exotel/twilio search keywords from `settings-pages.ts`.
- **Keep:** Plivo fully working (it shares Numbers & agents, Teams, Compliance & queues and Test; its webhooks are unchanged); `safeOutboundFetch` for every provider call; the compliance gate (DND, opt-out, quiet hours, A4-8); rep-facing click-to-call responses without secrets (A6-3a); the active-call tracker (`callLogId` in the response, P12); call-log access rules (P11); A7 activity sources on every write (telephony writes carry a TELEPHONY source).

## Current state (verified 2026-12-08)

| Area | What the code does today | Where |
|---|---|---|
| Provider model | `config.provider === "plivo"` or anything else ("universal": a free-text name typed into "Provider / Instance"). No provider list. | `section-phone-system.tsx:76-78,112-118`; `crm.ts` `saveTelephonySettingsForTenant` |
| Settings UI | One `<select>` with 13 sections (`section-phone-system.tsx:37-53`). The Plivo/universal choice is hidden inside "Plivo native connector". Inbound/caller ID/default agent fields appear twice (Plivo block and "Virtual Numbers"). Phone-output selects show for every non-Plivo section. | `section-phone-system.tsx` |
| Dead settings | No server code reads `clickToCallMode`, `callDispositionUrl`/`Template`, `agentPanel*`, `enableTeamAssignment`, `enableAgentPopup`, `hideAgentPopupClose`, `useExternalAgentPopupUrl`, `callStatusMappings`. | `use-integrations-settings.tsx:97-123` (defaults only) |
| Missing editors | `clickToCallHeaders` and `clickToCallRequestType` are used by the server (`buildClickToCallPayloadForTenant`) but have no editor. | `crm.ts` `buildClickToCallPayloadForTenant` |
| User-agent mapping | A JSON textarea that re-renders from parsed state, so typing invalid JSON in the middle of an edit is lost (`section-phone-system.tsx:361-367`). Plivo reads `{ userId, phoneNumber }` (`plivo.ts:163-168`); the webhook reads `{ userId, agentId \| extension }` (`telephony-webhook.ts:257-269`). | |
| Click-to-call (universal) | Tokens: lead/agent/owner phone ×7, `lead.name`, `lead.id`, `agent.email` only. `lead.id` is `leadId ?? ""`, so it is empty when called from an opportunity. Agent phone is `user.phone ?? defaultAgentNumber` and ignores the mapping. The call log row is written **after** the request with `callId: manual-<uuid>`, and the provider's call id is never read from the response, so a later webhook creates a **second** row. | `crm.ts` `buildClickToCallPayloadForTenant` |
| Inbound webhook | `POST /api/integrations/telephony/webhook`: JSON only, `tenantId` in the body, HMAC of `timestamp.rawBody`. No phone → lead matching. Status stored as sent. Popup goes to the mapped agent, else the **oldest user** of the workspace. | `webhook/route.ts`, `telephony-webhook.ts` `resolveCallEventActor`, `handleNewInboundCall` |
| Popup | Rendered by `InboundCallPopupProvider` from an `INBOUND_CALL` notification; always has a close button; no external URL. | `inbound-call-popup-provider.tsx` |
| Agent panel | Not rendered anywhere. CSP is `frame-src 'self'` (`next.config.ts:31`), and Caddy **overwrites** the CSP for app pages with one that has no `frame-src` at all (`deploy/vps/caddy/Caddyfile:41-45`). `Permissions-Policy: microphone=(self)` (`next.config.ts:58`). | |
| Test tool | "Generate Payload" copies the server's dry-run payload to the clipboard. It uses the **saved** settings, never sends, shows nothing. | `use-integrations-settings.tsx:655-666` |
| Samples | None for telephony, webhook subscriptions or the automation webhook step. | |
| Subscription phone format | Delivery default is E164 (`webhook-outbox.ts:163`; column default E164 since `0149`), but `createWebhookSubscriptionForTenant` inserts `input.phoneFormat ?? "DASHED"` (`crm.ts`, search `input.phoneFormat ?? "DASHED"`) and the UI shows `wh.phoneFormat ?? "DASHED"` (`section-webhooks.tsx:46`). | |
| Docs / search | Only `docs/PLIVO_CONNECTOR_SETUP.md`. Settings search lists `exotel`, `twilio` (`settings-pages.ts:74`). | |

## Design overview

- **One typed config model**, client-safe, in `src/lib/telephony-config.ts`: provider kind (`plivo` | `custom`), CRM call statuses, status mappings, user-agent mappings, call-update field map, team numbers, request type. Readers normalise legacy shapes, so **no SQL data migration of the JSON config** is needed: a workspace with `provider: "exotel"` reads as `custom` with `customProviderName: "exotel"`.
- **crm.ts is touched once** (T2): the telephony settings functions and click-to-call move to `src/lib/server/telephony-settings.ts` and `src/lib/server/telephony-click-to-call.ts`; crm.ts keeps re-exports so every existing import keeps working. Later tasks edit the new files, not crm.ts (except T16's one-word default fix).
- **One request builder** (`src/lib/server/telephony-request.ts`) serves click-to-call, the disposition push and the Test-tab preview, so the preview is the request.
- **One call-update pipeline** (`src/lib/server/telephony-call-updates.ts`): parse (JSON, form, query) → map fields → normalise (status mapping, E.164, direction, duration, times) → correlate (echoed CRM call id → provider call id → legacy `(provider, callId)` → new) → `recordTelephonyCallEvent`. The secret URL, the signed JSON endpoint and the Test-tab simulator all use it.
- **One transport seam** (`src/lib/server/telephony-transport.ts`): every custom-connector request goes through `sendTelephonyRequest`, which is `safeOutboundFetch` in production. Tests and the real-DB smoke swap it with `setTelephonyTransportForTests`, which throws when `NODE_ENV === "production"`. The SSRF guard refuses local servers, so the smoke can't use a local HTTP server through the real guard; it uses the seam instead, and a unit test proves the default is `safeOutboundFetch`.
- **Routing** (`src/lib/server/telephony-routing.ts`): who a rep's call shows as (team caller ID), and who gets an inbound popup (mapped agent → team of the dialled number → lead owner → default queue team → admins).

## Migrations

| File | Task | What |
|---|---|---|
| `migrations/0164_telephony_call_updates.sql` | T1 | `IntegrationSetting."webhookToken"` (text, set for TELEPHONY rows: 64 hex chars from two `gen_random_uuid()`), backfilled for existing TELEPHONY rows. `TelephonyCallLog."providerCallId"` (text) + partial index `("tenantId", "providerCallId") where "providerCallId" is not null`. |
| `migrations/0168_telephony_disposition_push.sql` | T10 | Widens `WebhookOutbox_destination_check` so a row with `"eventType" = 'TELEPHONY_DISPOSITION'` needs neither a subscription nor an automation (its destination is read from the workspace's telephony settings at send time). Index on `("tenantId", "eventType")` for that event. |

No other numbers are used. Apply with `npm run db:migrate:local`.

## Security notes

- **Secret call-update URL:** `/api/integrations/telephony/webhook/u/<settingId>/<token>`. The token has 256 bits (`randomBytes(32).toString("hex")` when created in code; two `gen_random_uuid()` = 244 random bits for the backfill, the same as A4-5). The setting is loaded by id (`queryOneAsSystem`, pre-tenant), then the token is compared with `timingSafeEqual` after a length check. Every refusal (unknown id, wrong token, inactive, wrong provider, module off) is the same **404**, so the endpoint confirms nothing. Rotation (`POST /api/integrations/telephony/call-update-token/rotate`) replaces the token immediately (no grace window: the admin pastes the new URL; this matches A4-5) and is audit-logged. The token is never written to logs: the route logs only the setting id. The path is under `/api/integrations/telephony/webhook/`, which `src/proxy.ts` already exempts from the Fetch-Metadata CSRF check. Body capped at 64 KB; 600 requests per minute per setting (`checkRateLimit`, 429 beyond).
- **Signed JSON endpoint:** unchanged auth (`verifyTelephonyWebhookRequest`, 5-minute replay window, constant-time compare, 24 h rotation grace).
- **SSRF:** click-to-call, the disposition push and the Test-tab "Place a test call" all go through `sendTelephonyRequest` → `safeOutboundFetch` (guard immediately before the call, pinned DNS, no redirects, timeout, capped response). Save-time validation also requires `https:` (after replacing tokens with sample values) and runs `assertSafeOutboundUrl` on the host so an internal address is refused at save, not only at call time. The Test-tab **preview** never sends anything.
- **Disposition push:** delivered by the webhook outbox worker through the same transport. The outbox row stores only the disposition id; the URL, headers (decrypted at send time) and body are rebuilt from the current settings, so **no secrets are copied into `WebhookOutbox`**. A 3xx is a failure (no redirects). The response body is not stored beyond 500 characters for the admin's delivery log.
- **Agent panel iframe:** the app's own CSP stays `frame-src 'self'`. The panel is loaded through a same-origin wrapper document, `GET /api/integrations/telephony/agent-panel/frame`, which sends its own per-request headers: `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-src <panel origin>; frame-ancestors 'self'`, `Permissions-Policy: microphone=(self "<panel origin>"), autoplay=(self "<panel origin>")`, `X-Frame-Options: SAMEORIGIN`, `Cache-Control: no-store`. Only an `https:` origin that passes `assertSafeOutboundUrl` at save is ever emitted, and it is emitted as a parsed `URL.origin` (no path, no quotes, no spaces), so a configured value can't inject CSP directives. `next.config.ts` and the Caddyfile exclude exactly this one path from the global header rules (Caddy currently **replaces** the app CSP, which would otherwise wipe the wrapper's `frame-src`). The wrapper's iframe gets `sandbox="allow-scripts allow-same-origin allow-forms allow-popups"` and `referrerpolicy="no-referrer"`.
- **Secrets at rest:** click-to-call header values, disposition header values and the connector API key are sealed with `sealSecret` (`telephony-secrets.ts`); `hasPlaintextTelephonySecrets`/`sealTelephonySecrets` cover the new fields so the existing at-rest backfill handles them. The admin GET returns header values in clear (as today) but the API key only as `hasConnectorApiKey: true`.
- **Rep responses (A6-3a):** click-to-call responses for reps still carry only `success`, `executed`, `blocked`, `blockReason`, `callLogId`; the request, URL and raw provider answer stay admin-only, and the API key is masked even in the admin preview.
- **Popup external URL:** `https:` only, built server-side with URL-escaped tokens, opened with `rel="noopener noreferrer"`.

## Task order and dependencies

```
A7 (crm.ts) ──► T2 ──► T3 ──► T5 ──► T9
T1 ──────────► T3, T4, T6
T3 ──► T4 (Step 3) ──► T5, T10, T15
T6 ──► T7, T8, T10, T15
T5 ──► T10
T8 ──► T9 ──► T11
T3 ──► T11, T12
T12 ──► T13 ──► T14 ──► T15
T8, T9, T11 ──► T14
T16 (after A7; independent otherwise)
T17 after T1–T16;  T18 last
```

Recommended serial order: **T1 → T2 → T3 → T4 → T5 → T6 → T7 → T8 → T9 → T10 → T11 → T12 → T13 → T14 → T15 → T16 → T17 → T18**. While A7 is still editing crm.ts, T1 and T4 Steps 1–2 (the new `telephony-request.ts` and token help) can be done; T4 Step 3 needs T3. T16 can run any time except its one crm.ts line, which waits for A7.

**Effort:** about 9 developer-days.

**Task list**
- T1 Migration 0164 + the client-safe telephony config model (S)
- T2 Move telephony settings and click-to-call out of crm.ts, behaviour unchanged (S)
- T3 Settings save: provider kinds, validation, encrypted headers and API key, E.164, call-update token, URL and rotate (M)
- T4 Merge tokens and the provider request builder (JSON / form / query, `{{}}` and `@alias`) (M)
- T5 Click-to-call through the custom connector: log first, transport seam, provider call id, agent mapping, `lead.id` fix (M)
- T6 Call-update pipeline: parse, map, normalise, correlate; the signed endpoint uses it (L)
- T7 The secret call-update URL route (S)
- T8 Inbound popup recipients and popup options (server and popup) (M)
- T9 Team numbers: team caller ID outbound, team-first inbound (custom and Plivo) (M)
- T10 Migration 0168 + disposition push through the webhook outbox (M)
- T11 Agent panel: wrapper frame route, headers, dock (M)
- T12 Settings UI: provider picker, tabs shell, Numbers & agents (mapping table), Compliance & queues (M)
- T13 Settings UI: custom request editor, Call updates tab (URL, field mapping, status mapping, samples) (L)
- T14 Settings UI: Agent panel & popup tab, Teams tab (M)
- T15 Test tab: preview from unsaved settings, place a test call, call-update simulator (M)
- T16 Sample payloads for webhook subscriptions and the automation webhook step; E164 default (M)
- T17 Docs: `TELEPHONY_CUSTOM_CONNECTOR.md`, Plivo doc update, search keywords (S)
- T18 Real-database smoke for the section (M)

## File overlap (for scheduling)

| File | Tasks |
|---|---|
| `src/lib/server/crm.ts` | **T2** (move + re-exports), **T16** (one default). Both run **after A7**. No other task edits crm.ts. |
| `src/lib/server/telephony-settings.ts` (new in T2) | T2, T3, T9, T11 |
| `src/lib/server/telephony-click-to-call.ts` (new in T2) | T2, T5, T9, T15 |
| `src/lib/server/telephony-webhook.ts` | T6, T8 |
| `src/lib/server/plivo.ts`, `plivo/[tenantId]/[action]/route.ts` | T6 (lead match helper), T9 |
| `src/lib/server/telephony-secrets.ts` | T3, T10 |
| `src/lib/server/webhook-outbox.ts` | T10, T16 |
| `src/lib/server/dispositions.ts` | T10 |
| `src/app/api/integrations/telephony/route.ts` | T3, T11 |
| `src/app/api/integrations/telephony/webhook/route.ts` | T6 |
| `section-phone-system.tsx` (+ new `phone-system/*.tsx`) | T12, T13, T14, T15 |
| `use-integrations-settings.tsx` | T12, T13, T14, T15 |
| `section-webhooks.tsx`, `step-settings-dialog.tsx` | T16 |
| `src/providers/inbound-call-popup-provider.tsx` | T8 |
| `next.config.ts`, `deploy/vps/caddy/Caddyfile`, `src/components/layout/dashboard-layout.tsx` | T11 |
| `src/lib/phone-token-names.ts`, `phone-token-help.tsx` | T4 |
| `src/lib/settings-pages.ts`, docs | T17 |

The settings UI tasks (T12–T15) are strictly serial. T6 and T8 both edit `telephony-webhook.ts`: run T8 after T6.

---

### Task T1: Migration 0164 + the client-safe telephony config model  (size S)

**Why:** Every later task needs one definition of the provider kinds, CRM call statuses, status mapping, user-agent mapping, call-update fields and team numbers, readable by both server and browser. Legacy config (free-text provider, `{ answered: 'Answered' }` status map, `{ extension }` mappings, `URLENCODED`) must keep working without a JSON data migration. The secret URL needs a token column and correlation needs a provider-call-id column.

**Files:**
- Create: `migrations/0164_telephony_call_updates.sql`
- Create: `src/lib/telephony-config.ts` (client-safe: no server imports)
- Test (create): `tests/telephony-config.test.ts`

**Interfaces:**
- Produces (all from `@/lib/telephony-config`):
  - `TELEPHONY_PROVIDER_KINDS = ["plivo", "custom"] as const`, `type TelephonyProviderKind`
  - `telephonyProviderKind(provider: unknown): TelephonyProviderKind | null` — `"plivo"` (any case) → `"plivo"`; empty → `null` (not set up); anything else → `"custom"`.
  - `CRM_CALL_STATUSES = ["dialing", "ringing", "answered", "completed", "no-answer", "missed", "busy", "failed", "voicemail"] as const`, `type CrmCallStatus`, `CRM_CALL_STATUS_LABELS: Record<CrmCallStatus, string>`
  - `type StatusMapping = { provider: string; crm: CrmCallStatus }`, `DEFAULT_CALL_STATUS_MAPPINGS: StatusMapping[]`
  - `normalizeStatusMappings(raw: unknown): StatusMapping[]`
  - `mapProviderStatus(raw: unknown, mappings: StatusMapping[]): CrmCallStatus | null`
  - `type UserAgentMapping = { userId: string; phoneNumber: string; agentId: string }`, `normalizeUserAgentMappings(raw: unknown): UserAgentMapping[]`
  - `CALL_UPDATE_FIELDS` (`crmCallId`, `providerCallId`, `direction`, `from`, `to`, `status`, `duration`, `recordingUrl`, `agentId`, `startedAt`, `endedAt`), `type CallUpdateField`, `type CallUpdateFieldMap = Record<CallUpdateField, string>`, `DEFAULT_CALL_UPDATE_FIELD_MAP`, `CALL_UPDATE_FIELD_LABELS`, `normalizeCallUpdateFieldMap(raw: unknown): CallUpdateFieldMap`
  - `type TeamTelephony = { teamId: string; callerId: string; inboundNumber: string; agentPanelUrl: string }`, `normalizeTeamTelephony(raw: unknown): TeamTelephony[]`
  - `TELEPHONY_REQUEST_TYPES = ["JSON", "FORM", "QUERY"] as const`, `type TelephonyRequestType`, `telephonyRequestType(raw: unknown): TelephonyRequestType` (`URLENCODED`/`FORM` → `FORM`)
- Consumes: nothing.

- [ ] **Step 1: failing test.** Create `tests/telephony-config.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP, mapProviderStatus, normalizeCallUpdateFieldMap,
  normalizeStatusMappings, normalizeTeamTelephony, normalizeUserAgentMappings, telephonyProviderKind, telephonyRequestType,
} from "@/lib/telephony-config";

describe("telephony config model", () => {
  it("reads the provider kind, treating any old free-text provider as the custom connector", () => {
    expect(telephonyProviderKind("plivo")).toBe("plivo");
    expect(telephonyProviderKind("Plivo")).toBe("plivo");
    expect(telephonyProviderKind("exotel")).toBe("custom");
    expect(telephonyProviderKind("custom")).toBe("custom");
    expect(telephonyProviderKind("")).toBeNull();
    expect(telephonyProviderKind(undefined)).toBeNull();
  });

  it("maps provider status words case-insensitively, after trimming", () => {
    const mappings = normalizeStatusMappings(undefined);
    expect(mappings).toEqual(DEFAULT_CALL_STATUS_MAPPINGS);
    expect(mapProviderStatus("ANSWER", mappings)).toBe("completed");
    expect(mapProviderStatus(" noanswer ", mappings)).toBe("no-answer");
    expect(mapProviderStatus("Busy", mappings)).toBe("busy");
    expect(mapProviderStatus("completed", mappings)).toBe("completed");
    expect(mapProviderStatus("SOMETHING-NEW", mappings)).toBeNull();
    expect(mapProviderStatus("", mappings)).toBeNull();
  });

  it("lets a workspace mapping win over a CRM status of the same name", () => {
    const mappings = normalizeStatusMappings([{ provider: "completed", crm: "missed" }]);
    expect(mapProviderStatus("COMPLETED", mappings)).toBe("missed");
  });

  it("reads the old object form and its display-word values", () => {
    expect(normalizeStatusMappings({ answered: "Answered", missed: "Missed", failed: "Failed" })).toEqual([
      { provider: "answered", crm: "answered" }, { provider: "missed", crm: "missed" }, { provider: "failed", crm: "failed" },
    ]);
  });

  it("drops mapping rows with an unknown CRM status or an empty provider word, and de-duplicates case-insensitively", () => {
    expect(normalizeStatusMappings([{ provider: "X", crm: "nope" }, { provider: "", crm: "busy" }, { provider: "busy", crm: "busy" }, { provider: "BUSY", crm: "failed" }]))
      .toEqual([{ provider: "busy", crm: "busy" }]);
  });

  it("reads both old user-agent mapping shapes into one", () => {
    expect(normalizeUserAgentMappings([
      { userId: "u1", phoneNumber: "+919876543210" },
      { userId: "u2", extension: "201" },
      { userId: "u3", agentId: "A-7", phoneNumber: "" },
      { phoneNumber: "+911111111111" },
      "junk",
    ])).toEqual([
      { userId: "u1", phoneNumber: "+919876543210", agentId: "" },
      { userId: "u2", phoneNumber: "", agentId: "201" },
      { userId: "u3", phoneNumber: "", agentId: "A-7" },
    ]);
  });

  it("fills missing call-update field names with the defaults", () => {
    expect(normalizeCallUpdateFieldMap({ status: "Status", from: " " })).toEqual({ ...DEFAULT_CALL_UPDATE_FIELD_MAP, status: "Status" });
  });

  it("keeps only team rows with a team id", () => {
    expect(normalizeTeamTelephony([{ teamId: "t1", callerId: "+918000000001" }, { callerId: "x" }])).toEqual([
      { teamId: "t1", callerId: "+918000000001", inboundNumber: "", agentPanelUrl: "" },
    ]);
  });

  it("reads the request type, including the old URLENCODED", () => {
    expect(telephonyRequestType("urlencoded")).toBe("FORM");
    expect(telephonyRequestType("QUERY")).toBe("QUERY");
    expect(telephonyRequestType(undefined)).toBe("JSON");
  });
});
```

Run `npx vitest run tests/telephony-config.test.ts` → fails (module missing).

- [ ] **Step 2: implement `src/lib/telephony-config.ts`.** Key code:

```ts
// The phone system settings' shared vocabulary. Client-safe: the settings screen and the server
// read the same shapes, and old saved shapes are read here rather than migrated.
export const TELEPHONY_PROVIDER_KINDS = ["plivo", "custom"] as const;
export type TelephonyProviderKind = (typeof TELEPHONY_PROVIDER_KINDS)[number];

export function telephonyProviderKind(provider: unknown): TelephonyProviderKind | null {
  const value = String(provider ?? "").trim().toLowerCase();
  if (!value) return null;
  return value === "plivo" ? "plivo" : "custom";
}

export const CRM_CALL_STATUSES = ["dialing", "ringing", "answered", "completed", "no-answer", "missed", "busy", "failed", "voicemail"] as const;
export type CrmCallStatus = (typeof CRM_CALL_STATUSES)[number];
const isCrmStatus = (value: string): value is CrmCallStatus => (CRM_CALL_STATUSES as readonly string[]).includes(value);

export type StatusMapping = { provider: string; crm: CrmCallStatus };
// Most diallers send one of these on their hang-up callback; ANSWER there means "was answered".
export const DEFAULT_CALL_STATUS_MAPPINGS: StatusMapping[] = [
  { provider: "answer", crm: "completed" }, { provider: "answered", crm: "completed" }, { provider: "completed", crm: "completed" },
  { provider: "noanswer", crm: "no-answer" }, { provider: "no answer", crm: "no-answer" }, { provider: "no-answer", crm: "no-answer" },
  { provider: "busy", crm: "busy" }, { provider: "failed", crm: "failed" }, { provider: "cancel", crm: "missed" },
  { provider: "missed", crm: "missed" }, { provider: "ringing", crm: "ringing" }, { provider: "initiated", crm: "dialing" },
  { provider: "in-progress", crm: "answered" }, { provider: "voicemail", crm: "voicemail" },
];

const key = (value: unknown) => String(value ?? "").trim().toLowerCase();
// "Answered" (the old screen's display words) → "answered"; spaces/underscores → "-".
const crmStatusFrom = (value: unknown): CrmCallStatus | null => {
  const text = key(value).replace(/[\s_]+/g, "-");
  return isCrmStatus(text) ? text : null;
};

export function normalizeStatusMappings(raw: unknown): StatusMapping[] {
  if (raw === undefined || raw === null) return DEFAULT_CALL_STATUS_MAPPINGS.map((row) => ({ ...row }));
  const rows = Array.isArray(raw) ? raw : typeof raw === "object" ? Object.entries(raw as Record<string, unknown>).map(([provider, crm]) => ({ provider, crm })) : [];
  const seen = new Set<string>();
  const result: StatusMapping[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const provider = key((row as any).provider);
    const crm = crmStatusFrom((row as any).crm);
    if (!provider || !crm || seen.has(provider)) continue;
    seen.add(provider);
    result.push({ provider, crm });
  }
  return result;
}

// The workspace's mapping first; a value that already is a CRM status passes through.
export function mapProviderStatus(raw: unknown, mappings: StatusMapping[]): CrmCallStatus | null {
  const word = key(raw);
  if (!word) return null;
  return mappings.find((row) => row.provider === word)?.crm ?? crmStatusFrom(word);
}
```

`normalizeUserAgentMappings`: keep rows with a non-empty `userId`; `phoneNumber = String(row.phoneNumber ?? "").trim()`; `agentId = String(row.agentId ?? row.extension ?? "").trim()`; drop later duplicates of the same `userId`. `normalizeCallUpdateFieldMap`: start from `DEFAULT_CALL_UPDATE_FIELD_MAP = { crmCallId: "crmCallId", providerCallId: "callId", direction: "direction", from: "from", to: "to", status: "status", duration: "duration", recordingUrl: "recordingUrl", agentId: "agentId", startedAt: "startedAt", endedAt: "endedAt" }` and override with trimmed non-empty strings (max 100 chars). `normalizeTeamTelephony`: rows with a `teamId`, the three strings trimmed. `CRM_CALL_STATUS_LABELS` are sentence case ("No answer", "Voicemail"…). `CALL_UPDATE_FIELD_LABELS` are the labels the Call updates tab shows ("CRM call id (echoed back)", "Provider call id", "Direction", "From number", "To number", "Status", "Duration (seconds or HH:MM:SS)", "Recording URL", "Agent id / extension", "Started at", "Ended at").

- [ ] **Step 3: migration.** Create `migrations/0164_telephony_call_updates.sql`:

```sql
-- A provider's call updates reach one workspace through a secret URL:
-- /api/integrations/telephony/webhook/u/<IntegrationSetting id>/<token>. The token (64 hex chars,
-- two gen_random_uuid() values, as for messaging connectors) lives in its own column so the
-- settings JSON can be saved without ever carrying it. Only TELEPHONY rows get one.
alter table "IntegrationSetting" add column if not exists "webhookToken" text;
update "IntegrationSetting"
   set "webhookToken" = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
 where type = 'TELEPHONY' and "webhookToken" is null;

-- The provider's own id for a call, read from its click-to-call answer or its first update, so a
-- later update finds the CRM's row even when the provider can't echo the CRM call id.
alter table "TelephonyCallLog" add column if not exists "providerCallId" text;
create index if not exists "TelephonyCallLog_tenant_providerCallId_idx"
  on "TelephonyCallLog" ("tenantId", "providerCallId") where "providerCallId" is not null;
```

- [ ] **Step 4: verify.** `npx vitest run tests/telephony-config.test.ts` passes. `npm run db:migrate:local` applies 0164; check with `psql` that `"webhookToken"` is filled for every TELEPHONY row (`select count(*) from "IntegrationSetting" where type='TELEPHONY' and "webhookToken" is null` → 0). `npx tsc --noEmit -p . --incremental false`, `npx eslint src/lib/telephony-config.ts tests/telephony-config.test.ts`.

**Manual check:** none (no UI).

---

### Task T2: Move telephony settings and click-to-call out of crm.ts (behaviour unchanged)  (size S)

**Why:** crm.ts is 2,800+ lines and is being edited by A7. Every telephony task after this one changes the settings save and click-to-call; moving them once means only this task (and T16's one word) conflicts with A7. **Run after the A7 agents have finished with crm.ts.**

**Files:**
- Create: `src/lib/server/telephony-settings.ts` — move `getTelephonySettingsForTenant`, `saveTelephonySettingsForTenant`, `listTelephonyCallLogsForTenant`, `createTelephonyCallLogForTenant`, `getAgentPopupContextForTenant`
- Create: `src/lib/server/telephony-click-to-call.ts` — move `buildClickToCallPayloadForTenant`, `CLICK_TO_CALL_TIMEOUT_MS`, `CLICK_TO_CALL_MAX_RESPONSE_BYTES`
- Modify: `src/lib/server/crm.ts` — delete the moved bodies; add re-exports; drop imports that are now unused (`openClickToCallHeaders`, `sealClickToCallHeaders`, `safeOutboundFetch` if no other user, `recordPhoneTokens`, `PHONE_TOKEN_ALIASES`, `renderTokens`, `escapeToken`, `withAliases`, `TokenEscape` — check each with `/usr/bin/grep` before removing)
- Test (create): `tests/telephony-module-move.test.ts`

**Interfaces:**
- Produces: the same exported names, now defined in the two new modules and re-exported from `@/lib/server/crm`:
  ```ts
  export { getTelephonySettingsForTenant, saveTelephonySettingsForTenant, listTelephonyCallLogsForTenant, createTelephonyCallLogForTenant, getAgentPopupContextForTenant } from "@/lib/server/telephony-settings";
  export { buildClickToCallPayloadForTenant } from "@/lib/server/telephony-click-to-call";
  ```
- Consumes: in the new modules, import helpers from their real homes, not from crm.ts, to avoid an import cycle at module load: `createAuditLog` from `@/lib/repositories/leads-postgres`, `getLeadForTenant` from `@/lib/repositories/leads-postgres`, `getOpportunityForTenant` and `listOpportunitiesForTenant` from `@/lib/repositories/opportunities-postgres`, `ensureSystemActivityType`/`createActivityForTenant` from `@/lib/repositories/activities-postgres` (check that crm.ts's wrappers of these add nothing; if a crm.ts wrapper adds behaviour — e.g. `createActivityForTenant` fires the activity webhook — import it lazily: `const { createActivityForTenant } = await import("@/lib/server/crm")`), `maskFieldsForUser` from `@/lib/server/field-permissions`, `hasIntegrationsAccess` from `@/lib/server/integrations-access`, `asUuidOrNull` (move it to `src/lib/server/uuid.ts` if it's a private crm.ts helper and import it in both).

- [ ] **Step 1: failing test.** Create `tests/telephony-module-move.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import * as crm from "@/lib/server/crm";
import * as settings from "@/lib/server/telephony-settings";
import * as clickToCall from "@/lib/server/telephony-click-to-call";

describe("telephony functions live in their own modules", () => {
  it("crm.ts re-exports the same functions", () => {
    for (const name of ["getTelephonySettingsForTenant", "saveTelephonySettingsForTenant", "listTelephonyCallLogsForTenant", "createTelephonyCallLogForTenant", "getAgentPopupContextForTenant"] as const) {
      expect(crm[name]).toBe(settings[name]);
    }
    expect(crm.buildClickToCallPayloadForTenant).toBe(clickToCall.buildClickToCallPayloadForTenant);
  });
});
```

Fails (modules missing).

- [ ] **Step 2: move the code verbatim.** Cut each function body from crm.ts into the new module unchanged (keep its comments). Do not change any logic in this task. In `telephony-click-to-call.ts`, `getTelephonySettingsForTenant` comes from `./telephony-settings`.

- [ ] **Step 3: verify.** The existing tests are the proof that nothing changed:
  `npx vitest run tests/telephony-module-move.test.ts tests/click-to-call.test.ts tests/telephony-settings-crud.test.ts tests/telephony-module-gate.test.ts tests/telephony-webhook.test.ts tests/plivo-connector.test.ts tests/inbound-call-actions.test.ts tests/telephony-secrets.test.ts` — all pass with **no test edits**. If a test mocks `@/lib/server/crm` to replace one of the moved helpers (e.g. `createAuditLog`) and now misses it, mock the new import path in that test too and say so in the report. Then `npx tsc --noEmit -p . --incremental false`, `npx eslint src/lib/server/crm.ts src/lib/server/telephony-settings.ts src/lib/server/telephony-click-to-call.ts`, full `npx vitest run`, and `npx tsx scripts/plivo-smoke.ts`.

**Manual check:** Settings › Integrations › Phone system loads and saves as before; click-to-call from a lead still works with Plivo (or produces the same dry-run payload).

---

### Task T3: Settings save — provider kinds, validation, encrypted headers and API key, E.164, call-update token and URL  (size M)

**Why:** Saving must refuse what can never work (http URL, broken JSON template, GET with a JSON body, invalid numbers) instead of failing at call time, must keep every secret encrypted, must store one normalised shape, and must give each workspace its secret call-update URL.

**Files:**
- Modify: `src/lib/server/telephony-settings.ts` — `saveTelephonySettingsForTenant`, `getTelephonySettingsForTenant` (also select `"webhookToken"`)
- Modify: `src/lib/server/telephony-secrets.ts` — seal/open `callDispositionHeaders` and `connectorApiKey`; `telephonyConfigForAdmin` hides the API key
- Create: `src/lib/server/telephony-call-update-token.ts` — `callUpdateUrl`, `ensureCallUpdateToken`, `rotateCallUpdateTokenForTenant`
- Modify: `src/app/api/integrations/telephony/route.ts` — return `callUpdateUrl`; map the new error codes
- Create: `src/app/api/integrations/telephony/call-update-token/rotate/route.ts`
- Modify: `tests/telephony-settings-crud.test.ts`, `tests/telephony-secrets.test.ts`
- Test (create): `tests/telephony-settings-validation.test.ts`

**Interfaces:**
- Produces:
  - `saveTelephonySettingsForTenant(user, config)` now stores, for **custom**: `provider: "custom"`, `customProviderName` (≤ 60 chars; an old free-text provider value is moved here), `clickToCallUrl`, `clickToCallMethod` (`GET`|`POST`), `clickToCallRequestType` (`TelephonyRequestType`), `clickToCallTemplate`, `clickToCallHeaders` (sealed), `clickToCallResponseKeyword`, `clickToCallResponseCallIdPath` (≤ 100 chars, e.g. `callid`, `data.call_id`), `connectorApiKeyEncrypted` (sealed; the client sends `connectorApiKey`, blank keeps the saved one), `callDispositionEnabled`, `callDispositionUrl`, `callDispositionMethod`, `callDispositionRequestType`, `callDispositionTemplate`, `callDispositionHeaders` (sealed), `callUpdateFieldMap` (`CallUpdateFieldMap`), `phoneFormat`, `agentPhoneFormat`. For **both** providers: `userAgentMappings` (`UserAgentMapping[]`, phones E.164), `callStatusMappings` (`StatusMapping[]`), `inboundNumber`, `outboundCallerId`, `defaultAgentNumber` (E.164), `enableTeamAssignment`, `teamTelephony` (`TeamTelephony[]`), `enableAgentPopup`, `hideAgentPopupClose`, `useExternalAgentPopupUrl`, `agentPopupUrl`, `agentPanelEnabled`, `agentPanelUrl`, `agentPanelTitle`, `agentPanelWidth`, `agentPanelHeight`, `agentPanelPermissions`, `callingQuietHours`, `recordingRetentionDays`, `defaultCallQueueTeamId`. `clickToCallMode` is **dropped** on save (it never did anything: all calls are server-side).
  - New error codes, each thrown as `new Error(code)`: `TELEPHONY_PROVIDER_INVALID`, `TELEPHONY_URL_HTTPS_REQUIRED`, `TELEPHONY_URL_UNSAFE`, `TELEPHONY_TEMPLATE_INVALID_JSON`, `TELEPHONY_TEMPLATE_INVALID_FIELDS`, `TELEPHONY_GET_NEEDS_QUERY`, `TELEPHONY_HEADER_NAME_INVALID`, `TELEPHONY_PHONE_INVALID:<field label>`, `TELEPHONY_MAPPING_USER_UNKNOWN`, `TELEPHONY_TEAM_UNKNOWN`, `TELEPHONY_TEAM_NUMBER_DUPLICATE`, `TELEPHONY_PANEL_SIZE_INVALID`, `TELEPHONY_CUSTOM_URL_MISSING` (custom + active without a click-to-call URL).
  - `callUpdateUrl(settingId: string, token: string): string` → `${appBaseUrlString()}/api/integrations/telephony/webhook/u/${settingId}/${token}`
  - `ensureCallUpdateToken(settingId: string, tenantId: string): Promise<string>` — sets `randomBytes(32).toString("hex")` when null, returns the token
  - `rotateCallUpdateTokenForTenant(user): Promise<{ callUpdateUrl: string }>` — new token, audit `UPDATE TELEPHONY_CALL_UPDATE_TOKEN { action: "rotate" }`
  - `GET/POST /api/integrations/telephony` responses gain `callUpdateUrl: string | null` (admins only, as today).
  - `POST /api/integrations/telephony/call-update-token/rotate` → `{ callUpdateUrl }`
- Consumes: T1's normalisers; `validateProviderTemplate` from T4 is **not** available yet, so this task adds a private `checkTemplate(template, requestType)` that T4 replaces with the shared builder (T4 Step 3 says so).

- [ ] **Step 1: failing tests.** Create `tests/telephony-settings-validation.test.ts`, following the mocking style of `tests/telephony-settings-crud.test.ts` (mock `@/lib/db/query`, `@/lib/server/module-entitlements`, `@/lib/server/phone` → `getTenantPhoneCountry: async () => "IN"`, `@/lib/server/outbound-request-guard` → `assertSafeOutboundUrl` resolving by default):

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
const guard = vi.hoisted(() => ({ assertSafeOutboundUrl: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/outbound-request-guard", async (orig) => ({ ...(await orig<typeof import("@/lib/server/outbound-request-guard")>()), assertSafeOutboundUrl: guard.assertSafeOutboundUrl }));
vi.mock("@/lib/server/phone", async (orig) => ({ ...(await orig<typeof import("@/lib/server/phone")>()), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/server/module-entitlements", async (orig) => ({ ...(await orig<typeof import("@/lib/server/module-entitlements")>()), assertTenantModule: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/leads-postgres", async (orig) => ({ ...(await orig<typeof import("@/lib/repositories/leads-postgres")>()), createAuditLog: vi.fn(async () => undefined) }));

import { saveTelephonySettingsForTenant } from "@/lib/server/telephony-settings";
import { isEncryptedSecret } from "@/lib/server/secret-encryption";

const admin = { id: "user-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
const base = {
  provider: "custom", isActive: true,
  clickToCallUrl: "https://dialer.example.com/api/outboundcall",
  clickToCallMethod: "POST", clickToCallRequestType: "JSON",
  clickToCallTemplate: '{"exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","refid":"{{call.id}}"}',
};

function primeSave() {
  db.queryOne
    .mockResolvedValueOnce({ id: "setting-1", config: {}, isActive: false, webhookToken: "t".repeat(64) }) // existing row
    .mockImplementationOnce(async (_sql: string, params: unknown[]) => ({ id: "setting-1", type: "TELEPHONY", config: params[0], isActive: true, updatedAt: "now" }));
  db.query.mockResolvedValue([{ id: "u-1" }, { id: "u-2" }]); // users / teams of this workspace
}

describe("telephony settings save validation", () => {
  beforeEach(() => {
    for (const fn of Object.values(db)) fn.mockReset();
    guard.assertSafeOutboundUrl.mockReset().mockResolvedValue(undefined);
  });

  it("stores the custom connector with E.164 numbers and sealed secrets", async () => {
    primeSave();
    const saved = await saveTelephonySettingsForTenant(admin, {
      ...base,
      inboundNumber: "98765 43210", outboundCallerId: "080 2345 6789", defaultAgentNumber: "9123456780",
      clickToCallHeaders: [{ key: "HTTP_AUTHORIZATION", value: "secret-token" }],
      connectorApiKey: "api-key-1",
      userAgentMappings: [{ userId: "u-1", phoneNumber: "9000000001", agentId: "201" }],
      callStatusMappings: [{ provider: "ANSWER", crm: "completed" }],
    });
    const config = (saved as any).config;
    expect(config.provider).toBe("custom");
    expect(config.inboundNumber).toBe("+919876543210");
    expect(config.outboundCallerId).toBe("+918023456789");
    expect(config.defaultAgentNumber).toBe("+919123456780");
    expect(config.userAgentMappings).toEqual([{ userId: "u-1", phoneNumber: "+919000000001", agentId: "201" }]);
    expect(config.callStatusMappings).toEqual([{ provider: "answer", crm: "completed" }]);
    expect(isEncryptedSecret(config.clickToCallHeaders[0].value)).toBe(true);
    expect(isEncryptedSecret(config.connectorApiKeyEncrypted)).toBe(true);
    expect(config).not.toHaveProperty("connectorApiKey");
    expect(config).not.toHaveProperty("clickToCallMode");
  });

  it("moves an old free-text provider name to customProviderName", async () => {
    primeSave();
    const saved = await saveTelephonySettingsForTenant(admin, { ...base, provider: "exotel" });
    expect((saved as any).config).toMatchObject({ provider: "custom", customProviderName: "exotel" });
  });

  it.each([
    [{ clickToCallUrl: "http://dialer.example.com/x" }, "TELEPHONY_URL_HTTPS_REQUIRED"],
    [{ clickToCallTemplate: '{"a": "{{lead.phone}}",}' }, "TELEPHONY_TEMPLATE_INVALID_JSON"],
    [{ clickToCallMethod: "GET", clickToCallRequestType: "JSON" }, "TELEPHONY_GET_NEEDS_QUERY"],
    [{ clickToCallRequestType: "FORM", clickToCallTemplate: "not a form" }, "TELEPHONY_TEMPLATE_INVALID_FIELDS"],
    [{ clickToCallHeaders: [{ key: "Bad Header:", value: "x" }] }, "TELEPHONY_HEADER_NAME_INVALID"],
    [{ inboundNumber: "12" }, "TELEPHONY_PHONE_INVALID:Inbound number"],
    [{ agentPanelUrl: "http://panel.example.com" }, "TELEPHONY_URL_HTTPS_REQUIRED"],
    [{ provider: "custom", clickToCallUrl: "" }, "TELEPHONY_CUSTOM_URL_MISSING"],
  ])("refuses %o with %s", async (patch, code) => {
    primeSave();
    await expect(saveTelephonySettingsForTenant(admin, { ...base, ...patch })).rejects.toThrow(code);
  });

  it("refuses a dialler host that resolves to an internal address", async () => {
    primeSave();
    guard.assertSafeOutboundUrl.mockRejectedValueOnce(new Error("disallowed"));
    await expect(saveTelephonySettingsForTenant(admin, base)).rejects.toThrow("TELEPHONY_URL_UNSAFE");
  });

  it("accepts a GET query template with national numbers and the API key token", async () => {
    primeSave();
    await expect(saveTelephonySettingsForTenant(admin, {
      ...base, clickToCallMethod: "GET", clickToCallRequestType: "QUERY",
      clickToCallUrl: "https://mcube.vmc.in/api/outboundcall",
      clickToCallTemplate: '{"apikey":"{{connector.apiKey}}","exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","url":"1","refid":"{{call.id}}"}',
    })).resolves.toBeTruthy();
  });

  it("refuses a mapping for a user who is not in this workspace", async () => {
    primeSave();
    db.query.mockReset().mockResolvedValue([{ id: "u-1" }]);
    await expect(saveTelephonySettingsForTenant(admin, { ...base, userAgentMappings: [{ userId: "u-9", phoneNumber: "", agentId: "1" }] }))
      .rejects.toThrow("TELEPHONY_MAPPING_USER_UNKNOWN");
  });

  it("refuses the same number on two teams", async () => {
    primeSave();
    await expect(saveTelephonySettingsForTenant(admin, { ...base, enableTeamAssignment: true, teamTelephony: [
      { teamId: "u-1", callerId: "9000000011", inboundNumber: "", agentPanelUrl: "" },
      { teamId: "u-2", callerId: "", inboundNumber: "+919000000011", agentPanelUrl: "" },
    ] })).rejects.toThrow("TELEPHONY_TEAM_NUMBER_DUPLICATE");
  });
});
```

Add to `tests/telephony-secrets.test.ts`: `sealTelephonySecrets` seals plain `callDispositionHeaders[].value` and a plain `connectorApiKeyEncrypted`; `hasPlaintextTelephonySecrets` reports them; `telephonyConfigForAdmin` returns `callDispositionHeaders` opened, **omits** `connectorApiKeyEncrypted` and adds `hasConnectorApiKey: true`.

- [ ] **Step 2: implement.** In `saveTelephonySettingsForTenant`, after the existing Plivo branch (keep it as is), add a shared normalisation that runs for both kinds:

```ts
const kind = telephonyProviderKind(safeConfig.provider);
if (!kind) { if (config.isActive) throw new Error("TELEPHONY_PROVIDER_INVALID"); }
if (kind === "custom") {
  const previous = String(safeConfig.provider ?? "").trim();
  safeConfig.customProviderName = String(safeConfig.customProviderName ?? (previous.toLowerCase() === "custom" ? "" : previous)).trim().slice(0, 60);
  safeConfig.provider = "custom";
}
const country = await getTenantPhoneCountry(user.tenantId);
const e164 = (value: unknown, label: string) => {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const normalized = phoneKey(text, country);
  if (!normalized) throw new Error(`TELEPHONY_PHONE_INVALID:${label}`);
  return normalized;
};
if (kind === "custom") for (const [field, label] of [["inboundNumber", "Inbound number"], ["outboundCallerId", "Caller ID"], ["defaultAgentNumber", "Default agent phone"]] as const) safeConfig[field] = e164(safeConfig[field], label);
safeConfig.userAgentMappings = normalizeUserAgentMappings(safeConfig.userAgentMappings).map((row) => ({ ...row, phoneNumber: e164(row.phoneNumber, "Agent phone") }));
await assertUsersInTenant(user.tenantId!, safeConfig.userAgentMappings.map((row) => row.userId)); // TELEPHONY_MAPPING_USER_UNKNOWN
safeConfig.callStatusMappings = normalizeStatusMappings(safeConfig.callStatusMappings);
safeConfig.callUpdateFieldMap = normalizeCallUpdateFieldMap(safeConfig.callUpdateFieldMap);
safeConfig.teamTelephony = normalizeTeamTelephony(safeConfig.teamTelephony).map((row) => ({ ...row, callerId: e164(row.callerId, "Team caller ID"), inboundNumber: e164(row.inboundNumber, "Team number") }));
await assertTeamsInTenant(user.tenantId!, safeConfig.teamTelephony.map((row) => row.teamId)); // TELEPHONY_TEAM_UNKNOWN
assertUniqueNumbers([safeConfig.inboundNumber, ...safeConfig.teamTelephony.flatMap((row) => [row.callerId, row.inboundNumber])]); // TELEPHONY_TEAM_NUMBER_DUPLICATE (a team caller ID may equal the workspace caller ID; two teams may not share a number)
for (const field of ["agentPanelUrl", "agentPopupUrl"] as const) if (String(safeConfig[field] ?? "").trim()) await assertHttpsUrl(safeConfig[field]);
for (const row of safeConfig.teamTelephony) if (row.agentPanelUrl) await assertHttpsUrl(row.agentPanelUrl);
assertPanelSize(safeConfig.agentPanelWidth, safeConfig.agentPanelHeight); // whole pixels 240–1600, else TELEPHONY_PANEL_SIZE_INVALID
delete safeConfig.clickToCallMode;
if (kind === "custom") {
  const method = String(safeConfig.clickToCallMethod ?? "POST").toUpperCase() === "GET" ? "GET" : "POST";
  const requestType = telephonyRequestType(safeConfig.clickToCallRequestType);
  if (method === "GET" && requestType !== "QUERY") throw new Error("TELEPHONY_GET_NEEDS_QUERY");
  if (config.isActive && !String(safeConfig.clickToCallUrl ?? "").trim()) throw new Error("TELEPHONY_CUSTOM_URL_MISSING");
  if (String(safeConfig.clickToCallUrl ?? "").trim()) await assertHttpsUrl(safeConfig.clickToCallUrl);
  checkTemplate(safeConfig.clickToCallTemplate, requestType);
  checkHeaderNames(safeConfig.clickToCallHeaders); // RFC 7230 token: /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
  Object.assign(safeConfig, { clickToCallMethod: method, clickToCallRequestType: requestType });
  // the disposition request gets the same three checks when callDispositionEnabled
}
```

`assertHttpsUrl(template)`: replace every `{{…}}` and `@Word` token with `x` (digits for phone-looking tokens are not needed: hosts are rarely templated), parse with `new URL()`, require `protocol === "https:"` (`TELEPHONY_URL_HTTPS_REQUIRED`), then `await assertSafeOutboundUrl(url)` and map any rejection to `TELEPHONY_URL_UNSAFE`. `checkTemplate`: JSON → render tokens with sample values and `JSON.parse` (`TELEPHONY_TEMPLATE_INVALID_JSON`); FORM/QUERY → either a JSON object whose values are strings/numbers, or `a=b&c=d` text (`TELEPHONY_TEMPLATE_INVALID_FIELDS`). Empty template is allowed (the default body is used).

Secrets: the client sends `connectorApiKey` (plain); `connectorApiKeyEncrypted = connectorApiKey.trim() ? sealSecret(...) : existing.config.connectorApiKeyEncrypted ?? null`; strip `connectorApiKey`, `hasConnectorApiKey` and any client-sent `connectorApiKeyEncrypted` like the Plivo token today. Seal `callDispositionHeaders` with `sealClickToCallHeaders` (rename the helper's doc comment: it seals any `[{ key, value }]` header list).

Token: after the row is written, `await ensureCallUpdateToken(data.id, user.tenantId!)`. `getTelephonySettingsForTenant` selects `"webhookToken"` but `publicTelephonySettings` (route) never returns it raw: it returns `callUpdateUrl: row.webhookToken ? callUpdateUrl(row.id, row.webhookToken) : null` and deletes `webhookToken` from the object.

Route error messages (add to the map in `route.ts`, keep the Plivo ones):

```ts
const TELEPHONY_SETTING_ERRORS: Record<string, string> = {
  TELEPHONY_PROVIDER_INVALID: "Choose Plivo or Custom (HTTP) connector before turning the phone system on.",
  TELEPHONY_URL_HTTPS_REQUIRED: "Web addresses must start with https://.",
  TELEPHONY_URL_UNSAFE: "That web address points to a private or internal network, which isn't allowed.",
  TELEPHONY_TEMPLATE_INVALID_JSON: "The request body isn't valid JSON. Check quotes and commas; tokens can stay as they are.",
  TELEPHONY_TEMPLATE_INVALID_FIELDS: "Form and query fields must be a JSON object of names and values, or name=value pairs joined with &.",
  TELEPHONY_GET_NEEDS_QUERY: "A GET request sends its fields in the web address. Set Request type to Query, or use POST.",
  TELEPHONY_HEADER_NAME_INVALID: "A header name can use letters, digits and - only.",
  TELEPHONY_MAPPING_USER_UNKNOWN: "An agent row names a user who isn't in this workspace. Remove the row or pick a user.",
  TELEPHONY_TEAM_UNKNOWN: "A team row names a team that no longer exists.",
  TELEPHONY_TEAM_NUMBER_DUPLICATE: "Each team needs its own numbers; the same number is on two teams.",
  TELEPHONY_PANEL_SIZE_INVALID: "Panel width and height must be whole pixels from 240 to 1600.",
  TELEPHONY_CUSTOM_URL_MISSING: "Enter the click-to-call URL before turning the custom connector on.",
};
// TELEPHONY_PHONE_INVALID:<label> → `${label} isn't a valid phone number. Use a 10-digit number or the full number with its country code.`
```

Rotate route mirrors `webhook-secret/rotate/route.ts` (same `hasTelephonyAdminAccess` check, POST only, audit inside `rotateCallUpdateTokenForTenant`).

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-settings-validation.test.ts tests/telephony-settings-crud.test.ts tests/telephony-secrets.test.ts tests/plivo-connector.test.ts` pass (update a CRUD test only where it asserted the old pass-through of `clickToCallMode` or an http URL; say which). `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files, `npx tsx scripts/secrets-at-rest-smoke.ts`, `npx tsx scripts/plivo-smoke.ts`.

**Manual check:** with the old UI still in place, save the Plivo settings (unchanged behaviour); switch the connector to universal and save an `http://` URL → the toast shows "Web addresses must start with https://."; GET `/api/integrations/telephony` shows `callUpdateUrl` and no `webhookToken`, no `connectorApiKeyEncrypted`.

---

### Task T4: Merge tokens and the provider request builder  (size M)

**Why:** The custom connector needs many more fields than lead/agent/owner phone, and the click-to-call, disposition push and Test-tab preview must build the request the same way. Form and query requests need proper encoding (MCube-style `?apikey=…&exenumber=…&custnumber=…`), and secrets must be resolvable in the query without being stored in the template.

**Files:**
- Create: `src/lib/server/telephony-request.ts`
- Modify: `src/lib/phone-token-names.ts` — `PHONE_TOKEN_ALIASES.clickToCall` gains the new `@` aliases; new client-safe `TELEPHONY_TOKEN_HELP` rows; `phoneTokenHelp("clickToCall")` adds caller ID rows
- Modify: `src/components/common/phone-token-help.tsx` — new optional prop `extraRows` (rendered above phone rows, same copy-to-insert behaviour)
- Modify: `src/lib/server/telephony-settings.ts` — replace T3's private `checkTemplate` with `validateProviderTemplate`
- Test (create): `tests/telephony-request.test.ts`; modify `tests/phone-token-help.test.ts`

**Interfaces:**
- Produces (from `@/lib/server/telephony-request`):
  ```ts
  export type TelephonyTokenContext = {
    tenantId: string;
    lead: Record<string, any> | null;            // with customFields; phone = the dialled number
    opportunity: Record<string, any> | null;     // with customFields, stageName, amount
    agent: { userId: string; name: string; email: string; phone: string; agentId: string };
    ownerName: string;
    callerId: string;                            // team-aware (T9 supplies it)
    callLogId: string;                           // "" in a dry run
    callbackUrl: string;                         // the workspace's secret call-update URL, or ""
    connectorApiKey: string;                     // decrypted; never echoed to a rep
    extra?: Record<string, string>;              // e.g. disposition.* (T10), call.providerId
  };
  export async function buildTelephonyTokens(ctx: TelephonyTokenContext, options: { customerFormat: PhoneFormat; agentFormat: PhoneFormat }): Promise<Record<string, string>>;
  export type ProviderRequestTemplate = { url: string; method: "GET" | "POST"; requestType: TelephonyRequestType; headers: Array<{ key: string; value: string }>; bodyTemplate: string };
  export type BuiltProviderRequest = { url: string; method: "GET" | "POST"; headers: Record<string, string>; body: string | undefined; unresolved: string[] };
  export function buildProviderRequest(template: ProviderRequestTemplate, tokens: Record<string, string>): BuiltProviderRequest;
  export function maskSecretTokens(request: BuiltProviderRequest, secrets: string[]): BuiltProviderRequest; // replaces each non-empty secret with "••••••"
  export function validateProviderTemplate(bodyTemplate: string, requestType: TelephonyRequestType): void; // throws T3's codes
  export function readResponseCallId(text: string, path: string): string | null;
  export const TELEPHONY_TOKEN_SAMPLE: Record<string, string>; // used by validation, preview and docs
  ```
- Canonical token keys (all also usable as `{{key|fallback}}`):
  - `lead.id`, `lead.name`, `lead.email`, `lead.status`, `lead.phone` (+7 variants), `lead.<customKey>` (text value of each non-phone custom field), `lead.<phoneCustomKey>` (+7 variants)
  - `owner.name`, `owner.phone` (+7 variants)
  - `agent.userId` (CRM user id), `agent.id` and `agent.extension` (both the mapping's agent id/extension), `agent.name`, `agent.email`, `agent.phone` (+7 variants, agent format)
  - `callerId` (+7 variants: `callerId.national` etc.)
  - `opportunity.id`, `opportunity.title`, `opportunity.stage`, `opportunity.amount`, `opportunity.<customKey>`, `opportunity.<phoneCustomKey>` (+7)
  - `call.id` (CRM call log id), `callbackUrl`, `tenantId`, `connector.apiKey`
- `@` aliases added to `PHONE_TOKEN_ALIASES.clickToCall`: `@LeadId`/`@leadId` → `lead.id`, `@LeadName`/`@leadName` → `lead.name`, `@LeadEmail`/`@leadEmail` → `lead.email`, `@LeadStatus` → `lead.status`, `@OwnerName` → `owner.name`, `@AgentEmail`/`@agentEmail` → `agent.email`, `@AgentName` → `agent.name`, `@AgentId` → `agent.id`, `@AgentExtension` → `agent.extension`, `@CallerId` → `callerId`, `@CallerIdWithoutCC` → `callerId.national`, `@CallId`/`@crmCallId` → `call.id`, `@callSessionId` → `call.providerId`, `@disposition` → `disposition.name`, `@CallbackUrl` → `callbackUrl`, `@TenantId` → `tenantId`, `@OpportunityTitle` → `opportunity.title`, `@OpportunityStage` → `opportunity.stage`, `@OpportunityAmount` → `opportunity.amount`. (`@callSessionId` and `@disposition` are in the old disposition default template; T10 supplies their values.)

- [ ] **Step 1: failing tests.** Create `tests/telephony-request.test.ts` (mock `@/lib/server/phone` `getTenantPhoneSettings` → `{ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" }` and `@/lib/db/query` `query` → custom field rows):

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/phone", async (orig) => ({ ...(await orig<typeof import("@/lib/server/phone")>()), getTenantPhoneSettings: vi.fn(async () => ({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" })) }));

import { buildProviderRequest, buildTelephonyTokens, maskSecretTokens, readResponseCallId, validateProviderTemplate } from "@/lib/server/telephony-request";

const ctx = {
  tenantId: "tenant-1",
  lead: { id: "lead-1", name: "Asha \"A\" Rao", email: "asha@example.com", status: "NEW", phone: "+919876543210", ownerId: "owner-1", customFields: { city: "Pune", alt_phone: "9123456780" } },
  opportunity: { id: "opp-1", title: "MBA Jan", stageName: "Counselling", amount: 125000, customFields: { batch: "B7" } },
  agent: { userId: "user-1", name: "Ravi", email: "ravi@example.com", phone: "+919000000001", agentId: "201" },
  ownerName: "Meera", callerId: "+918045000000", callLogId: "log-1",
  callbackUrl: "https://crm.example.com/api/integrations/telephony/webhook/u/s/t", connectorApiKey: "k3y",
};

describe("telephony tokens and requests", () => {
  beforeEach(() => {
    db.query.mockReset().mockResolvedValue([{ key: "alt_phone", object: "lead" }]); // custom PHONE fields
    db.queryOne.mockReset().mockResolvedValue({ phone: "+919111111111" }); // owner phone
  });

  it("builds every merge field, including opportunity, caller ID, call id and custom fields", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "E164", agentFormat: "NATIONAL" });
    expect(tokens).toMatchObject({
      "lead.id": "lead-1", "lead.email": "asha@example.com", "lead.status": "NEW", "lead.city": "Pune",
      "lead.phone": "+919876543210", "lead.phone.national": "9876543210", "lead.alt_phone.national": "9123456780",
      "owner.name": "Meera", "owner.phone.e164": "+919111111111",
      "agent.userId": "user-1", "agent.id": "201", "agent.extension": "201", "agent.name": "Ravi", "agent.phone": "9000000001",
      "callerId": "+91-8045000000", "callerId.national": "8045000000",
      "opportunity.title": "MBA Jan", "opportunity.stage": "Counselling", "opportunity.amount": "125000", "opportunity.batch": "B7",
      "call.id": "log-1", "callbackUrl": ctx.callbackUrl, "tenantId": "tenant-1", "connector.apiKey": "k3y",
    });
  });

  it("does not let a custom field named like a built-in field replace it", async () => {
    const tokens = await buildTelephonyTokens({ ...ctx, lead: { ...ctx.lead, customFields: { id: "spoof" } } }, { customerFormat: "E164", agentFormat: "E164" });
    expect(tokens["lead.id"]).toBe("lead-1");
  });

  it("JSON: escapes values and accepts both {{token}} and @alias", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "E164", agentFormat: "E164" });
    const built = buildProviderRequest({ url: "https://d.example.com/call", method: "POST", requestType: "JSON", headers: [{ key: "Authorization", value: "Bearer {{connector.apiKey}}" }],
      bodyTemplate: '{"name":"{{lead.name}}","lead":"@LeadId","ref":"{{call.id}}","cb":"@CallbackUrl"}' }, tokens);
    expect(JSON.parse(built.body!)).toEqual({ name: 'Asha "A" Rao', lead: "lead-1", ref: "log-1", cb: ctx.callbackUrl });
    expect(built.headers).toMatchObject({ "Content-Type": "application/json", Authorization: "Bearer k3y" });
  });

  it("QUERY: MCube-style GET with national numbers, encoded once", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "NATIONAL", agentFormat: "NATIONAL" });
    const built = buildProviderRequest({ url: "https://mcube.vmc.in/api/outboundcall", method: "GET", requestType: "QUERY", headers: [],
      bodyTemplate: '{"apikey":"{{connector.apiKey}}","exenumber":"{{agent.phone}}","custnumber":"{{lead.phone}}","url":"1","refid":"{{call.id}}","name":"{{lead.name}}"}' }, tokens);
    expect(built.body).toBeUndefined();
    const url = new URL(built.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({ apikey: "k3y", exenumber: "9000000001", custnumber: "9876543210", url: "1", refid: "log-1", name: 'Asha "A" Rao' });
  });

  it("FORM: a=b&c=d text and JSON-object templates both encode once", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "NATIONAL", agentFormat: "NATIONAL" });
    const a = buildProviderRequest({ url: "https://d.example.com/c", method: "POST", requestType: "FORM", headers: [], bodyTemplate: "exenumber=@AgentNumberWithoutCC&custnumber={{lead.phone}}&refurl={{callbackUrl}}" }, tokens);
    expect(a.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(a.body!))).toEqual({ exenumber: "9000000001", custnumber: "9876543210", refurl: ctx.callbackUrl });
    const b = buildProviderRequest({ url: "https://d.example.com/c", method: "POST", requestType: "FORM", headers: [], bodyTemplate: '{"custnumber":"{{lead.phone}}"}' }, tokens);
    expect(b.body).toBe("custnumber=9876543210");
  });

  it("lists tokens nobody defined, and masks secrets for display", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "E164", agentFormat: "E164" });
    const built = buildProviderRequest({ url: "https://d.example.com/c?key={{connector.apiKey}}", method: "POST", requestType: "JSON", headers: [], bodyTemplate: '{"x":"{{lead.nope}}"}' }, tokens);
    expect(built.unresolved).toEqual(["lead.nope"]);
    expect(maskSecretTokens(built, ["k3y"]).url).toBe("https://d.example.com/c?key=••••••");
  });

  it("reads the provider's call id by key or dotted path", () => {
    expect(readResponseCallId('{"msg":"success","callid":"C-1"}', "callid")).toBe("C-1");
    expect(readResponseCallId('{"data":{"calls":[{"id":42}]}}', "data.calls[0].id")).toBe("42");
    expect(readResponseCallId("msg=success&callid=C-2", "callid")).toBe("C-2"); // form-encoded answers too
    expect(readResponseCallId("not json", "callid")).toBeNull();
    expect(readResponseCallId('{"callid":"C-1"}', "")).toBeNull();
  });

  it("validates templates for their request type", () => {
    expect(() => validateProviderTemplate('{"a":"{{lead.phone}}"}', "JSON")).not.toThrow();
    expect(() => validateProviderTemplate('{"a": {{opportunity.amount}} }', "JSON")).not.toThrow(); // a bare numeric token is fine
    expect(() => validateProviderTemplate('{"a":', "JSON")).toThrow("TELEPHONY_TEMPLATE_INVALID_JSON");
    expect(() => validateProviderTemplate('{"a":{"b":1}}', "QUERY")).toThrow("TELEPHONY_TEMPLATE_INVALID_FIELDS");
  });
});
```

- [ ] **Step 2: implement `telephony-request.ts`.** Key code:

```ts
const LONGEST_FIRST = (keys: string[]) => keys.filter((key) => key.startsWith("@")).sort((a, b) => b.length - a.length);

function mergeText(text: string, tokens: Record<string, string>, escape: TokenEscape, unresolved: Set<string>) {
  let result = renderTokens(text, tokens, { escape, unresolved });
  for (const alias of LONGEST_FIRST(Object.keys(tokens))) result = result.split(alias).join(escapeToken(tokens[alias], escape));
  return result;
}

// Form and query fields: the template is a JSON object of name → value, or "a=b&c=d" text. Each
// value is merged without escaping and URLSearchParams encodes it exactly once.
function fieldPairs(template: string, tokens: Record<string, string>, unresolved: Set<string>): Array<[string, string]> {
  const text = template.trim();
  if (!text) return [];
  if (text.startsWith("{")) {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return Object.entries(parsed).map(([name, value]) => [name, mergeText(String(value ?? ""), tokens, "none", unresolved)]);
  }
  return text.split("&").filter(Boolean).map((pair) => {
    const [name, ...rest] = pair.split("=");
    return [decodeURIComponent(name), mergeText(decodeURIComponent(rest.join("=")), tokens, "none", unresolved)];
  });
}

export function buildProviderRequest(template: ProviderRequestTemplate, tokens: Record<string, string>): BuiltProviderRequest {
  const unresolved = new Set<string>();
  let url = mergeText(template.url, tokens, "url", unresolved);
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (template.requestType === "JSON") {
    headers["Content-Type"] = "application/json";
    body = template.bodyTemplate.trim() ? mergeText(template.bodyTemplate, tokens, "json", unresolved) : undefined;
  } else {
    const pairs = fieldPairs(template.bodyTemplate, tokens, unresolved);
    if (template.requestType === "QUERY") {
      const target = new URL(url);
      for (const [name, value] of pairs) target.searchParams.append(name, value);
      url = target.toString();
    } else {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(pairs).toString();
    }
  }
  for (const header of template.headers) {
    if (header.key) headers[header.key] = escapeToken(mergeText(header.value, tokens, "header", unresolved), "header");
  }
  return { url, method: template.method, headers, body: template.method === "GET" ? undefined : body, unresolved: [...unresolved].sort() };
}
```

`buildTelephonyTokens`: start from `recordPhoneTokens(tenantId, { lead, opportunity, agentPhone: agent.phone }, { defaultFormat: customerFormat, agentFormat })` (it already adds owner phone and custom phone fields), add `phoneTokenSet("callerId", callerId, { country, defaultFormat: customerFormat })`, then add non-phone custom fields (`String(value)` for strings/numbers/booleans, `value.join(", ")` for string arrays, skip objects; never overwrite a key already set), then the built-ins **last** so they win: `lead.id`, `lead.name`, `lead.email`, `lead.status`, `owner.name`, `agent.*`, `opportunity.id/title/stage/amount`, `call.id`, `callbackUrl`, `tenantId`, `connector.apiKey`, then `ctx.extra`. Finally `withAliases(tokens, PHONE_TOKEN_ALIASES.clickToCall)`.

`readResponseCallId`: `JSON.parse` the text; if that fails and the text looks like `a=b&c=d`, use `Object.fromEntries(new URLSearchParams(text))`; walk the path split on `.` with `name[0]` indexes; key match first exact, then case-insensitive; return `String(value).slice(0, 200)` for strings/numbers, else null.

`validateProviderTemplate`: JSON → `buildProviderRequest` with `TELEPHONY_TOKEN_SAMPLE` (every token has a sample; numeric ones like `opportunity.amount` are `"1"`, so a bare `{{opportunity.amount}}` stays valid JSON) and `JSON.parse(body)`; FORM/QUERY → `fieldPairs` must not throw and a JSON template's values must all be strings or numbers.

`TELEPHONY_TOKEN_HELP` in `phone-token-names.ts` (client-safe rows `{ token, description, example }`): one row per non-phone canonical key above, plus a note row "`{{lead.<field key>}}` / `{{opportunity.<field key>}}` — any custom field". `phoneTokenHelp("clickToCall")` also returns `rowsFor("callerId", "Caller ID")`.

- [ ] **Step 3: use it in settings validation.** In `telephony-settings.ts` delete T3's `checkTemplate` and call `validateProviderTemplate` (same codes).

- [ ] **Step 4: verify.** `npx vitest run tests/telephony-request.test.ts tests/phone-token-help.test.ts tests/phone-tokens.test.ts tests/telephony-settings-validation.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files.

**Manual check:** none yet (T13 shows the help panel).

---

### Task T5: Click-to-call through the custom connector — log first, transport seam, provider call id, agent mapping  (size M)

**Why:** The provider can only echo our call id if the call log row exists before the request; the provider's own call id must be read and stored, or its updates create a second row; the agent's phone/extension must come from the user-agent mapping; `lead.id` must be filled when calling from an opportunity; and tests and the smoke need a seam that is `safeOutboundFetch` in production.

**Files:**
- Create: `src/lib/server/telephony-transport.ts`
- Create: `src/lib/server/telephony-agents.ts` — agent resolution shared by click-to-call and inbound
- Modify: `src/lib/server/telephony-click-to-call.ts` — `buildClickToCallPayloadForTenant`
- Modify: `src/lib/server/telephony-webhook.ts` — `recordTelephonyCallEvent` accepts and stores `providerCallId`
- Modify: `tests/click-to-call.test.ts` (the universal-branch assertions about `manual-<uuid>` and logging after the request change)
- Test (create): `tests/telephony-transport.test.ts`, `tests/click-to-call-custom.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // telephony-transport.ts
  export type TelephonyTransport = (url: string, init: SafeOutboundInit, options: SafeOutboundOptions) => Promise<SafeOutboundResponse>;
  export function sendTelephonyRequest(url: string, init: SafeOutboundInit, options: SafeOutboundOptions): Promise<SafeOutboundResponse>;
  export function setTelephonyTransportForTests(transport: TelephonyTransport | null): void; // throws TEST_TRANSPORT_FORBIDDEN in production
  // telephony-agents.ts
  export type ResolvedAgent = { userId: string; name: string; email: string; phone: string; agentId: string };
  export async function resolveAgentForUser(tenantId: string, config: Record<string, unknown>, userId: string): Promise<ResolvedAgent>;
  export async function userIdForAgentKey(tenantId: string, config: Record<string, unknown>, agentKey: string): Promise<string | null>; // by mapping agentId, else mapping phone, else a user's profile phone
  ```
  - `recordTelephonyCallEvent` input gains `providerCallId?: string` (insert sets it; update does `"providerCallId" = coalesce("providerCallId", $n)`).
  - `buildClickToCallPayloadForTenant` (custom, `execute !== false`): returns the same shape; `callLogId` is the row written **before** the request; `providerResponse` for admins gains `providerCallId`.
- Consumes: T4 (`buildTelephonyTokens`, `buildProviderRequest`, `readResponseCallId`, `maskSecretTokens`), T3 (`callUpdateUrl`, `ensureCallUpdateToken`, `connectorApiKeyEncrypted`), T1 (`normalizeUserAgentMappings`, `telephonyProviderKind`).

Agent resolution rule (both providers; Plivo keeps its own `plivoAgentPhoneForUser` which already does the same for phones): mapping row for the user → `phoneNumber` if non-empty, else the user's profile phone, else `config.defaultAgentNumber`; empty strings fall through. `agentId` = mapping `agentId` (may be empty).

- [ ] **Step 1: failing tests.**

`tests/telephony-transport.test.ts`:

```ts
import { afterEach, describe, expect, it, vi } from "vitest";
const safe = vi.hoisted(() => ({ safeOutboundFetch: vi.fn(async () => ({ status: 200, ok: true, headers: new Headers(), text: "ok", truncated: false })) }));
vi.mock("@/lib/server/safe-fetch", async (orig) => ({ ...(await orig<typeof import("@/lib/server/safe-fetch")>()), safeOutboundFetch: safe.safeOutboundFetch }));
import { sendTelephonyRequest, setTelephonyTransportForTests } from "@/lib/server/telephony-transport";

describe("telephony transport", () => {
  afterEach(() => { vi.unstubAllEnvs(); setTelephonyTransportForTests(null); });

  it("uses safeOutboundFetch by default", async () => {
    await sendTelephonyRequest("https://d.example.com/x", { method: "POST" }, { timeoutMs: 10_000 });
    expect(safe.safeOutboundFetch).toHaveBeenCalledWith("https://d.example.com/x", { method: "POST" }, { timeoutMs: 10_000 });
  });

  it("can be replaced in tests, and never in production", async () => {
    const fake = vi.fn(async () => ({ status: 201, ok: true, headers: new Headers(), text: "{}", truncated: false }));
    setTelephonyTransportForTests(fake);
    await sendTelephonyRequest("https://d.example.com/y", {}, {});
    expect(fake).toHaveBeenCalled();
    vi.stubEnv("NODE_ENV", "production");
    expect(() => setTelephonyTransportForTests(fake)).toThrow("TEST_TRANSPORT_FORBIDDEN");
  });
});
```

`tests/click-to-call-custom.test.ts` (same mocks as `tests/click-to-call.test.ts`, plus `@/lib/server/telephony-transport` mocked with a `sendTelephonyRequest` spy; `recordTelephonyCallEvent` returns `{ id: "log-1" }`):

```ts
it("writes the call log before the request and puts its id and the callback URL in the request", async () => {
  primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
    clickToCallTemplate: '{"ref":"{{call.id}}","cb":"{{callbackUrl}}","agent":"{{agent.extension}}","to":"{{lead.phone.national}}"}',
    clickToCallResponseCallIdPath: "callid", userAgentMappings: [{ userId: "user-1", phoneNumber: "", agentId: "201" }] }, { webhookToken: "t".repeat(64) });
  transport.sendTelephonyRequest.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), text: '{"msg":"success","callid":"MC-9"}', truncated: false });

  const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210", leadId: "lead-1" });

  const order = [telephonyWebhookMocks.recordTelephonyCallEvent.mock.invocationCallOrder[0], transport.sendTelephonyRequest.mock.invocationCallOrder[0]];
  expect(order[0]).toBeLessThan(order[1]);
  expect(telephonyWebhookMocks.recordTelephonyCallEvent.mock.calls[0][1]).toMatchObject({ provider: "custom", direction: "OUTBOUND", status: "dialing", toNumber: "+919876543210", leadId: "lead-1" });
  const [, init] = transport.sendTelephonyRequest.mock.calls[0];
  expect(JSON.parse(String(init.body))).toEqual({ ref: "log-1", cb: expect.stringMatching(/\/api\/integrations\/telephony\/webhook\/u\/setting-1\/t{64}$/), agent: "201", to: "9876543210" });
  expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('set "providerCallId" = $1'), ["MC-9", "log-1", "tenant-a"]);
  expect(result).toMatchObject({ executed: true, success: true, callLogId: "log-1" });
});

it("marks the logged call failed when the provider refuses, and still returns its id", async () => { /* transport → 500; expect recordTelephonyCallEvent 2nd call { callId: <same>, status: "failed", metadata.outcomeReason: "PROVIDER_REQUEST_FAILED" } and result.success false, callLogId "log-1" */ });

it("does not dial when the call can't be logged", async () => { /* recordTelephonyCallEvent rejects → transport not called; result { executed: true, success: false, providerResponse.error: "CALL_LOG_FAILED" } */ });

it("fills lead.id from the opportunity's lead", async () => {
  primeSettings({ provider: "custom", clickToCallUrl: "https://d.example.com/call", clickToCallTemplate: '{"lead":"{{lead.id}}","opp":"{{opportunity.title}}"}' });
  opportunitiesRepoMocks.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1", title: "MBA Jan", stageName: "Counselling", amount: 1, lead: { id: "lead-7", name: "Asha", phone: "+919876543210" } });
  transport.sendTelephonyRequest.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), text: "success", truncated: false });
  await buildClickToCallPayloadForTenant(rep, { phoneNumber: "+919876543210", opportunityId: "opp-1" });
  expect(JSON.parse(String(transport.sendTelephonyRequest.mock.calls[0][1].body))).toEqual({ lead: "lead-7", opp: "MBA Jan" });
});

it("never shows a rep the URL, request, raw answer or API key", async () => { /* rep without integrations access; config has connectorApiKeyEncrypted; result.request null, clickToCallUrl "", providerResponse has only status/ok/providerCallId; JSON.stringify(result) does not contain the key */ });

it("still blocks before logging or dialling when compliance says no", async () => { /* checkTelephonyComplianceForCall → { allowed:false, reason:"QUIET_HOURS" }; transport not called; one recordTelephonyCallEvent with status "blocked" */ });

it("a dry run (execute:false) neither logs nor dials and shows call.id as a placeholder", async () => { /* admin; request.body contains "(assigned when the call is placed)" */ });
```

- [ ] **Step 2: implement.**

`telephony-transport.ts`:

```ts
import { safeOutboundFetch, type SafeOutboundInit, type SafeOutboundOptions, type SafeOutboundResponse } from "@/lib/server/safe-fetch";

// Every request to a workspace's dialler goes out here, so it always passes the SSRF guard,
// pinned DNS, no redirects and the timeout. Tests and local smoke scripts may swap the sender;
// production never can.
export type TelephonyTransport = (url: string, init: SafeOutboundInit, options: SafeOutboundOptions) => Promise<SafeOutboundResponse>;
let replacement: TelephonyTransport | null = null;

export function sendTelephonyRequest(url: string, init: SafeOutboundInit, options: SafeOutboundOptions) {
  return (replacement ?? safeOutboundFetch)(url, init, options);
}

export function setTelephonyTransportForTests(transport: TelephonyTransport | null) {
  if (process.env.NODE_ENV === "production") throw new Error("TEST_TRANSPORT_FORBIDDEN");
  replacement = transport;
}
```

In `buildClickToCallPayloadForTenant`, replace the universal branch and the "log after" block for the custom kind (the Plivo branch is unchanged here; T9 changes its caller ID):

```ts
const kind = telephonyProviderKind(config.provider);
const agent = await resolveAgentForUser(user.tenantId!, config, user.id);
const lead = /* as today */; const opportunity = opportunityId ? await getOpportunityForTenant(user, opportunityId) : null;
const leadRecord = lead ?? opportunity?.lead ?? null;
const effectiveLeadId = leadRecord?.id ?? leadId ?? null;           // the lead.id fix
const callerId = String(config.outboundCallerId || config.inboundNumber || ""); // T9 makes this team-aware
const dryRun = input.execute === false;
const settingRow = settings as { id?: string; webhookToken?: string | null };
const callbackUrl = settingRow.id && settingRow.webhookToken ? callUpdateUrl(settingRow.id, settingRow.webhookToken) : "";
const apiKey = openStoredSecretOrNull(config.connectorApiKeyEncrypted) ?? "";
// ...compliance gate exactly as today, using effectiveLeadId...
if (!complianceBlockReason && kind === "custom" && url && !dryRun) {
  executed = true;
  const callId = randomUUID();
  try {
    const log = await recordTelephonyCallEvent(user.tenantId!, {
      provider: "custom", callId, direction: "OUTBOUND", fromNumber: callerId || null, toNumber: phoneNumber, status: "dialing",
      leadId: effectiveLeadId, opportunityId, agentId: user.id,
      metadata: { source: "click-to-call", triggeredBy: user.id, agentPhone: agent.phone || null, agentId: agent.agentId || null, callerId: callerId || null },
    }, user);
    callLogId = log?.id ?? null;
  } catch { providerResponse = { error: "CALL_LOG_FAILED" }; }
  if (callLogId) {
    const tokens = await buildTelephonyTokens({ tenantId: user.tenantId!, lead: leadRecord ? { ...leadRecord, phone: phoneNumber } : { phone: phoneNumber }, opportunity, agent, ownerName, callerId, callLogId, callbackUrl, connectorApiKey: apiKey }, { customerFormat, agentFormat });
    request = buildProviderRequest(templateFromConfig(config), tokens);
    try {
      const response = await sendTelephonyRequest(request.url, { method: request.method, headers: request.headers, body: request.body }, { timeoutMs: CLICK_TO_CALL_TIMEOUT_MS, maxResponseBytes: CLICK_TO_CALL_MAX_RESPONSE_BYTES });
      const keyword = String(config.clickToCallResponseKeyword ?? "success").toLowerCase();
      success = response.ok && (!keyword || response.text.toLowerCase().includes(keyword));
      providerCallId = success ? readResponseCallId(response.text, String(config.clickToCallResponseCallIdPath ?? "")) : null;
      providerResponse = { status: response.status, ok: response.ok, body: response.text.slice(0, 2000), providerCallId };
    } catch (error: any) {
      providerResponse = { error: error?.message ?? "Provider request failed" };
    }
    if (providerCallId) await execute(`update "TelephonyCallLog" set "providerCallId" = $1 where id = $2 and "tenantId" = $3`, [providerCallId, callLogId, user.tenantId]);
    if (!success) await recordTelephonyCallEvent(user.tenantId!, { provider: "custom", callId, status: "failed", endedAt: new Date().toISOString(),
      metadata: { outcomeReason: "PROVIDER_REQUEST_FAILED", httpStatus: (providerResponse as any)?.status ?? null } }, user).catch(() => undefined);
  }
}
```

`ownerName`: one `select name from "User" where id = $1 and "tenantId" = $2` for `leadRecord.ownerId ?? opportunity.ownerId`. `templateFromConfig(config)` maps `clickToCallUrl/Method/RequestType/Headers (opened)/Template` to `ProviderRequestTemplate`; an empty template keeps today's default body `{"phoneNumber":"{{lead.phone}}","leadId":"{{lead.id}}","agentId":"{{agent.userId}}","callId":"{{call.id}}"}`. A dry run builds the same request with `callLogId: "(assigned when the call is placed)"` and logs nothing. Keep the "log an attempt" block only for compliance-blocked calls and for a provider kind of `null` (not set up) so the "a rep tried to call" history stays. In the returned object, `request` for admins is `maskSecretTokens(request, [apiKey])`; for reps `null`; `visibleProviderResponse` for reps is `{ status, ok, providerCallId }` (no body).

`recordTelephonyCallEvent` (telephony-webhook.ts): add `"providerCallId"` to the insert column list (`input.providerCallId ? String(input.providerCallId).slice(0, 200) : null`) and to the update (`"providerCallId" = coalesce("providerCallId", $14)`); add it to every `returning` list. Extend the terminal-status guard from `provider === "plivo"` to `provider !== "manual"` so a late "ringing" never moves a custom call back from "completed". Activity source label: `telephonySource(provider === "custom" ? (setting?.config?.customProviderName || "Phone system") : provider, …)` in both places.

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-transport.test.ts tests/click-to-call-custom.test.ts tests/click-to-call.test.ts tests/telephony-webhook.test.ts tests/active-call.test.ts tests/no-bare-fetch.test.ts`; update `tests/click-to-call.test.ts` cases that asserted the old universal order (log after the request, `manual-` call ids) and list them in the report. `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files, `npx tsx scripts/plivo-smoke.ts`.

**Manual check:** with a custom connector pointing at a request-bin style https endpoint (e.g. a webhook.site URL), click Call on a lead: the request arrives with `refid` = the new call log id and the callback URL; the active-call chip appears (it polls `callLogId`); Settings › Phone system › recent calls shows **one** row for the call.

---

### Task T6: Call-update pipeline — parse, map, normalise, correlate (the signed endpoint uses it too)  (size L)

**Why:** Providers send call updates in their own shape (JSON, form or query; `callid`, `Status: "ANSWER"`, `starttime: "2026-12-08 14:05:00"`, 10-digit numbers). One pipeline turns any of them into a CRM call update, finds the right call (our echoed id first, the provider's id second), matches an unknown inbound caller to a lead like Plivo does, maps the status case-insensitively, and writes through `recordTelephonyCallEvent` so activities, automations, queues and A7 sources keep working. The signed JSON endpoint, the secret URL (T7) and the simulator (T15) all use it.

**Files:**
- Create: `src/lib/server/telephony-call-updates.ts`
- Create: `src/lib/server/telephony-lead-match.ts` — `findSingleLeadByPhone`, moved out of `inboundPlivoTarget`
- Modify: `src/lib/server/plivo.ts` — `inboundPlivoTarget` uses `findSingleLeadByPhone` (same SQL, same behaviour)
- Modify: `src/app/api/integrations/telephony/webhook/route.ts` — after auth, call `ingestSignedCallUpdate`
- Test (create): `tests/telephony-call-updates.test.ts`; modify `tests/telephony-webhook.test.ts` only if an assertion depended on the raw status being stored

**Interfaces:**
- Produces (from `@/lib/server/telephony-call-updates`):
  ```ts
  export function parseCallUpdateRequest(input: { method: string; contentType: string; rawBody: string; query: URLSearchParams }): Record<string, unknown> | null;
  export function readPayloadField(payload: Record<string, unknown>, path: string): unknown;   // dotted path, case-insensitive fallback
  export type NormalizedCallUpdate = {
    crmCallId: string | null; providerCallId: string | null; direction: "INBOUND" | "OUTBOUND" | null;
    fromNumber: string | null; toNumber: string | null; status: CrmCallStatus | null; rawStatus: string | null;
    duration: number | null; recordingUrl: string | null; agentKey: string | null; startedAt: string | null; endedAt: string | null;
  };
  export function normalizeCallUpdate(payload: Record<string, unknown>, options: { fieldMap: CallUpdateFieldMap; statusMappings: StatusMapping[]; country: CountryCode; timeZone: string }): NormalizedCallUpdate;
  export type CallUpdateResult = { callLogId: string; matchedBy: "crm-call-id" | "provider-call-id" | "provider-and-call-id" | "new"; status: string; leadId: string | null; agentUserId: string | null; unmappedStatus: string | null; deduped: boolean };
  export async function ingestCallUpdate(tenantId: string, update: NormalizedCallUpdate, options: { config: Record<string, unknown>; provider?: string; leadId?: string | null; opportunityId?: string | null; legacyCallId?: string | null; source: "call-update-url" | "signed-webhook" | "simulator" }): Promise<CallUpdateResult>;
  export async function ingestSignedCallUpdate(tenantId: string, body: Record<string, unknown>): Promise<CallUpdateResult>;
  ```
  - `findSingleLeadByPhone(tenantId: string, e164: string): Promise<{ id: string; ownerId: string | null } | null>` — exactly one live lead with those digits, else null (same rule as Plivo today: two matches → null).
- Consumes: T1, T5 (`recordTelephonyCallEvent` with `providerCallId`, `userIdForAgentKey`), `zonedWallClockToUTC` and `getTenantTimeZone` (`@/lib/server/date-format`), `phoneKey` (`@/lib/phone`), `getTenantPhoneCountry`.

Normalisation rules (each is a test case):
- **Direction:** `in`, `inbound`, `incoming`, `ib`, `1` → INBOUND; `out`, `outbound`, `outgoing`, `ob`, `click2call`, `c2c`, `2` → OUTBOUND (case-insensitive); otherwise null.
- **Numbers:** `phoneKey(value, workspace country)`: `9876543210`, `09876543210`, `919876543210`, `+91 98765-43210` → `+919876543210`. Invalid → kept as the raw digits in `metadata.rawFrom`/`rawTo`, field null.
- **Status:** `mapProviderStatus(raw, statusMappings)`; unmapped → `status: null`, `rawStatus` kept and reported as `unmappedStatus`.
- **Duration:** integer seconds; `"95"`, `95`, `"00:01:35"`, `"1:35"` → 95; negative/NaN → null.
- **Times:** ISO with offset or `Z` → as is; epoch seconds (10 digits) or ms (13 digits); `YYYY-MM-DD HH:mm[:ss]` and `DD-MM-YYYY HH:mm[:ss]` → wall clock in the **workspace time zone** via `zonedWallClockToUTC`.
- **Recording URL:** kept only if `http:`/`https:` (the CRM links to it; it never fetches it), ≤ 2,000 chars.
- **Ids:** `crmCallId` is used only if it is a UUID (our ids are); `providerCallId` ≤ 200 chars.

Correlation order in `ingestCallUpdate` (all queries scoped by `tenantId`, never touching Plivo rows):
1. `crmCallId` → `select … from "TelephonyCallLog" where id = $1 and "tenantId" = $2 and provider <> 'plivo'`.
2. `providerCallId` → `… where "tenantId" = $1 and "providerCallId" = $2 and provider <> 'plivo' order by "createdAt" desc limit 1`.
3. signed endpoint only: legacy `(provider, callId)` from the body (`legacyCallId`), as today.
4. none → a **new** call: `provider = options.provider ?? "custom"`, `callId = providerCallId ?? randomUUID()`. For INBOUND with a `fromNumber` and no explicit lead: `findSingleLeadByPhone` sets `leadId`. Direction defaults to INBOUND when a new update has no direction and no `crmCallId` (outbound calls are always created by click-to-call first).

Then `recordTelephonyCallEvent(tenantId, { provider: row.provider, callId: row.callId, providerCallId, direction, fromNumber, toNumber, status: status ?? (row ? undefined : endedAt || duration ? "completed" : "ringing"), duration, recordingUrl, agentId: agentUserId ?? undefined, leadId, opportunityId, startedAt, endedAt, metadata: { source, lastUpdateAt: now, rawStatus, unmappedStatus, agentKey, routedUserId: agentUserId } }, agentUserId ? { id: agentUserId, tenantId } : undefined)`. When `status` is null for an existing row, pass the row's current status (never "completed" by default). `agentUserId = agentKey ? await userIdForAgentKey(tenantId, config, agentKey) : null`.

- [ ] **Step 1: failing tests.** Create `tests/telephony-call-updates.test.ts` (mock `@/lib/db/query`, `@/lib/server/telephony-webhook` → `recordTelephonyCallEvent` spy returning `{ id, status, leadId, deduped }`, `@/lib/server/date-format` → `getTenantTimeZone: async () => "Asia/Kolkata"` keeping `zonedWallClockToUTC` real, `@/lib/server/phone` → `getTenantPhoneCountry: async () => "IN"`):

```ts
import { DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP } from "@/lib/telephony-config";
import { ingestCallUpdate, normalizeCallUpdate, parseCallUpdateRequest } from "@/lib/server/telephony-call-updates";

const options = { fieldMap: { ...DEFAULT_CALL_UPDATE_FIELD_MAP, providerCallId: "callid", from: "callfrom", to: "callto", status: "dialstatus", startedAt: "starttime", recordingUrl: "filename", crmCallId: "refid", agentId: "empid" }, statusMappings: DEFAULT_CALL_STATUS_MAPPINGS, country: "IN" as const, timeZone: "Asia/Kolkata" };

describe("parseCallUpdateRequest", () => {
  it("reads JSON, form and GET query, with query fields under body fields", () => {
    expect(parseCallUpdateRequest({ method: "POST", contentType: "application/json", rawBody: '{"callid":"C1"}', query: new URLSearchParams("x=1") })).toEqual({ x: "1", callid: "C1" });
    expect(parseCallUpdateRequest({ method: "POST", contentType: "application/x-www-form-urlencoded; charset=utf-8", rawBody: "callid=C2&dialstatus=ANSWER", query: new URLSearchParams() })).toEqual({ callid: "C2", dialstatus: "ANSWER" });
    expect(parseCallUpdateRequest({ method: "GET", contentType: "", rawBody: "", query: new URLSearchParams("callid=C3") })).toEqual({ callid: "C3" });
    expect(parseCallUpdateRequest({ method: "POST", contentType: "application/json", rawBody: "[1]", query: new URLSearchParams() })).toBeNull();
  });
  it("reads a JSON body sent without a content type, and a form body sent as text/plain", () => { /* both parse */ });
});

describe("normalizeCallUpdate", () => {
  it("maps an MCube-style hang-up payload", () => {
    const update = normalizeCallUpdate({ callid: "C1", callfrom: "09876543210", callto: "8045000000", dialstatus: "ANSWER", starttime: "2026-12-08 14:05:00", duration: "00:01:35", filename: "https://rec.example.com/C1.mp3", refid: "6f9619ff-8b86-4011-b42d-00c04fc964ff", empid: "201", direction: "outbound" }, options);
    expect(update).toEqual({
      crmCallId: "6f9619ff-8b86-4011-b42d-00c04fc964ff", providerCallId: "C1", direction: "OUTBOUND",
      fromNumber: "+919876543210", toNumber: "+918045000000", status: "completed", rawStatus: "ANSWER",
      duration: 95, recordingUrl: "https://rec.example.com/C1.mp3", agentKey: "201",
      startedAt: "2026-12-08T08:35:00.000Z", endedAt: null,
    });
  });
  it("keeps an unknown status word as raw, with no CRM status", () => {
    expect(normalizeCallUpdate({ dialstatus: "CUSTOMER-HUNGUP" }, options)).toMatchObject({ status: null, rawStatus: "CUSTOMER-HUNGUP" });
  });
  it("ignores a refid that isn't one of our ids and a recording link that isn't http(s)", () => {
    expect(normalizeCallUpdate({ refid: "abc", filename: "javascript:alert(1)" }, options)).toMatchObject({ crmCallId: null, recordingUrl: null });
  });
  it("reads nested fields by dotted path", () => {
    expect(normalizeCallUpdate({ data: { call: { id: "N1" } } }, { ...options, fieldMap: { ...options.fieldMap, providerCallId: "data.call.id" } }).providerCallId).toBe("N1");
  });
});

describe("ingestCallUpdate correlation", () => {
  it("updates the click-to-call row named by the echoed CRM call id", async () => { /* queryOne #1 (by id) → { id: "log-1", provider: "custom", callId: "cc-1", status: "dialing" }; expect recordTelephonyCallEvent(tenant, { provider: "custom", callId: "cc-1", providerCallId: "C1", status: "completed", … }); result.matchedBy "crm-call-id" */ });
  it("falls back to the provider call id stored from the click-to-call answer", async () => { /* no crmCallId; queryOne by providerCallId → row; matchedBy "provider-call-id" */ });
  it("never touches a Plivo call", async () => { /* assert both lookups' SQL contains "provider <> 'plivo'" */ });
  it("creates an inbound call for an unknown id and links the single lead with that number", async () => {
    /* no row; findSingleLeadByPhone → { id: "lead-9", ownerId: "owner-1" }; expect record input { provider: "custom", callId: "C9", providerCallId: "C9", direction: "INBOUND", leadId: "lead-9", status: "ringing" } */
  });
  it("leaves two leads sharing the number unlinked", async () => { /* lead query returns 2 rows → leadId undefined */ });
  it("attributes the call to the mapped agent", async () => { /* config.userAgentMappings [{ userId:"u-201", agentId:"201", phoneNumber:"" }] → actorOverride { id: "u-201" } and agentId "u-201" */ });
  it("keeps the current status when the provider's word is unmapped, and reports it", async () => { /* existing status "dialing"; update.status null, rawStatus "WEIRD" → record status "dialing"; result.unmappedStatus "WEIRD" */ });
});

describe("signed endpoint", () => {
  it("maps ANSWER on the old JSON shape and matches the lead by phone", async () => {
    /* ingestSignedCallUpdate("tenant-1", { tenantId:"tenant-1", provider:"exotel", callId:"E1", direction:"INBOUND", fromNumber:"9876543210", status:"ANSWER" }) with no row by provider/callId → new row provider "exotel", status "completed", leadId from lookup */
  });
  it("keeps an explicit leadId sent by the provider", async () => { /* body.leadId "lead-2" → no phone lookup */ });
});
```

- [ ] **Step 2: implement.** `parseCallUpdateRequest`: GET → `Object.fromEntries(query)`. POST → if the content type contains `x-www-form-urlencoded`, or the body is not JSON but looks like `a=b(&c=d)*`, parse as form; else `JSON.parse`, which must yield a plain object; merge `{ ...Object.fromEntries(query), ...body }`. Values from forms are strings. `readPayloadField`: split the path on `.`; at each step exact key, else the first key equal ignoring case and `_`/`-`. `normalizeCallUpdate` per the rules above. `ingestCallUpdate` per the correlation order. `ingestSignedCallUpdate(tenantId, body)`: build `NormalizedCallUpdate` from the CRM's own field names (`crmCallId`, `callId` → providerCallId, `direction`, `fromNumber`, `toNumber`, `status`, `duration`, `recordingUrl`, `agentId` → agentKey, `startedAt`, `endedAt`) with the workspace's status mappings, then `ingestCallUpdate(tenantId, update, { config, provider: String(body.provider || "custom"), leadId: body.leadId, opportunityId: body.opportunityId, legacyCallId: body.callId, source: "signed-webhook" })`.

In `webhook/route.ts`, keep everything up to the auth check; replace `recordTelephonyCallEvent(tenantId, body)` with `ingestSignedCallUpdate(tenantId, body)`, keep the `NO_TENANT_USER` mapping, and return `{ id: result.callLogId, status: result.status, deduped: result.deduped }` (the old response was the full log row; providers ignore it, but keep `id`, `status` and `deduped` for anyone reading them).

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-call-updates.test.ts tests/telephony-webhook.test.ts tests/plivo-connector.test.ts tests/plivo-webhook-route.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files, `npx tsx scripts/plivo-smoke.ts`.

**Manual check:** with the signed endpoint (secret rotated in settings), send `{"tenantId":"…","callId":"X1","direction":"INBOUND","fromNumber":"<an existing lead's 10-digit number>","status":"ANSWER"}` signed with the curl from T13's sample: the call appears in recent calls as completed and linked to that lead.

---

### Task T7: The secret call-update URL route  (size S)

**Why:** Most Indian diallers can't sign requests; they call a URL. Each workspace gets its own unguessable URL that accepts JSON, form and GET.

**Files:**
- Create: `src/app/api/integrations/telephony/webhook/u/[settingId]/[token]/route.ts` (GET and POST)
- Modify: `src/lib/server/telephony-call-updates.ts` — add `receiveCallUpdateForSetting`
- Test (create): `tests/telephony-call-update-route.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ReceiveCallUpdateResult = { ok: true; callLogId: string; matchedBy: CallUpdateResult["matchedBy"] } | { ok: false; reason: "NOT_FOUND" | "INVALID_TOKEN" | "INACTIVE" | "WRONG_PROVIDER" | "MODULE_OFF" | "BAD_BODY" | "RATE_LIMITED" };
  export async function receiveCallUpdateForSetting(input: { settingId: string; token: string; method: string; contentType: string; rawBody: string; query: URLSearchParams }): Promise<ReceiveCallUpdateResult>;
  ```
  - `GET|POST /api/integrations/telephony/webhook/u/<settingId>/<token>` → `200 { ok: true, callLogId }`; `400` bad body; `413` over 64 KB; `429` rate-limited; **`404` for every other refusal**.
- Consumes: T6 (`parseCallUpdateRequest`, `normalizeCallUpdate`, `ingestCallUpdate`), `queryOneAsSystem`, `runWithTenantContext` (`@/lib/db/tenant-context`), `checkRateLimit` (`@/lib/server/rate-limit`), `isModuleEnabledForTenant` (`@/lib/server/module-entitlements`).

- [ ] **Step 1: failing test.** `tests/telephony-call-update-route.test.ts` (mock `@/lib/db/query`, `@/lib/server/rate-limit`, `@/lib/server/module-entitlements`, and `ingestCallUpdate` only — keep the real parser/normaliser so the route test proves form and GET reach it):

```ts
const TOKEN = "a".repeat(64);
const setting = { id: "setting-1", tenantId: "tenant-1", isActive: true, webhookToken: TOKEN, config: { provider: "custom", callUpdateFieldMap: { providerCallId: "callid", status: "dialstatus" } } };

it("accepts a form post and maps it", async () => {
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  const response = await POST(new Request(`http://localhost/api/integrations/telephony/webhook/u/setting-1/${TOKEN}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "callid=C1&dialstatus=NOANSWER",
  }), { params: Promise.resolve({ settingId: "setting-1", token: TOKEN }) });
  expect(response.status).toBe(200);
  expect(ingest.ingestCallUpdate).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ providerCallId: "C1", status: "no-answer" }), expect.objectContaining({ source: "call-update-url" }));
});

it("accepts GET with query fields", async () => { /* GET …?callid=C2&dialstatus=busy → status "busy" */ });

it.each([
  ["wrong token", { ...setting }, "b".repeat(64)],
  ["short token", { ...setting }, "a"],
  ["unknown setting", null, TOKEN],
  ["inactive", { ...setting, isActive: false }, TOKEN],
  ["Plivo workspace", { ...setting, config: { provider: "plivo" } }, TOKEN],
])("answers 404 for %s, without ingesting", async (_label, row, token) => {
  db.queryOneAsSystem.mockResolvedValueOnce(row);
  const response = await POST(new Request("http://localhost/x", { method: "POST", body: "{}" }), { params: Promise.resolve({ settingId: "setting-1", token }) });
  expect(response.status).toBe(404);
  expect(ingest.ingestCallUpdate).not.toHaveBeenCalled();
});

it("answers 404 when the phone module is off", async () => { /* isModuleEnabledForTenant → false */ });
it("refuses bodies over 64 KB with 413", async () => { /* "x".repeat(65 * 1024) */ });
it("answers 429 past the per-workspace limit", async () => { /* checkRateLimit → { allowed: false } */ });
it("compares the token in constant time", async () => {
  const spy = vi.spyOn(await import("crypto"), "timingSafeEqual");
  db.queryOneAsSystem.mockResolvedValueOnce(setting);
  await POST(new Request("http://localhost/x", { method: "POST", body: "{}" }), { params: Promise.resolve({ settingId: "setting-1", token: TOKEN }) });
  expect(spy).toHaveBeenCalled();
});
```

- [ ] **Step 2: implement.**

```ts
// telephony-call-updates.ts
function tokensMatch(expected: string, supplied: string) {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(supplied, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function receiveCallUpdateForSetting(input: { settingId: string; token: string; method: string; contentType: string; rawBody: string; query: URLSearchParams }): Promise<ReceiveCallUpdateResult> {
  // Pre-tenant lookup: the setting id is what tells us the workspace.
  const setting = await queryOneAsSystem<{ id: string; tenantId: string; isActive: boolean; webhookToken: string | null; config: Record<string, unknown> }>(
    `select id, "tenantId", "isActive", "webhookToken", config from "IntegrationSetting" where id = $1 and type = 'TELEPHONY' limit 1`,
    [String(input.settingId ?? "").slice(0, 64)],
  );
  if (!setting) return { ok: false, reason: "NOT_FOUND" };
  if (!setting.webhookToken || !tokensMatch(setting.webhookToken, String(input.token ?? ""))) return { ok: false, reason: "INVALID_TOKEN" };
  if (!setting.isActive) return { ok: false, reason: "INACTIVE" };
  if (telephonyProviderKind(setting.config?.provider) !== "custom") return { ok: false, reason: "WRONG_PROVIDER" };
  if (!(await isModuleEnabledForTenant(setting.tenantId, "TELEPHONY"))) return { ok: false, reason: "MODULE_OFF" };
  const limit = await checkRateLimit({ key: `telephony-call-update:${setting.id}`, limit: 600, windowSeconds: 60 });
  if (!limit.allowed) return { ok: false, reason: "RATE_LIMITED" };
  const payload = parseCallUpdateRequest(input);
  if (!payload) return { ok: false, reason: "BAD_BODY" };
  return runWithTenantContext({ tenantId: setting.tenantId, userId: null, roleId: null }, async () => {
    const config = setting.config ?? {};
    const update = normalizeCallUpdate(payload, {
      fieldMap: normalizeCallUpdateFieldMap(config.callUpdateFieldMap), statusMappings: normalizeStatusMappings(config.callStatusMappings),
      country: await getTenantPhoneCountry(setting.tenantId), timeZone: await getTenantTimeZone(setting.tenantId),
    });
    const result = await ingestCallUpdate(setting.tenantId, update, { config, source: "call-update-url" });
    return { ok: true as const, callLogId: result.callLogId, matchedBy: result.matchedBy };
  });
}
```

The route (both verbs share one handler): read `request.text()` (GET: empty), cap 64 KB → 413, call `receiveCallUpdateForSetting` with `new URL(request.url).searchParams` and the content type; map `BAD_BODY` → 400 "Send JSON, a form, or query parameters", `RATE_LIMITED` → 429, other refusals → `NextResponse.json({ message: "Not found" }, { status: 404 })`; success → `{ ok: true, callLogId }`. Errors → `serverError("Failed to record call update", error)` with **no** token in the log message. Add a top comment like A4-5's route: the token is the workspace's own secret because most diallers can't add headers or sign; the workspace and call come from the setting and our call rows, never from the request.

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-call-update-route.test.ts tests/telephony-call-updates.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files. Confirm with `/usr/bin/grep -n "telephony/webhook" src/proxy.ts` that the new path is covered by the existing exemption (it starts with `/api/integrations/telephony/webhook/`).

**Manual check:** `curl -X POST -d "callid=T1&dialstatus=BUSY&callfrom=9876543210" "<callUpdateUrl>"` → `{"ok":true,…}` and a new inbound busy call in recent calls; change one character of the token → 404.

---

### Task T8: Inbound popup recipients and popup options  (size M)

**Why:** Today an inbound call with no agent mapping pops up for the **oldest user** of the workspace. Owner decision 4: the matched lead's owner, else the default call-queue team, else the admins. Decision 6 adds "the team of the dialled number first" (T9 supplies the team lookup; this task builds the order with that step reading `teamTelephony`). The popup options (enable, hide close, external URL) must do what they say.

**Files:**
- Create: `src/lib/server/telephony-routing.ts` — `teamMemberUserIds`, `teamForInboundNumber`, `resolveInboundPopupRecipients`, `externalPopupUrl`
- Modify: `src/lib/server/telephony-webhook.ts` — `handleNewInboundCall` notifies the resolved recipients with the popup options; `resolveCallEventActor`'s fallback (audit attribution only) stays as it is
- Modify: `src/providers/inbound-call-popup-provider.tsx` — `hideClose`, auto-dismiss on call end, "Open in <provider>" button
- Test (create): `tests/telephony-routing.test.ts`; modify `tests/telephony-webhook.test.ts` (notification recipient assertions); create `tests/inbound-call-popup-options.test.ts` (the repo has no DOM test environment: test the pure helper and render the header with `renderToStaticMarkup`, as `tests/phone-token-help.test.ts` does)

**Interfaces:**
- Produces (from `@/lib/server/telephony-routing`):
  ```ts
  export async function teamMemberUserIds(tenantId: string, teamId: string): Promise<string[]>;  // primary team (User."teamId") ∪ TeamMember (the same union call-queues.ts uses), max 25
  export function teamForInboundNumber(config: Record<string, unknown>, toNumber: string | null): TeamTelephony | null; // only when enableTeamAssignment
  export type PopupRecipients = { userIds: string[]; reason: "agent-mapping" | "team-number" | "lead-owner" | "queue-team" | "admins" };
  export async function resolveInboundPopupRecipients(tenantId: string, config: Record<string, unknown>, call: { agentUserId: string | null; leadId: string | null; toNumber: string | null }): Promise<PopupRecipients>;
  export function externalPopupUrl(config: Record<string, unknown>, call: { callLogId: string; fromNumber: string; leadId: string | null }): string | null;
  ```
  - `INBOUND_CALL` notification `data` gains `popup: { hideClose: boolean; externalUrl: string | null; providerName: string }`.
- Consumes: T1 (`normalizeTeamTelephony`), T6 (`findSingleLeadByPhone` result already on the call row as `leadId`), `TENANT_ADMIN_ROLE_SQL` (`@/lib/tenant-admin`), `createUserNotification`.

Recipient order (first non-empty wins; every user id is checked to belong to the tenant):
1. **agent-mapping:** the provider named an agent that maps to a user (`call.agentUserId`, set by `ingestCallUpdate`/Plivo routing) → that user.
2. **team-number:** team assignment on and `toNumber` is a team's inbound number → the lead owner if they are a member of that team, else all team members.
3. **lead-owner:** the call is linked to a lead with an owner → the owner.
4. **queue-team:** `defaultCallQueueTeamId` set → its members.
5. **admins:** `select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and ${TENANT_ADMIN_ROLE_SQL} order by u."createdAt" limit 25`, plus the same deactivated-user filter the Settings › Users list uses (read `listUsersForTenant` for the column; add none if users can't be deactivated).

- [ ] **Step 1: failing tests.** `tests/telephony-routing.test.ts`:

```ts
it.each([
  ["mapped agent", { agentUserId: "u-agent", leadId: "lead-1", toNumber: null }, {}, { userIds: ["u-agent"], reason: "agent-mapping" }],
  ["lead owner", { agentUserId: null, leadId: "lead-1", toNumber: null }, {}, { userIds: ["owner-1"], reason: "lead-owner" }],
  ["queue team", { agentUserId: null, leadId: null, toNumber: null }, { defaultCallQueueTeamId: "team-q" }, { userIds: ["q-1", "q-2"], reason: "queue-team" }],
  ["admins", { agentUserId: null, leadId: null, toNumber: null }, {}, { userIds: ["admin-1"], reason: "admins" }],
])("sends the popup to the %s", async (_label, call, config, expected) => {
  primeDb({ leadOwner: "owner-1", teamMembers: { "team-q": ["q-1", "q-2"] }, admins: ["admin-1"], tenantUsers: ["u-agent", "owner-1", "q-1", "q-2", "admin-1"] });
  expect(await resolveInboundPopupRecipients("tenant-1", config, call)).toEqual(expected);
});

it("rings the team of the dialled number first, preferring the lead owner when they are on it", async () => {
  const config = { enableTeamAssignment: true, teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "+918045000001", agentPanelUrl: "" }] };
  primeDb({ leadOwner: "s-2", teamMembers: { "team-s": ["s-1", "s-2"] }, tenantUsers: ["s-1", "s-2"] });
  expect(await resolveInboundPopupRecipients("tenant-1", config, { agentUserId: null, leadId: "lead-1", toNumber: "+918045000001" })).toEqual({ userIds: ["s-2"], reason: "team-number" });
  primeDb({ leadOwner: "other", teamMembers: { "team-s": ["s-1", "s-2"] }, tenantUsers: ["s-1", "s-2", "other"] });
  expect(await resolveInboundPopupRecipients("tenant-1", config, { agentUserId: null, leadId: "lead-1", toNumber: "+918045000001" })).toEqual({ userIds: ["s-1", "s-2"], reason: "team-number" });
});

it("ignores team numbers while team assignment is off", async () => { /* enableTeamAssignment false → lead-owner */ });
it("ignores a mapped agent who has left the workspace", async () => { /* agentUserId not in tenantUsers → next rule */ });

it("builds the external popup URL with escaped values, https only", () => {
  expect(externalPopupUrl({ useExternalAgentPopupUrl: true, agentPopupUrl: "https://crm-pop.example.com/c?phone={{phone}}&id={{call.id}}&lead={{lead.id}}" }, { callLogId: "log 1", fromNumber: "+919876543210", leadId: null }))
    .toBe("https://crm-pop.example.com/c?phone=%2B919876543210&id=log%201&lead=");
  expect(externalPopupUrl({ useExternalAgentPopupUrl: true, agentPopupUrl: "javascript:alert(1)" }, { callLogId: "x", fromNumber: "", leadId: null })).toBeNull();
  expect(externalPopupUrl({ useExternalAgentPopupUrl: false, agentPopupUrl: "https://x.example.com" }, { callLogId: "x", fromNumber: "", leadId: null })).toBeNull();
});
```

In `tests/telephony-webhook.test.ts` add: a new inbound call with no mapping and a linked lead notifies the lead owner (not the oldest user); `enableAgentPopup: false` creates **no** `INBOUND_CALL` notification but still queues the call; `hideAgentPopupClose: true` puts `popup.hideClose: true` in the data; two queue-team members each get a notification.

`tests/inbound-call-popup-options.test.ts`: move the popup's header actions into an exported `InboundCallPopupActions({ popup, onDismiss })` component and add a pure `shouldAutoDismiss(popup, callView)` in `src/lib/telephony-popup.ts`. Static markup with `popup.hideClose` has no `aria-label="Dismiss incoming call"`; with `popup.externalUrl` it has an "Open in Exotel" link with `target="_blank"` and `rel="noopener noreferrer"`; `shouldAutoDismiss({ hideClose: true }, { terminal: true })` is true, and false while the call is ringing or when `hideClose` is off.

- [ ] **Step 2: implement.** In `handleNewInboundCall(actor, tenantId, config, callLog, status)`:

```ts
if (callLog.direction !== "INBOUND") return;
const phoneNumber = callLog.fromNumber ? String(callLog.fromNumber) : null;
if (!phoneNumber) return;
const context = await getInboundCallerContextForTenant({ id: actor.id, tenantId }, phoneNumber);
if (config?.enableAgentPopup !== false) {
  const recipients = await resolveInboundPopupRecipients(tenantId, config ?? {}, {
    agentUserId: (callLog.metadata as any)?.routedUserId ?? null, leadId: callLog.leadId ? String(callLog.leadId) : null, toNumber: callLog.toNumber ? String(callLog.toNumber) : null,
  });
  const popup = { hideClose: !!config?.hideAgentPopupClose, externalUrl: externalPopupUrl(config ?? {}, { callLogId: String(callLog.id), fromNumber: phoneNumber, leadId: callLog.leadId ? String(callLog.leadId) : null }), providerName: providerDisplayName(config) };
  for (const userId of recipients.userIds) {
    await createUserNotification({ tenantId, userId, title: "Incoming call", message: context.leadMatches[0] ? `${context.leadMatches[0].name} · ${phoneNumber}` : phoneNumber,
      data: { type: "INBOUND_CALL", callLogId: callLog.id, context, popup, routedBy: recipients.reason }, category: "CALLS" }).catch(() => undefined);
  }
}
// queue routing below unchanged
```

`metadata.routedUserId` is set by `ingestCallUpdate` (the mapped agent's user id) and by Plivo's `syncPlivoEvent` (`route.agentId` when the route came from an agent mapping or owner). Note the popup is built **per user**, so a lead with field permissions is still masked by the popup's own `/agent-popup` fetches (unchanged). `providerDisplayName(config)`: `"Plivo"` or `customProviderName || "your phone system"`.

`inbound-call-popup-provider.tsx`: carry `popup` from `item.data.popup` into the queue item. When `popup.hideClose`, don't render the dismiss button; poll `GET /integrations/telephony/call-logs/<callLogId>` every 5 s (reuse `nextPollDelayMs` from `@/lib/active-call` for back-off; stop after it returns null) and dismiss when `terminal` is true; quick actions (Assign to me, Create task, open the lead) still dismiss as today. When `popup.externalUrl`, render `<Button asChild variant="outline" size="sm"><a href={externalUrl} target="_blank" rel="noopener noreferrer">Open in {providerName}</a></Button>` in the header actions.

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-routing.test.ts tests/telephony-webhook.test.ts tests/inbound-call-popup-options.test.ts tests/inbound-call-actions.test.ts tests/inbound-caller-context.test.ts tests/call-queues.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files, `npx tsx scripts/call-queue-access-smoke.ts`, `npx tsx scripts/plivo-smoke.ts`.

**Manual check:** with a custom connector and no agent mappings, post an inbound call update from an existing lead's number to the secret URL: the popup appears for that lead's owner only (sign in as them in another browser); with "Hide close button" on, it has no ✕ and disappears when you post the hang-up update. Check the popup at 390 px (it keeps `w-[min(400px,calc(100vw-32px))]`) in light and dark.

---

### Task T9: Team numbers — team caller ID outbound, team-first inbound (custom and Plivo)  (size M)

**Why:** Owner decision 6: a team can have its own caller ID and its own incoming number; a rep's calls show their team's caller ID; calls to a team's number ring and pop up for that team first. "Enable team-based assignment" switches the whole feature.

**Files:**
- Modify: `src/lib/server/telephony-routing.ts` — `teamForUser`, `callerIdForUser`
- Modify: `src/lib/server/telephony-click-to-call.ts` — both branches use `callerIdForUser`
- Modify: `src/lib/server/plivo.ts` — `startPlivoCall` takes an optional `fromNumber`; `inboundPlivoTarget` takes the dialled `To` number and returns `targets: string[]`; `plivoDialXml` accepts `targets`
- Modify: `src/app/api/integrations/telephony/plivo/[tenantId]/[action]/route.ts` — answer XML caller ID from the call's `metadata.callerId`; inbound passes `form.get("To")`
- Modify: `tests/plivo-connector.test.ts`, `tests/plivo-webhook-route.test.ts`, `tests/click-to-call-custom.test.ts`, `tests/telephony-routing.test.ts`
- Docs: the Plivo bits are written up in T17

**Interfaces:**
- Produces:
  ```ts
  export async function teamForUser(tenantId: string, config: Record<string, unknown>, userId: string): Promise<TeamTelephony | null>; // primary team first, then TeamMember teams by team name; only teams with a teamTelephony row; null when assignment is off
  export async function callerIdForUser(tenantId: string, config: Record<string, unknown>, userId: string): Promise<string>; // team callerId, else outboundCallerId, else inboundNumber, else ""
  // plivo.ts
  export type PlivoInboundRoute = { leadId: string | null; agentId: string | null; target: string | null; targets: string[]; teamId: string | null };
  export async function inboundPlivoTarget(tenantId: string, config: PlivoConfig, fromNumber: string, toNumber?: string | null): Promise<PlivoInboundRoute>;
  export async function startPlivoCall(tenantId: string, config: PlivoConfig, agentNumber: string, customerNumber: string, callId: string, fromNumber?: string | null): Promise<…>;
  // PlivoDialOptions gains targets?: string[] (simultaneous ring, max 10); target stays for one number
  ```
- Consumes: T8 (`teamMemberUserIds`, `teamForInboundNumber`), T5 (`resolveAgentForUser`).

Plivo inbound with team assignment on and `To` = a team's number: the lead owner if they're on the team (their phone, as today), else **all team members' phones at once** (`<Dial>` with several `<Number>`; Plivo connects the first to answer), max 10, each through `plivoAgentPhoneForUser` (so a mapping phone wins and the Plivo number itself is never dialled). If nobody answers, the existing fallback to the default agent phone runs unchanged. The caller ID shown to the agent on an inbound call is the dialled team number.

- [ ] **Step 1: failing tests.** In `tests/telephony-routing.test.ts`:

```ts
it("uses the rep's team caller ID, else the workspace caller ID", async () => {
  const config = { enableTeamAssignment: true, outboundCallerId: "+918045000000", teamTelephony: [{ teamId: "team-s", callerId: "+918045000001", inboundNumber: "", agentPanelUrl: "" }] };
  primeDb({ primaryTeam: { "u-1": "team-s" }, memberTeams: {} });
  expect(await callerIdForUser("tenant-1", config, "u-1")).toBe("+918045000001");
  primeDb({ primaryTeam: {}, memberTeams: {} });
  expect(await callerIdForUser("tenant-1", config, "u-2")).toBe("+918045000000");
  expect(await callerIdForUser("tenant-1", { ...config, enableTeamAssignment: false }, "u-1")).toBe("+918045000000");
});
it("falls back to a secondary team that has a caller ID", async () => { /* primary team without row; TeamMember team with row → its callerId */ });
```

In `tests/click-to-call-custom.test.ts`: the request's `{{callerId}}` and the call log's `fromNumber` are the team caller ID. In `tests/plivo-connector.test.ts`: `startPlivoCall(…, "+918045000001")` sends `from: "+918045000001"`; `inboundPlivoTarget(tenant, config, from, "+918045000001")` returns `targets` = the two team members' phones and `teamId`; `plivoDialXml` with `targets` renders two `<Number>` elements. In `tests/plivo-webhook-route.test.ts`: the outbound answer XML uses the call's `metadata.callerId`; an inbound call to a team number dials both members and its `callerId` attribute is the team number.

- [ ] **Step 2: implement.** In click-to-call, replace the T5 placeholder: `const callerId = await callerIdForUser(user.tenantId!, config, user.id);`. Plivo branch: `fromNumber: plivo.normalizePhone(callerId, countryCode)` in the logged row, `metadata.callerId`, and `startPlivoCall(tenantId, config, agentNumber, customerNumber, callId, callerId)`. In `startPlivoCall`: `const from = normalizePhone(fromNumber || config.outboundCallerId || config.inboundNumber, countryCode)`. In the Plivo route's outbound answer branch: `callerId: normalizePhone(call?.metadata?.callerId || config.outboundCallerId || config.inboundNumber, countryCode)` (the call row is already loaded there — check, else `findPlivoCall`). Inbound: `inboundPlivoTarget(tenantId, config, form.get("From") ?? "", form.get("To"))`; when `route.targets.length > 1` render `plivoDialXml(tenantId, { targets: route.targets, … callerId: normalizePhone(form.get("To"), countryCode) })`; store `metadata.teamId` and `metadata.routedUserId` (owner when the owner was rung; none for a team ring) via `syncPlivoEvent`'s `metadata` option.

`plivoDialXml`: `const numbers = (options.targets?.length ? options.targets : [options.target]).slice(0, 10).map((n) => \`<Number>${escapeXml(n)}</Number>\`).join("")`.

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-routing.test.ts tests/click-to-call-custom.test.ts tests/click-to-call.test.ts tests/plivo-connector.test.ts tests/plivo-webhook-route.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files, `npx tsx scripts/plivo-smoke.ts` and `npx tsx scripts/voice-bot-calls-smoke.ts` (it drives Plivo answer/dial XML).

**Manual check:** (after T14 adds the editor) give "Admissions" a caller ID; a rep in Admissions calls a lead → the dialler request / Plivo call shows the Admissions number; a rep in no team shows the workspace caller ID.

---

### Task T10: Migration 0168 + disposition push to the provider  (size M)

**Why:** "Call Disposition" settings exist but nothing sends them. When a rep logs an outcome for a custom-connector call, the provider should receive it (many diallers close the agent's "wrap-up" with it). It must not hold the rep up, must retry, must keep secrets out of the outbox, and must go through the SSRF-safe transport.

**Files:**
- Create: `migrations/0168_telephony_disposition_push.sql`
- Create: `src/lib/server/telephony-disposition-push.ts`
- Modify: `src/lib/server/dispositions.ts` — `logCallDispositionForTenant` enqueues the push
- Modify: `src/lib/server/webhook-outbox.ts` — `processWebhookOutboxRow` dispatches `TELEPHONY_DISPOSITION` rows
- Modify: `src/lib/server/telephony-secrets.ts` — already covers `callDispositionHeaders` (T3); nothing new unless T3 skipped it
- Test (create): `tests/telephony-disposition-push.test.ts`; modify `tests/webhook-outbox.test.ts` (dispatch)

**Interfaces:**
- Produces:
  ```ts
  export const TELEPHONY_DISPOSITION_EVENT = "TELEPHONY_DISPOSITION";
  export async function enqueueDispositionPush(tenantId: string, input: { dispositionId: string; callLogId: string }, client?: Queryable): Promise<string | null>; // outbox id, or null when the workspace doesn't push
  export async function deliverDispositionPush(row: { id: string; tenantId: string; payload: { dispositionId: string; callLogId: string }; retryCount: number }): Promise<void>;
  export async function buildDispositionRequest(tenantId: string, config: Record<string, unknown>, dispositionId: string, options?: { dryRun?: boolean }): Promise<BuiltProviderRequest>; // also used by the Test tab
  ```
  - Extra tokens available in the disposition template: `disposition.name`, `disposition.notes`, `disposition.nextAction`, `disposition.callbackAt` (ISO), `disposition.interestLevel`, `disposition.reasonLost`, `call.providerId`, `call.status`, `call.direction`, `call.duration` — plus everything from T4 (`call.id`, lead, agent = the user who logged it, caller ID = the call's CRM-side number).
  - Call log `metadata.dispositionPush = { status: "QUEUED" | "SENT" | "FAILED", attempts, httpStatus, at }`.
- Consumes: T4 (`buildTelephonyTokens`, `buildProviderRequest`), T5 (`sendTelephonyRequest`, `resolveAgentForUser`), T3 (config fields `callDisposition*`).

When it pushes: the workspace's provider kind is `custom`, settings are active, `callDispositionEnabled` is true, `callDispositionUrl` is set, the disposition has a `callLogId`, and that call's `provider` is not `plivo`.

- [ ] **Step 1: migration.** `migrations/0168_telephony_disposition_push.sql`:

```sql
-- A call outcome pushed to the workspace's dialler goes through the webhook outbox (claim, lease,
-- retries, suspension cut-offs and the worker are shared). Such a row has neither a subscription
-- nor an automation: it carries only the disposition id, and the URL, headers and body are built
-- from the workspace's telephony settings when it is sent, so no credentials are copied here.
alter table "WebhookOutbox" drop constraint if exists "WebhookOutbox_destination_check";
alter table "WebhookOutbox" add constraint "WebhookOutbox_destination_check"
  check (
    "subscriptionId" is not null
    or ("automationId" is not null and "targetUrl" is not null)
    or ("eventType" = 'TELEPHONY_DISPOSITION' and payload ? 'dispositionId')
  ) not valid;
create index if not exists "WebhookOutbox_telephony_disposition_idx"
  on "WebhookOutbox" ("tenantId", "createdAt" desc) where "eventType" = 'TELEPHONY_DISPOSITION';
```

- [ ] **Step 2: failing tests.** `tests/telephony-disposition-push.test.ts` (mock `@/lib/db/query`, `@/lib/server/telephony-transport`, `@/lib/server/phone`):

```ts
const config = {
  provider: "custom", callDispositionEnabled: true,
  callDispositionUrl: "https://dialer.example.com/dispose", callDispositionMethod: "POST", callDispositionRequestType: "FORM",
  callDispositionTemplate: "callid={{call.providerId}}&disposition=@disposition&ref={{call.id}}&notes={{disposition.notes}}",
  callDispositionHeaders: [{ key: "HTTP_AUTHORIZATION", value: sealSecret("tok-1") }],
};

it("queues nothing when the workspace doesn't push", async () => {
  db.queryOne.mockResolvedValueOnce({ config: { ...config, callDispositionEnabled: false }, isActive: true });
  expect(await enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" })).toBeNull();
  expect(db.execute).not.toHaveBeenCalled();
});

it("queues only the ids, never the URL or headers", async () => {
  db.queryOne.mockResolvedValueOnce({ config, isActive: true }).mockResolvedValueOnce({ provider: "custom" });
  await enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" });
  const [sql, params] = db.execute.mock.calls.find(([text]) => String(text).includes('insert into "WebhookOutbox"'))!;
  expect(String(sql)).toContain("'TELEPHONY_DISPOSITION'");
  expect(JSON.stringify(params)).not.toContain("dialer.example.com");
  expect(JSON.stringify(params)).not.toContain("tok-1");
});

it("sends the outcome with the provider's call id and the decrypted header", async () => {
  primeDelivery({ config, disposition: { id: "d-1", name: "Interested", notes: "call me", callLogId: "log-1", createdBy: "user-1" }, call: { id: "log-1", providerCallId: "MC-9", status: "completed", direction: "OUTBOUND", duration: 95, fromNumber: "+918045000000", leadId: "lead-1" } });
  transport.sendTelephonyRequest.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers(), text: "ok", truncated: false });
  await deliverDispositionPush({ id: "ob-1", tenantId: "tenant-1", payload: { dispositionId: "d-1", callLogId: "log-1" }, retryCount: 0 });
  const [url, init] = transport.sendTelephonyRequest.mock.calls[0];
  expect(url).toBe("https://dialer.example.com/dispose");
  expect(init.headers).toMatchObject({ HTTP_AUTHORIZATION: "tok-1", "Content-Type": "application/x-www-form-urlencoded" });
  expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ callid: "MC-9", disposition: "Interested", ref: "log-1", notes: "call me" });
  expect(lastOutboxUpdate()).toMatchObject({ status: "DELIVERED", httpStatus: 200 });
  expect(lastCallMetadataPatch()).toMatchObject({ dispositionPush: { status: "SENT", attempts: 1, httpStatus: 200 } });
});

it("retries a failure with back-off, then gives up after 5 attempts", async () => { /* 500 → PENDING, nextRetryAt ≈ +1 min, retryCount 1; retryCount 4 + 500 → FAILED, metadata FAILED */ });
it("treats a redirect as a failure", async () => { /* status 302 ok false → retry */ });
it("cancels when the settings no longer push", async () => { /* callDispositionEnabled false at send time → CANCELLED, no request */ });
it("is not retried after the SSRF guard refuses the address", async () => { /* transport rejects UnsafeDestinationError → FAILED immediately */ });
```

In `tests/webhook-outbox.test.ts`: a claimed row with `eventType: "TELEPHONY_DISPOSITION"` and no `targetUrl` calls `deliverDispositionPush` and not `deliverOne`.

- [ ] **Step 3: implement.** Enqueue (in `logCallDispositionForTenant`, after the `CallDisposition` insert, before the automation trigger):

```ts
if (input.callLogId) {
  const { enqueueDispositionPush } = await import("@/lib/server/telephony-disposition-push");
  await enqueueDispositionPush(tenantId, { dispositionId: row!.id, callLogId: input.callLogId }).catch(() => undefined);
}
```

`enqueueDispositionPush` inserts `("tenantId", "subscriptionId" null, "eventType" 'TELEPHONY_DISPOSITION', "eventVersion" 1, payload {dispositionId, callLogId}, status 'PENDING', "retryCount" 0, "nextRetryAt" now, "attemptLog" '[]')` and patches the call's `metadata.dispositionPush = { status: "QUEUED", attempts: 0 }`. `processWebhookOutboxRow`: `if (claimed.eventType === "TELEPHONY_DISPOSITION") await deliverDispositionPush(claimed); else if (claimed.targetUrl) …; else deliverOne(claimed);` (the claim already returns `eventType` and `payload`).

`deliverDispositionPush`: load settings (`queryOneAsSystem` by tenant, type TELEPHONY) and re-check "when it pushes" (else `CANCELLED`); `buildDispositionRequest` loads the disposition (`CallDisposition` joined to `DispositionOutcome` for the name), the call log, the lead/opportunity (raw tenant-scoped reads: this is the worker, and the rep who logged it was already access-checked), the logging user as agent via `resolveAgentForUser`, opens headers with `openClickToCallHeaders(config.callDispositionHeaders)` and the API key; then `sendTelephonyRequest(url, { method, headers, body }, { timeoutMs: 15_000, maxResponseBytes: 2048 })`. Success = 2xx. Retry minutes `[1, 5, 30, 120]`, max 5 attempts; `UnsafeDestinationError` → `FAILED` at once. Each attempt appends `{ at, status, code, durationMs }` to `attemptLog`; `responseBody` keeps at most 500 chars. Run inside `runWithTenantContext({ tenantId, userId: null, roleId: null })`.

- [ ] **Step 4: verify.** `npm run db:migrate:local`; `npx vitest run tests/telephony-disposition-push.test.ts tests/webhook-outbox.test.ts tests/call-center.test.ts`; `npx tsc --noEmit -p . --incremental false`; `npx eslint` on changed files; `npx tsx scripts/automation-step-handlers-smoke.ts` (shares the outbox) and `npx tsx scripts/tenant-suspend-audit-smoke.ts` (suspension cut-offs over the outbox).

**Manual check:** with disposition push on and a request-bin URL, log an outcome for a custom-connector call: within a minute the bin receives the form with the provider call id and outcome name; the call's row in Settings › recent calls shows "Outcome sent" (T13 shows `dispositionPush.status`).

---

### Task T11: Agent panel — wrapper frame route, headers, dock  (size M)

**Why:** "Agent Panel" settings exist but no panel is ever shown. Reps should have the provider's web softphone/agent panel inside the CRM, with the microphone and autoplay it needs, without loosening the CRM's own CSP for every page.

**Files:**
- Create: `src/app/api/integrations/telephony/agent-panel/route.ts` (GET: the signed-in user's panel settings)
- Create: `src/app/api/integrations/telephony/agent-panel/frame/route.ts` (GET: the wrapper HTML document)
- Create: `src/lib/server/telephony-agent-panel.ts` — `agentPanelForUser`, `agentPanelFrameHtml`, `agentPanelFrameHeaders`
- Create: `src/components/telephony/agent-panel-dock.tsx`
- Modify: `src/components/layout/dashboard-layout.tsx` — mount `<AgentPanelDock />` once
- Modify: `next.config.ts` — exclude the frame path from the general header rule
- Modify: `deploy/vps/caddy/Caddyfile` — exclude the frame path from `@appPages`
- Test (create): `tests/telephony-agent-panel.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type AgentPanelView = { enabled: false } | { enabled: true; title: string; width: number; height: number; frameUrl: "/api/integrations/telephony/agent-panel/frame" };
  export async function agentPanelForUser(user: TenantUser): Promise<{ view: AgentPanelView; panelUrl: string | null; permissions: Array<"microphone" | "autoplay"> }>;
  export function agentPanelFrameHeaders(panelOrigin: string, permissions: Array<"microphone" | "autoplay">): Record<string, string>;
  export function agentPanelFrameHtml(panelUrl: string, title: string, permissions: Array<"microphone" | "autoplay">): string;
  ```
  - `GET /api/integrations/telephony/agent-panel` → `AgentPanelView` (never the panel URL).
  - `GET /api/integrations/telephony/agent-panel/frame` → `text/html` wrapper, or a small plain "Phone panel isn't set up" HTML with the CRM's default CSP when disabled.
- Consumes: T3 (`agentPanelEnabled`, `agentPanelUrl`, `agentPanelTitle`, `agentPanelWidth`, `agentPanelHeight`, `agentPanelPermissions`), T9 (`teamForUser` → team `agentPanelUrl` override), T5 (`resolveAgentForUser` for `{{agent.id}}`, `{{agent.extension}}`, `{{agent.email}}`, `{{agent.name}}`, `{{agent.phone.*}}` in the panel URL, URL-escaped).

A workspace saved before `agentPanelEnabled` existed reads it as `Boolean(agentPanelUrl)`. Panel URL tokens are rendered with `renderTokens(…, { escape: "url" })` from a token set built by `phoneTokenSet("agent.phone", …)` plus the agent fields; any `{{…}}` left unresolved becomes empty. `agentPanelPermissions` is read as a list and filtered to `microphone` and `autoplay` (old text "microphone; autoplay" parses to both).

- [ ] **Step 1: failing tests.** `tests/telephony-agent-panel.test.ts`:

```ts
it("emits only the panel's origin in the frame's CSP and permissions policy", () => {
  const headers = agentPanelFrameHeaders("https://softphone.example.com", ["microphone", "autoplay"]);
  expect(headers["Content-Security-Policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-src https://softphone.example.com; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
  expect(headers["Permissions-Policy"]).toBe('microphone=(self "https://softphone.example.com"), autoplay=(self "https://softphone.example.com"), camera=(), geolocation=()');
  expect(headers["X-Frame-Options"]).toBe("SAMEORIGIN");
  expect(headers["Cache-Control"]).toBe("no-store");
});

it("renders an escaped iframe with only the allowed permissions", () => {
  const html = agentPanelFrameHtml('https://softphone.example.com/agent?ext=201&x="><script>', "Phone <1>", ["microphone"]);
  expect(html).toContain('allow="microphone"');
  expect(html).toContain('sandbox="allow-scripts allow-same-origin allow-forms allow-popups"');
  expect(html).toContain('referrerpolicy="no-referrer"');
  expect(html).not.toContain("<script>");
  expect(html).toContain("Phone &lt;1&gt;");
});

it("resolves the team's panel URL with the agent's extension, https only", async () => {
  primeSettings({ agentPanelEnabled: true, agentPanelUrl: "https://softphone.example.com/agent?ext={{agent.extension}}", enableTeamAssignment: true,
    teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "", agentPanelUrl: "https://sales-phone.example.com/a?ext={{agent.extension}}&e={{agent.email}}" }],
    userAgentMappings: [{ userId: "user-1", phoneNumber: "", agentId: "201" }] }, { primaryTeam: "team-s" });
  const result = await agentPanelForUser({ id: "user-1", tenantId: "tenant-1", email: "r a@example.com" } as any);
  expect(result.panelUrl).toBe("https://sales-phone.example.com/a?ext=201&e=r%20a%40example.com");
  expect(result.view).toMatchObject({ enabled: true, width: 420, height: 620, frameUrl: "/api/integrations/telephony/agent-panel/frame" });
});

it("is disabled for a non-https or missing URL, and when the setting is off", async () => { /* http://…, "", agentPanelEnabled false → { enabled: false } and panelUrl null */ });

it("the frame route sends the wrapper headers and requires a signed-in user", async () => { /* GET with requireCurrentUser mocked → 200, content-type text/html, CSP from agentPanelFrameHeaders; unauthenticated → 401 */ });

it("next.config keeps the app CSP off the frame route and on everything else", async () => {
  const rules = await (await import("../next.config")).default.headers!();
  const general = rules.find((rule) => rule.headers.some((header) => header.key === "Content-Security-Policy" && header.value.includes("frame-ancestors 'none'")))!;
  expect(general.source).toBe("/:path((?!f/|public-form/|api/integrations/telephony/agent-panel/frame).*)*");
});
```

(For the last case, asserting that the negative lookahead names the frame path is enough; the manual check proves it in a browser.)

- [ ] **Step 2: implement.**

```ts
export function agentPanelFrameHeaders(panelOrigin: string, permissions: Array<"microphone" | "autoplay">) {
  const origin = new URL(panelOrigin).origin; // re-parsed: never a path, quote or space
  const allow = (feature: string) => (permissions.includes(feature as never) ? `${feature}=(self "${origin}")` : `${feature}=()`);
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${origin}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
    "Permissions-Policy": `${allow("microphone")}, ${allow("autoplay")}, camera=(), geolocation=()`,
    "X-Frame-Options": "SAMEORIGIN",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
}
```

`agentPanelFrameHtml` escapes the URL and title with the existing `escapeToken(value, "html")` and writes a full-bleed iframe (`html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}`). The frame route: `requireCurrentUser(request)` (the same-origin iframe sends the session cookie), `assertTenantModule(user, "TELEPHONY")`, `agentPanelForUser`, then `new Response(html, { headers })`.

`next.config.ts`: change the general rule's source to `"/:path((?!f/|public-form/|api/integrations/telephony/agent-panel/frame).*)*"` and add a comment that the frame route sets its own headers (a narrow `frame-src` for the workspace's panel host) and must not get the app-wide CSP.

`Caddyfile`:

```
	@appPages not path /f/* /public-form/* /api/public/forms/* /api/integrations/telephony/agent-panel/frame
```

(the frame route's own headers then pass through untouched; Caddy keeps adding its CSP everywhere else).

`AgentPanelDock` (client): fetch `/integrations/telephony/agent-panel` once after sign-in (skip if the TELEPHONY module is off: use `useModuleEnabled("TELEPHONY")`); when enabled render a launcher button ("Phone", `Headset` icon, `aria-expanded`, bottom-left above the active-call chip) that toggles a docked, non-modal `<aside aria-label={title}>` of `width × height` clamped to `min(width, 100vw - 32px)` × `min(height, 100dvh - 6rem)`, containing `<iframe src={frameUrl} title={title} allow="microphone; autoplay" className="size-full" />`. **Keep the iframe mounted when the panel is collapsed** (hide it with `hidden`/CSS, don't unmount), so a call in progress isn't dropped. Minimise/close buttons have accessible names; the dock follows 27_UI_DESIGN_STANDARD layer order (below dialogs, same level as the inbound popup; it sits bottom-left so it doesn't cover the popup at bottom-right).

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-agent-panel.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files. Run `npm run build` once (next.config change) and `curl -sI http://localhost:3000/api/integrations/telephony/agent-panel/frame -H "cookie: token=<a session>"` against `npm run start`: exactly one `Content-Security-Policy` header, the frame one. `curl -sI http://localhost:3000/dashboard` still has the default CSP.

**Manual check:** set the panel URL to a public https page that asks for the microphone (e.g. a WebRTC mic-test page that allows framing); open the dock on a lead page, allow the microphone when the browser asks, collapse and reopen the dock (the page inside keeps its state). Check 1440 px and 390 px (the dock fits within the viewport), light and dark. In production, verify with `curl -sI https://<domain>/api/integrations/telephony/agent-panel/frame` that Caddy did not replace the CSP.

---

### Task T12: Settings UI — provider picker, tabs shell, Numbers & agents (mapping table), Compliance & queues  (size M)

**Why:** Owner decision 5: pick the provider first, see only its fields, then six tabs instead of the 13-item dropdown. The user-agent mapping must be a table anyone can edit. Duplicated number fields go away.

**Layout (all tasks T12–T15 build into this):**

```
Phone system
┌ Provider ───────────────────────────────────────────────┐
│ (•) Plivo   ( ) Custom (HTTP) connector      [Enabled ⏻] │
│ Provider fields:                                         │
│   Plivo  → Auth ID, Auth Token, ring time, unavailable   │
│            message, recording, Test connection, Plivo    │
│            Application URLs                              │
│   Custom → Name, Click-to-call request (T13), After the  │
│            call: send the outcome (T13)                  │
└──────────────────────────────────────────────────────────┘
[Numbers & agents] [Call updates*] [Agent panel & popup] [Teams] [Compliance & queues] [Test]
                    * custom only
                                                         [Save phone system]
Recent calls (unchanged table)
```

- **Numbers & agents:** inbound number, caller ID (outbound), default agent phone (each once); for custom also "Customer phone format" and "Agent phone format" (Plivo always sends E.164, so it doesn't show them); the agent table (user · phone · agent id/extension).
- **Compliance & queues:** quiet hours, do-not-call list, recording retention, default call-queue team (moved unchanged; the native `<select>` becomes the shared `SelectField`).

**Files:**
- Modify: `src/app/dashboard/settings/integrations/section-phone-system.tsx` — becomes the shell: provider card, `SettingsSections` (label "Phone system section", `urlKey="phoneTab"`), save bar, recent calls
- Create: `src/app/dashboard/settings/integrations/phone-system/telephony-draft.ts` — `TelephonyDraft`, `draftFromServer`, `draftToPayload`, `PHONE_SYSTEM_TABS`
- Create: `.../phone-system/provider-card.tsx` (picker + Plivo fields moved from the old `plivo` section; custom fields are placeholders filled by T13)
- Create: `.../phone-system/tab-numbers-agents.tsx`, `.../phone-system/agent-mapping-table.tsx`
- Create: `.../phone-system/tab-compliance-queues.tsx` (moved from the old `compliance` and `queueRouting` sections)
- Modify: `src/app/dashboard/settings/integrations/use-integrations-settings.tsx` — typed `TelephonyDraft` state from `draftFromServer`; `handleSaveTelephony` sends `draftToPayload`; load workspace users (`GET /users`, the same list Settings › Users uses) for the mapping table; remove `telephonySection` state
- Test (create): `tests/telephony-draft.test.ts`, `tests/phone-system-ui.test.ts` (static markup)

**Interfaces:**
- Produces:
  ```ts
  export type TelephonyDraft = { providerKind: TelephonyProviderKind | null; customProviderName: string; isActive: boolean; /* … every saved settings field, with userAgentMappings: UserAgentMapping[], callStatusMappings: StatusMapping[], teamTelephony: TeamTelephony[], clickToCallHeaders: Array<{ key: string; value: string }>, connectorApiKey: string, hasConnectorApiKey: boolean, callUpdateUrl: string | null */ };
  export function draftFromServer(response: { config?: Record<string, unknown>; isActive?: boolean; callUpdateUrl?: string | null }): TelephonyDraft;
  export function draftToPayload(draft: TelephonyDraft): Record<string, unknown>; // provider: "plivo" | "custom" | ""; never sends webhookSecret*, hasPlivoAuthToken, hasConnectorApiKey, callUpdateUrl
  export const PHONE_SYSTEM_TABS: Array<{ id: "numbers" | "call-updates" | "panel-popup" | "teams" | "compliance" | "test"; label: string; customOnly?: boolean }>;
  export function phoneSystemTabs(kind: TelephonyProviderKind | null): typeof PHONE_SYSTEM_TABS;
  export function AgentMappingTable(props: { rows: UserAgentMapping[]; users: Array<{ id: string; name: string; email: string }>; onChange: (rows: UserAgentMapping[]) => void; showAgentId: boolean }): JSX.Element;
  ```
- Consumes: T1 types, T3 response (`callUpdateUrl`, `hasConnectorApiKey`), `SettingsSections` (`@/components/layout/settings-sections`), `SelectField` (`@/components/voice-bots/builder/select-field`), `RadioGroup` (`@/components/ui/radio-group`), `Table` components.

- [ ] **Step 1: failing tests.** `tests/telephony-draft.test.ts`:

```ts
it("reads an old universal workspace as the custom connector and keeps its name", () => {
  const draft = draftFromServer({ config: { provider: "exotel", userAgentMappings: [{ userId: "u1", extension: "201" }], callStatusMappings: { answered: "Answered" } }, isActive: true });
  expect(draft).toMatchObject({ providerKind: "custom", customProviderName: "exotel", userAgentMappings: [{ userId: "u1", phoneNumber: "", agentId: "201" }], callStatusMappings: [{ provider: "answered", crm: "answered" }] });
});
it("never sends server-managed or display-only fields back", () => {
  const payload = draftToPayload(draftFromServer({ config: { provider: "plivo", webhookSecret: "s", previousWebhookSecret: "set", hasPlivoAuthToken: true }, isActive: true, callUpdateUrl: "https://x" }));
  for (const key of ["webhookSecret", "previousWebhookSecret", "previousWebhookSecretExpiresAt", "hasPlivoAuthToken", "hasConnectorApiKey", "callUpdateUrl", "clickToCallMode"]) expect(payload).not.toHaveProperty(key);
  expect(payload.provider).toBe("plivo");
});
it("shows Call updates only for the custom connector", () => {
  expect(phoneSystemTabs("plivo").map((tab) => tab.id)).toEqual(["numbers", "panel-popup", "teams", "compliance", "test"]);
  expect(phoneSystemTabs("custom").map((tab) => tab.id)).toEqual(["numbers", "call-updates", "panel-popup", "teams", "compliance", "test"]);
});
it("drops empty mapping rows on save but keeps half-filled ones for the server to reject", () => { /* { userId: "", phoneNumber: "", agentId: "" } dropped; { userId: "", agentId: "201" } kept */ });
```

`tests/phone-system-ui.test.ts` (static markup, like `tests/phone-token-help.test.ts`): `AgentMappingTable` renders one row per mapping with labelled controls (`aria-label="User, row 1"`, `"Agent phone, row 1"`, `"Agent id or extension, row 1"`, `"Remove row 1"`), an "Add agent" button, and hides the agent id column when `showAgentId` is false (Plivo); the provider card for `custom` renders no "Plivo Auth ID" and for `plivo` no "Click-to-call URL".

- [ ] **Step 2: implement.** The shell keeps the existing load/error/retry states (a failed load must not show editable defaults: 27_UI_DESIGN_STANDARD "Settings editor composition"). The provider picker is a `RadioGroup` of two option cards ("Plivo — native connector: calls, recordings and inbound routing handled by the CRM" / "Custom (HTTP) connector — any dialler with an HTTP API: MCube, Exotel, Knowlarity, Ozonetel…"), the Enabled switch has a visible label and `id`. Unset workspaces start with neither selected and no tabs ("Choose a provider to set up calling"). The Save button is in a footer bar under the tabs (one save for all tabs, `aria-busy` while saving; the server's error message shows in a toast and the bar). The agent table: user `SelectField` per row (users already used in another row are disabled in that row's options), phone `Input type="tel"` with the E.164 hint text "Saved with country code, e.g. +919876543210", agent id `Input` (custom only). At 390 px the table becomes stacked cards (each row a bordered group with the three labelled fields), per the standard's "Tables may scroll locally" alternative: use the stacked layout, not horizontal scroll, since it is an editor. Remove the old 13-option select and the old `virtual`, `route`, `callLog`, `click2call`, `disposition`, `panel`, `team`, `mapping`, `status` blocks; T13/T14 re-home what they held. Keep the old "Agent popup API" URL (`/api/integrations/telephony/agent-popup?phoneNumber=…`) as a read-only copy field inside T14's Agent panel & popup tab (it is a shipped contract).

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-draft.test.ts tests/phone-system-ui.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint src/app/dashboard/settings/integrations`, `node scripts/ui-integrations-settings-smoke.cjs` (update its selectors from the old select to the tabs if it used them; say so).

**Manual check:** Settings › Integrations › Phone system at 1440 px and 390 px, light and dark: picking Custom hides every Plivo field and vice versa; tab buttons are real tabs (arrow keys) on wide, a labelled select on narrow; switching tabs keeps unsaved edits; add two agent rows, save, reload → they're there with +91 numbers; `?section=phone-system&phoneTab=compliance` opens Compliance & queues directly.

---

### Task T13: Settings UI — custom request editor and the Call updates tab  (size L)

**Why:** The custom connector needs editors for everything the server now supports (method, request type, headers, API key, template with tokens, response keyword and call-id path, disposition push), and the provider needs the call-update URL, the field mapping, the status mapping and copyable samples to set up its side.

**Files:**
- Create: `.../phone-system/custom-request-editor.tsx` (used twice: click-to-call and disposition)
- Create: `.../phone-system/headers-editor.tsx`
- Create: `.../phone-system/tab-call-updates.tsx`, `.../phone-system/status-mapping-table.tsx`, `.../phone-system/field-mapping-table.tsx`
- Create: `src/components/common/sample-payload.tsx` — copyable sample block + curl (shared with T16)
- Create: `src/lib/server/telephony-samples.ts` and `src/app/api/integrations/telephony/samples/route.ts`
- Modify: `.../phone-system/provider-card.tsx`, `use-integrations-settings.tsx` (rotate call-update URL handler; signed-secret rotate handler moves here unchanged)
- Test (create): `tests/telephony-samples.test.ts`; extend `tests/phone-system-ui.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // telephony-samples.ts (server)
  export type TelephonySample = { id: "secret-json" | "secret-form" | "secret-get" | "signed-json"; title: string; method: "GET" | "POST"; contentType: string | null; body: string | null; url: string; curl: string };
  export function callUpdateSamples(input: { callUpdateUrl: string | null; signedUrl: string; fieldMap: CallUpdateFieldMap; tenantId: string }): TelephonySample[];
  // GET /api/integrations/telephony/samples → { samples: TelephonySample[] }   (admins only)
  // sample-payload.tsx (client)
  export function SamplePayload(props: { title: string; body: string | null; curl: string; language?: "json" | "form" | "text" }): JSX.Element;
  ```
- Consumes: T1 field labels/defaults, T4 `TELEPHONY_TOKEN_HELP` + `PhoneTokenHelp extraRows`, T3 rotate route, T6 normaliser (the sample body uses the configured field names, so copying it and posting it to the URL works as is).

Samples are built from the **saved** field map with one fixed fake call: `{ crmCallId: "<a real-looking uuid>", providerCallId: "MC-1001", direction: "outbound", from: "9876543210", to: "8045000000", status: "ANSWER", duration: "95", recordingUrl: "https://recordings.example.com/MC-1001.mp3", agentId: "201", startedAt: "2026-12-08 14:05:00", endedAt: "2026-12-08 14:06:35" }`. The signed sample's curl computes the signature in the shell so it really works:

```bash
BODY='{"tenantId":"<tenant id>","callId":"MC-1001","direction":"INBOUND","fromNumber":"9876543210","status":"ANSWER","duration":95}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -X POST "https://<crm>/api/integrations/telephony/webhook" -H "content-type: application/json" \
  -H "x-webhook-timestamp: $TS" -H "x-webhook-signature: $SIG" --data "$BODY"
```

The secret-URL samples embed the real `callUpdateUrl` (the admin is the only viewer), the form one uses `--data-urlencode` per field, the GET one puts the fields in the query.

Tab contents:
- **Provider card (custom):** Name ("Shown on call activities, e.g. MCube"); **Click-to-call request**: URL (`type="url"`, https hint), Method (`SelectField` GET/POST), Request type (`SelectField` JSON / Form / Query; choosing GET switches it to Query and disables the others with the reason as help text), Headers (`HeadersEditor`: key/value rows, value `type="password"` with a show toggle per row, "Add header"), API key (`type="password"`, "Saved. Leave blank to keep it." when `hasConnectorApiKey`; help: "Use it as {{connector.apiKey}} in the URL, fields or a header"), Body/fields template (monospace `Textarea`, with `PhoneTokenHelp context="clickToCall" extraRows={TELEPHONY_TOKEN_HELP}` and Insert buttons inserting at the cursor), Success word (old "Response Keyword"), Provider call id path ("Where the dialler's call id is in its answer, e.g. callid or data.call_id"). **After the call: send the outcome** (disclosure, switch `callDispositionEnabled`): the same editor for the disposition request, its help listing the `disposition.*` tokens.
- **Recent calls** (the table under the tabs): add a small "Outcome sent" / "Outcome not sent" badge from `metadata.dispositionPush.status` and show `unmappedStatus` as "Unmapped status: <WORD>" so admins can spot words to add.
- **Call updates (custom only):** the secret URL in a read-only `ApiBox` with Copy and "Get a new URL" (confirm dialog: "The old URL stops working at once. Update your dialler with the new one."); the field mapping table (CRM field label · provider field name input, placeholder = default); the status mapping table (provider word input · CRM status `SelectField` · remove; "Add status"; "Reset to the standard list"; help: "Matched without regard to case. A word not listed keeps the call's current status."); the samples (`SamplePayload` for secret-json, secret-form, secret-get); a disclosure "Signed JSON endpoint (advanced)" holding the old Webhook Signing Secret block (rotate, previous-secret note) and the signed-json sample.

- [ ] **Step 1: failing tests.** `tests/telephony-samples.test.ts`:

```ts
it("builds secret-URL samples with the workspace's field names, and they parse back to the same call", () => {
  const fieldMap = { ...DEFAULT_CALL_UPDATE_FIELD_MAP, providerCallId: "callid", status: "dialstatus", from: "callfrom" };
  const samples = callUpdateSamples({ callUpdateUrl: "https://crm.example.com/api/integrations/telephony/webhook/u/s/t", signedUrl: "https://crm.example.com/api/integrations/telephony/webhook", fieldMap, tenantId: "tenant-1" });
  const form = samples.find((sample) => sample.id === "secret-form")!;
  const parsed = parseCallUpdateRequest({ method: "POST", contentType: form.contentType!, rawBody: form.body!, query: new URLSearchParams() })!;
  expect(normalizeCallUpdate(parsed, { fieldMap, statusMappings: DEFAULT_CALL_STATUS_MAPPINGS, country: "IN", timeZone: "Asia/Kolkata" })).toMatchObject({ providerCallId: "MC-1001", status: "completed", fromNumber: "+919876543210" });
  const get = samples.find((sample) => sample.id === "secret-get")!;
  expect(new URL(get.url).searchParams.get("callid")).toBe("MC-1001");
  expect(samples.find((sample) => sample.id === "signed-json")!.curl).toContain("openssl dgst -sha256 -hmac");
});
it("leaves out secret-URL samples when the workspace has no URL yet", () => { /* callUpdateUrl null → only signed-json */ });
```

Extend `tests/phone-system-ui.test.ts`: `HeadersEditor` masks values by default (`type="password"`) and labels each input; `SamplePayload` renders the body in a `<pre>` and two copy buttons named "Copy sample" and "Copy curl"; the custom request editor with `method="GET"` renders the Request type select disabled with the explanation.

- [ ] **Step 2: implement** as described. `SamplePayload` uses the clipboard helper the page already uses (`copyToClipboard`) and `role="status"` for "Copied". Monospace blocks scroll horizontally inside their own region only (standard: code/payload blocks may scroll horizontally).

- [ ] **Step 3: verify.** `npx vitest run tests/telephony-samples.test.ts tests/phone-system-ui.test.ts tests/telephony-draft.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint src/app/dashboard/settings/integrations src/components/common/sample-payload.tsx src/lib/server/telephony-samples.ts`.

**Manual check:** set up an MCube-style connector (GET, Query, API key, `exenumber`/`custnumber`/`refid` fields) and save; copy the form sample's curl from Call updates, run it in a terminal → a call appears in recent calls; change "dialstatus" mapping of BUSY to "No answer", rerun with BUSY → the call shows No answer. Check 1440/390 px, light/dark; the long URL wraps or scrolls inside its box, never the page.

---

### Task T14: Settings UI — Agent panel & popup tab, Teams tab  (size M)

**Why:** The panel, popup and team settings now do something (T8, T9, T11); their editors must match: https-only URLs, permissions as checkboxes, panel size, team rows with numbers.

**Files:**
- Create: `.../phone-system/tab-panel-popup.tsx`, `.../phone-system/tab-teams.tsx`
- Modify: `section-phone-system.tsx` (mount the tabs), `use-integrations-settings.tsx` (nothing new beyond draft fields; `teams` is already loaded)
- Test: extend `tests/phone-system-ui.test.ts`

**Interfaces:**
- Consumes: T3 fields (`agentPanel*`, `enableAgentPopup`, `hideAgentPopupClose`, `useExternalAgentPopupUrl`, `agentPopupUrl`, `enableTeamAssignment`, `teamTelephony`), `teams` from the settings hook.
- Produces: no new exports beyond the two tab components.

Tab contents:
- **Agent panel & popup:** *Agent panel*: switch "Show a phone panel to agents"; Panel URL (`type="url"`, https; help: "Your dialler's web softphone or agent panel. You can use {{agent.extension}}, {{agent.id}}, {{agent.email}} and {{agent.phone.national}}."); Title; Width and Height (number inputs, px, 240–1600); Permissions: checkboxes "Microphone" and "Play sound automatically (autoplay)"; a note: "The panel opens from a Phone button on every page. The browser asks each agent for microphone access the first time." *Incoming call popup*: switch "Show a popup for incoming calls" (`enableAgentPopup`); checkbox "Agents can't close the popup; it closes when the call ends" (`hideAgentPopupClose`); checkbox "Add a button that opens the caller in another system" (`useExternalAgentPopupUrl`) + URL field (https; tokens `{{phone}}`, `{{call.id}}`, `{{lead.id}}`), disabled until checked; a read-only explanation of who gets the popup (decision 4 + 6 order in one sentence); the old Agent Popup API URL as a copy box ("For a dialler that looks callers up in the CRM").
- **Teams:** switch "Give teams their own numbers" (`enableTeamAssignment`); when on, a table: Team (`SelectField` from `teams`, each team once) · Caller ID · Incoming number · Panel URL (optional override) · remove; "Add team". Help: "A rep's calls show their team's caller ID. Calls to a team's incoming number pop up for that team first (the caller's lead owner if they're on the team). With Plivo, assign each team number to the same Plivo Application." Stacked cards at narrow width like the agent table.

- [ ] **Step 1: failing tests** (static markup): the popup URL input is disabled while `useExternalAgentPopupUrl` is false; the permissions render as two labelled checkboxes reflecting `"microphone; autoplay"`; the team table offers each team once (a team used in row 1 is disabled in row 2's options); with `enableTeamAssignment` false the table is not rendered and a one-line explanation is.
- [ ] **Step 2: implement.** Draft mapping: `agentPanelPermissions` is edited as two booleans and saved as `"microphone; autoplay"`/`"microphone"`/`"autoplay"`/`""` (the server reads that list, T11).
- [ ] **Step 3: verify.** `npx vitest run tests/phone-system-ui.test.ts tests/telephony-draft.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint src/app/dashboard/settings/integrations`.

**Manual check:** set a panel URL and size, save, open any dashboard page → the Phone button opens the panel at that size; turn on "can't close", post an inbound update → no close button; give two teams numbers, save, reload → both rows return with +91 numbers; an `http://` panel URL shows the server's https message. 1440/390 px, light/dark.

---

### Task T15: Test tab — preview from unsaved settings, place a test call, call-update simulator  (size M)

**Why:** Today's test copies a dry-run of the **saved** settings to the clipboard. Admins need to see the exact request their current edits would send, to really place one call when they choose to, and to check that a provider payload maps the way they expect.

**Files:**
- Create: `src/app/api/integrations/telephony/test/preview/route.ts` (POST: draft settings + phone/lead → built request, masked; never sends)
- Create: `src/app/api/integrations/telephony/test/call/route.ts` (POST: places a real call with the **saved** settings; requires `confirm: true`)
- Create: `src/app/api/integrations/telephony/test/simulate-update/route.ts` (POST: draft field map + status map + a sample payload → normalised result; `apply: true` also ingests it)
- Modify: `src/lib/server/telephony-click-to-call.ts` — export `previewClickToCallRequest(user, draftConfig, input)` built from the same code path as the real call (shared private `prepareCustomCall`)
- Create: `.../phone-system/tab-test.tsx`; modify `use-integrations-settings.tsx` (drop `handleTestClickToCall` and `testCall` state)
- Test (create): `tests/telephony-test-tools.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export async function previewClickToCallRequest(user: TenantUser, draftConfig: Record<string, unknown>, input: { phoneNumber: string; leadId?: string; opportunityId?: string }): Promise<{ request: BuiltProviderRequest | null; plivo: { from: string; agent: string; customer: string } | null; warnings: string[] }>;
  // POST /test/preview        { config, phoneNumber, leadId?, opportunityId? } → { request, plivo, warnings }
  // POST /test/call           { phoneNumber, leadId?, confirm: true }        → the admin click-to-call result (status, providerResponse, callLogId)
  // POST /test/simulate-update { config, payload, contentType, apply? }      → { normalized: NormalizedCallUpdate, unmappedStatus: string | null, result?: CallUpdateResult }
  ```
  All three: admins only (`hasTelephonyAdminAccess`), TELEPHONY module.
- Consumes: T3 validation (the preview runs the same `validate*` functions on the draft and returns their messages as `warnings` instead of throwing), T4/T5 builders, T6 normaliser/ingest, the disposition builder from T10 (a second preview block "Outcome push" when enabled, using a fake disposition).

Rules:
- **Preview** merges the draft over the saved config **in memory** (secrets: a blank API key/header value in the draft uses the saved one), builds the request with `call.id` = "(assigned when the call is placed)", masks the API key, lists `unresolved` tokens and validation problems as warnings. It never calls the transport (test asserts it).
- **Place a test call** uses the **saved** settings only (the button is disabled with "Save your changes first" while the draft differs from the saved state), needs a confirmation dialog ("This really calls <number> and rings your phone first. Continue?"), runs the full click-to-call including compliance (a blocked number says why), logs the call as usual with `metadata.test: true`, and shows status, provider answer (admin view) and a link to the call.
- **Simulator** accepts a pasted payload with a content type selector (JSON / Form / Query string), shows the normalised fields in a definition list, the matched CRM status, any unmapped status (with an "Add a mapping for <WORD>" button that appends a row to the draft status table), and — only with an explicit "Also record this as a call" checkbox — ingests it via `ingestCallUpdate(…, { source: "simulator" })` and shows how it matched.

- [ ] **Step 1: failing tests.** `tests/telephony-test-tools.test.ts`:

```ts
it("previews the draft, not the saved settings, and never sends", async () => {
  primeSaved({ provider: "custom", clickToCallUrl: "https://old.example.com/call", connectorApiKeyEncrypted: sealSecret("k3y") });
  const preview = await previewClickToCallRequest(admin, { provider: "custom", clickToCallUrl: "https://new.example.com/call?key={{connector.apiKey}}", clickToCallMethod: "GET", clickToCallRequestType: "QUERY", clickToCallTemplate: '{"to":"{{lead.phone.national}}","ref":"{{call.id}}"}' }, { phoneNumber: "9876543210" });
  const url = new URL(preview.request!.url);
  expect(url.origin).toBe("https://new.example.com");
  expect(url.searchParams.get("to")).toBe("9876543210");
  expect(url.searchParams.get("ref")).toBe("(assigned when the call is placed)");
  expect(preview.request!.url).not.toContain("k3y");
  expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
  expect(telephonyWebhookMocks.recordTelephonyCallEvent).not.toHaveBeenCalled();
});
it("returns validation problems as warnings", async () => { /* http URL → warnings contain "Web addresses must start with https://." */ });
it("refuses a test call without confirm", async () => { /* route → 400 "Confirm the test call" */ });
it("simulates without writing unless asked", async () => { /* apply false → ingestCallUpdate not called; normalized.status mapped from the draft map, not the saved one */ });
it("is admin-only", async () => { /* rep → 403 on all three routes */ });
```

- [ ] **Step 2: implement.** Refactor so `buildClickToCallPayloadForTenant` and `previewClickToCallRequest` share one `prepareCustomCall(user, config, input, { callLogId })` that returns `{ tokens, request, agent, callerId }`; the real call adds logging and sending around it. For Plivo the preview shows `{ from, agent, customer }` (what Plivo will be asked to dial) instead of an HTTP request.

  The tab UI: three cards — "Preview the request" (phone + optional lead picker, "Preview" → method/URL/headers/body in `SamplePayload`-style blocks, warnings in an `Alert`), "Place a test call" (phone, confirm dialog, result), "Try a call update" (custom only: content type, payload textarea prefilled with the secret-json sample, "Check", the result).
- [ ] **Step 3: verify.** `npx vitest run tests/telephony-test-tools.test.ts tests/click-to-call-custom.test.ts tests/click-to-call.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files.

**Manual check:** edit the template without saving → Preview shows the edit; Place a test call is disabled until saved; after saving, it asks for confirmation and really rings (use your own phone and a dialler sandbox); paste an MCube-style form payload with `dialstatus=CUSTOMER_BUSY` → "Unmapped status CUSTOMER_BUSY" with an add button that adds the row. 1440/390 px, light/dark.

---

### Task T16: Sample payloads for webhook subscriptions and the automation webhook step; E164 default  (size M)

**Why:** Integrators ask "what will you send me?". Samples must come from the code that builds real deliveries so they can't drift. Subscriptions are delivered in E164 by default while the UI shows DASHED and new subscriptions are created as DASHED.

**Files:**
- Modify: `src/lib/server/webhook-outbox.ts` — extract `buildSubscriptionWebhookBody` from `deliverOne` (and use it there)
- Create: `src/lib/server/webhook-samples.ts`
- Create: `src/app/api/integrations/webhooks/samples/route.ts` (GET `?phoneFormat=`)
- Modify: `src/lib/repositories/automations-postgres.ts` — export `automationWebhookPayload` as `buildAutomationWebhookPayload` (same body)
- Create: `src/app/api/automations/webhook-sample/route.ts` (POST `{ url, method, phoneFormat, entityType }`)
- Modify: `src/app/dashboard/settings/integrations/section-webhooks.tsx` — a "Sample payloads" disclosure (event picker + `SamplePayload`); `wh.phoneFormat ?? "E164"`
- Modify: the Add Webhook dialog (find its `phoneFormat` initial value with `/usr/bin/grep -rn "phoneFormat" src/app/dashboard/settings/integrations`) → `"E164"`
- Modify: `src/lib/server/crm.ts` — `createWebhookForTenant`: `input.phoneFormat ?? "E164"` (**the only crm.ts line; after A7**)
- Modify: `src/app/dashboard/automations-v2/[id]/step-settings-dialog.tsx` — a `SamplePayload` under the webhook step's fields, refreshed when method/format change
- Test (create): `tests/webhook-samples.test.ts`; modify `tests/webhook-subscription-crud.test.ts` (default E164), `tests/webhook-outbox.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function buildSubscriptionWebhookBody(eventType: string, eventVersion: number, payload: unknown, phoneFormat: PhoneFormat, country: CountryCode): string;
  export const WEBHOOK_SAMPLE_RECORDS: Record<WebhookEventType, Record<string, unknown>>;
  export async function subscriptionWebhookSamples(tenantId: string, phoneFormat: PhoneFormat): Promise<Array<{ eventType: WebhookEventType; body: string; headers: Record<string, string>; curl: string }>>;
  export async function buildAutomationWebhookPayload(user: TenantUser, entityType: string, entityId: string, record: Record<string, unknown>, nodeData: Record<string, unknown>, client?: Queryable): Promise<Record<string, unknown>>;
  // GET  /api/integrations/webhooks/samples?phoneFormat=E164 → { samples }      (integrations admins; DATA_PLATFORM module)
  // POST /api/automations/webhook-sample → { method, url, headers, body, curl } (users who can edit automations)
  ```
- Consumes: `SamplePayload` (T13), `WEBHOOK_EVENT_TYPES`, `automationWebhookRequest` (`automation-webhook.ts`).

Sample records: one fake record per domain (lead, opportunity, activity, task, case, communication) with the **same keys** the producers send (the rows returned by `createLeadForTenant`/`updateLeadForTenant` etc.; read each producer's `returning` list or column constant when writing them, and reuse a column constant directly where one exists). The envelope, signing headers and phone formatting come from `buildSubscriptionWebhookBody` and the same header code `deliverOne` uses, so they cannot drift; the curl computes `x-webhook-signature` with `openssl` like T13's.

- [ ] **Step 1: failing tests.** `tests/webhook-samples.test.ts`:

```ts
it("has a sample for every event type", async () => {
  const samples = await subscriptionWebhookSamples("tenant-1", "E164");
  expect(samples.map((sample) => sample.eventType).sort()).toEqual([...WEBHOOK_EVENT_TYPES].sort());
});
it("sends exactly the sample body for the sample record", async () => {
  // deliverOne with WEBHOOK_SAMPLE_RECORDS.LEAD_CREATED as the outbox payload; capture the body passed to safeOutboundFetch
  const delivered = await captureDeliveredBody("LEAD_CREATED", WEBHOOK_SAMPLE_RECORDS.LEAD_CREATED, "E164");
  const sample = (await subscriptionWebhookSamples("tenant-1", "E164")).find((item) => item.eventType === "LEAD_CREATED")!;
  expect(delivered).toBe(sample.body);
});
it("formats phones in the chosen format and adds phoneFormats", async () => {
  const body = JSON.parse((await subscriptionWebhookSamples("tenant-1", "NATIONAL")).find((item) => item.eventType === "LEAD_CREATED")!.body);
  expect(body.data.phone).toBe("9876543210");
  expect(body.data.phoneFormats.e164).toBe("+919876543210");
});
it("builds the automation step sample with the step's own payload builder and headers", async () => { /* POST route → body equals JSON.stringify(await buildAutomationWebhookPayload(...sample lead...)); headers include x-webhook-event: AUTOMATION_WEBHOOK; GET method → body null */ });
```

In `tests/webhook-subscription-crud.test.ts`: creating a subscription without `phoneFormat` stores `"E164"`.

- [ ] **Step 2: implement** as described. In `section-webhooks.tsx` the disclosure sits above the list ("Sample payloads — what each event sends"), with an event `SelectField`, the phone format select defaulting to E164, and `SamplePayload`. In the step dialog the sample shows the method, URL, headers and body for the chosen format, with a note "Values come from an example lead".
- [ ] **Step 3: verify.** `npx vitest run tests/webhook-samples.test.ts tests/webhook-outbox.test.ts tests/webhook-subscription-crud.test.ts tests/automation-webhook.test.ts tests/automation-webhook-step.test.ts tests/automation-phone-tokens.test.ts`, `npx tsc --noEmit -p . --incremental false`, `npx eslint` on changed files, `npx tsx scripts/automation-step-handlers-smoke.ts`.

**Manual check:** Settings › Integrations › Webhooks: open Sample payloads, pick CASE_CREATED, copy the curl, run it against a request bin → the bin shows that body and a signature header. A new subscription shows E164. In an automation's webhook step, switching the phone format changes the sample's phone. 1440/390 px, light/dark.

---

### Task T17: Docs — custom connector guide, Plivo doc update, settings search  (size S)

**Why:** Admins need one page to set up an MCube/Exotel-style dialler; the Plivo guide must mention the new shared tabs and team numbers; settings search must not promise connectors that don't exist.

**Files:**
- Create: `docs/TELEPHONY_CUSTOM_CONNECTOR.md`
- Modify: `docs/PLIVO_CONNECTOR_SETUP.md` — §3 "Configure CRM" points to the tabs; a new short section "Team numbers" (assign each team number to the same Plivo Application; outbound uses the team caller ID; inbound to a team number rings the team's phones together); §6 mentions the Test tab
- Modify: `docs/PHONE_NUMBER_STANDARD.md` — one line: telephony numbers (custom too) are saved in E.164; national 10-digit output is a token variant (`{{lead.phone.national}}`)
- Modify: `src/lib/settings-pages.ts` — Phone system keywords: `["telephony", "plivo", "custom connector", "dialler", "click to call", "call updates", "recording", "do not call", "suppression", "agent panel"]` (drop `exotel`, `twilio`)
- Test: extend the settings-pages test if one exists (`/usr/bin/grep -rln "settings-pages" tests`), else add `tests/settings-pages-keywords.test.ts` asserting no `exotel`/`twilio` keyword

`docs/TELEPHONY_CUSTOM_CONNECTOR.md` outline (write it in full, in the style of the Plivo guide):
1. **What the custom connector does** — click-to-call through your dialler's HTTP API; call updates back to the CRM; optional outcome push; optional agent panel.
2. **Before you start** — your dialler's click-to-call API (URL, method, auth, field names, how it reports its call id), its hang-up/call-update callback settings, your numbers.
3. **Set it up** — Settings › Integrations › Phone system › Custom (HTTP) connector; every field of the provider card; Numbers & agents (agent table: phone and agent id/extension); save-time checks and their messages.
4. **Merge fields** — the full token table from T4 with examples, the 7 phone formats, `@` aliases, `{{token|fallback}}`, escaping per request type, `{{connector.apiKey}}`.
5. **Call updates** — the secret URL (keep it secret; get a new one if it leaks), JSON/form/GET accepted, the field mapping table, the status mapping and defaults, correlation (echo `{{call.id}}` as e.g. `refid`, or let the CRM read the dialler's call id from the click-to-call answer), inbound lead matching, who gets the popup (decision 4/6 order), the 404/429/413 responses, the signed JSON alternative with the bash signing example.
6. **Samples** — the three sample payloads and curl commands (as generated in the Call updates tab).
7. **Outcome push** — when it fires, tokens, retries, where to see the result.
8. **Agent panel and popup** — https only, microphone/autoplay, team override, popup options.
9. **Teams** — caller ID and incoming number per team.
10. **Test tab** — preview, test call, simulator.
11. **Example: an MCube/Exotel-style dialler** — a worked configuration, clearly marked as an example to adapt (field names differ by account; confirm with your provider):
    - Click-to-call, GET + Query: URL `https://mcube.vmc.in/api/outboundcall`, fields `{"apikey":"{{connector.apiKey}}","exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","url":"1","refid":"{{call.id}}"}`, success word `success`, call id path `callid`.
    - The same as POST + JSON with a header: URL `https://api.mcube.com/Restmcube-api/outbound-calls`, header `HTTP_AUTHORIZATION: <token>`, body `{"exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","refurl":"{{callbackUrl}}","refid":"{{call.id}}"}`, success word `succ`.
    - Call updates: paste the secret URL as the hang-up/"refurl" callback; map `refid` → CRM call id, `callid` → provider call id, the dialler's status field → status; add mappings for any status words it sends that aren't in the standard list (the simulator shows them).
12. **Troubleshooting** — "call logged twice" (no echo and no call id path), "status stays dialing" (unmapped status word), "404 on the call-update URL" (URL rotated, connector off, or Plivo selected), "panel blank" (provider forbids framing: X-Frame-Options/frame-ancestors on their side), "microphone blocked" (browser site permission), "test call blocked" (DND/opt-out/quiet hours).

- [ ] **Step 1: failing test** for the keywords; **Step 2:** write the docs; **Step 3: verify** `npx vitest run tests/settings-pages-keywords.test.ts` (or the existing settings-pages test), `npx eslint src/lib/settings-pages.ts`; read the guide end to end against the built UI (labels in the doc must match the screen exactly).

**Manual check:** settings search "exotel" finds nothing; "dialler" finds Phone system.

---

### Task T18: Real-database smoke for the section  (size M)

**Why:** One end-to-end check against the local Postgres that the custom connector, call updates, correlation, status mapping, inbound routing and team caller ID work together, through the real code paths and the real database.

**Files:**
- Create: `scripts/telephony-custom-connector-smoke.ts`

**Design of the provider stand-in:** the SSRF guard refuses `127.0.0.1`, so a local HTTP server can't be reached through the real `safeOutboundFetch`, and a public test host would make the smoke depend on the internet. The smoke therefore installs a stand-in dialler with `setTelephonyTransportForTests` (T5), which every custom-connector request already goes through; it records each request and answers like a dialler. The transport unit test (T5) is what proves production uses `safeOutboundFetch`; the smoke additionally asserts that the transport was called (so nothing bypassed the seam) and resets it in `finally`. Call updates are posted by calling the **route handler** directly (`GET`/`POST` exported from `src/app/api/integrations/telephony/webhook/u/[settingId]/[token]/route.ts`) with real `Request` objects, as `scripts/voice-bot-calls-smoke.ts` does for the Plivo route.

**Interfaces:** consumes everything above; produces nothing.

- [ ] **Step 1: write the smoke.** Skeleton (follow `scripts/call-queue-access-smoke.ts` for the local-DB guard, `check()` counter and cleanup):

```ts
/**
 * Local-only real-database check for the custom phone connector:
 *   - click-to-call goes through the dialler transport with the call log id, callback URL, the
 *     agent's extension and the team caller ID in the request, and stores the dialler's call id;
 *   - a call update echoing the CRM call id updates that call (no second row);
 *   - a form-encoded update to the secret URL is mapped by the workspace's field names, and its
 *     status word is mapped case-insensitively (BUSY / noanswer);
 *   - an inbound update from a known number links the lead and pops up for its owner; from an
 *     unknown number it pops up for the default queue team, and with no queue team for the admins;
 *   - a wrong token is a 404 and records nothing.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/telephony-custom-connector-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { saveTelephonySettingsForTenant } from "../src/lib/server/telephony-settings";
import { buildClickToCallPayloadForTenant } from "../src/lib/server/telephony-click-to-call";
import { setTelephonyTransportForTests } from "../src/lib/server/telephony-transport";
import { GET as callUpdateGet, POST as callUpdatePost } from "../src/app/api/integrations/telephony/webhook/u/[settingId]/[token]/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const PUBLIC_URL = "https://crm.smoke.invalid";
  const savedAppUrl = process.env.APP_URL;
  process.env.APP_URL = PUBLIC_URL; // callback URLs are built from it
  const tenantId = randomUUID();
  const sent: Array<{ url: string; init: any }> = [];
  setTelephonyTransportForTests(async (url, init) => {
    sent.push({ url, init });
    return { status: 200, ok: true, headers: new Headers(), text: JSON.stringify({ msg: "success", callid: `MC-${sent.length}` }), truncated: false };
  });
  try {
    // Tenant with TELEPHONY on (insert the module row the way module-defaults-smoke.ts does), an admin
    // role, an admin, a rep on team "Admissions", a lead owner, a queue team with two members, and
    // leads: Asha (+919876543210, owner = ownerUser), Ravi (+919123456780, owner = rep).
    // ...setup...

    const admin = /* TenantUser with isTenantAdmin */;
    const saved = await saveTelephonySettingsForTenant(admin, {
      provider: "custom", customProviderName: "Smoke dialler", isActive: true,
      clickToCallUrl: "https://dialer.smoke.example/api/outboundcall", clickToCallMethod: "POST", clickToCallRequestType: "FORM",
      clickToCallTemplate: "exenumber={{agent.phone.national}}&custnumber={{lead.phone.national}}&ext={{agent.extension}}&cli={{callerId.national}}&refid={{call.id}}&refurl={{callbackUrl}}",
      clickToCallResponseKeyword: "success", clickToCallResponseCallIdPath: "callid",
      outboundCallerId: "8045000000", inboundNumber: "8045000000",
      userAgentMappings: [{ userId: rep.id, phoneNumber: "9000000001", agentId: "201" }],
      callUpdateFieldMap: { crmCallId: "refid", providerCallId: "callid", status: "dialstatus", from: "callfrom", to: "callto", direction: "direction", duration: "duration", agentId: "empid" },
      callStatusMappings: [{ provider: "ANSWER", crm: "completed" }, { provider: "BUSY", crm: "busy" }, { provider: "noanswer", crm: "no-answer" }],
      enableTeamAssignment: true,
      teamTelephony: [{ teamId: admissionsTeamId, callerId: "8045000001", inboundNumber: "8045000002", agentPanelUrl: "" }],
      defaultCallQueueTeamId: queueTeamId, enableAgentPopup: true,
    });
    const settingId = (saved as any).id;
    const token = (await q(`select "webhookToken" from "IntegrationSetting" where id = $1`, [settingId])).rows[0].webhookToken;
    check(/^[0-9a-f]{64}$/.test(token), "the workspace has a 64-hex call-update token");

    // 1. Click-to-call through the custom connector (rep is on Admissions → team caller ID).
    const result = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9123456780", leadId: raviLeadId });
    check(result.success && result.callLogId, "click-to-call succeeded and returned the call log id");
    check(sent.length === 1, "the request went through the dialler transport");
    const form = new URLSearchParams(String(sent[0].init.body));
    check(form.get("refid") === result.callLogId, "the CRM call log id is in the request");
    check(form.get("ext") === "201" && form.get("exenumber") === "9000000001", "agent extension and mapped phone are used");
    check(form.get("cli") === "8045000001", "the rep's team caller ID is used");
    check(form.get("refurl") === `${PUBLIC_URL}/api/integrations/telephony/webhook/u/${settingId}/${token}`, "the callback URL is the secret call-update URL");
    const logged = (await q(`select "providerCallId", "fromNumber", status from "TelephonyCallLog" where id = $1`, [result.callLogId])).rows[0];
    check(logged.providerCallId === "MC-1" && logged.fromNumber === "+918045000001" && logged.status === "dialing", "the dialler's call id and team caller ID are stored");

    const post = (body: string, contentType: string, useToken = token) => callUpdatePost(
      new Request(`http://localhost/api/integrations/telephony/webhook/u/${settingId}/${useToken}`, { method: "POST", headers: { "content-type": contentType }, body }),
      { params: Promise.resolve({ settingId, token: useToken }) });

    // 2. Echo correlation (JSON) + status mapping, case-insensitive.
    let response = await post(JSON.stringify({ refid: result.callLogId, dialstatus: "answer", duration: "00:01:35" }), "application/json");
    check(response.status === 200, "the echoed update is accepted");
    const rows = (await q(`select id, status, duration from "TelephonyCallLog" where "tenantId" = $1 and direction = 'OUTBOUND'`, [tenantId])).rows;
    check(rows.length === 1 && rows[0].status === "completed" && rows[0].duration === 95, "the same row is updated: answer → completed, 95 s");

    // 3. Provider-call-id correlation on a second call, via a form post; BUSY → busy.
    const second = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9123456780", leadId: raviLeadId });
    response = await post("callid=MC-2&dialstatus=BUSY", "application/x-www-form-urlencoded");
    check(response.status === 200, "the form update is accepted");
    check((await q(`select status from "TelephonyCallLog" where id = $1`, [second.callLogId])).rows[0].status === "busy", "matched by the dialler's call id; BUSY → busy");

    // 4. GET with query + noanswer; inbound from Asha's number → lead linked, popup to Asha's owner.
    response = await callUpdateGet(new Request(`http://localhost/x?callid=IN-1&direction=inbound&callfrom=09876543210&callto=8045000000&dialstatus=NoAnswer`), { params: Promise.resolve({ settingId, token }) });
    check(response.status === 200, "the GET update is accepted");
    const inbound = (await q(`select id, "leadId", status from "TelephonyCallLog" where "tenantId" = $1 and "providerCallId" = 'IN-1'`, [tenantId])).rows[0];
    check(inbound.leadId === ashaLeadId && inbound.status === "no-answer", "inbound linked to the matching lead; NoAnswer → no-answer");
    check(await popupRecipients(inbound.id) === [ownerUser.id].join(","), "the popup went to the lead's owner");

    // 5. Unknown caller → default queue team members; then no queue team → admins.
    await post("callid=IN-2&direction=in&callfrom=9999988888&callto=8045000000&dialstatus=ringing", "application/x-www-form-urlencoded");
    check(await popupRecipients(await idFor("IN-2")) === [queueA.id, queueB.id].sort().join(","), "unknown caller pops up for the queue team");
    await q(`update "IntegrationSetting" set config = config - 'defaultCallQueueTeamId' where id = $1`, [settingId]);
    await post("callid=IN-3&direction=in&callfrom=9999977777&callto=8045000000&dialstatus=ringing", "application/x-www-form-urlencoded");
    check(await popupRecipients(await idFor("IN-3")) === [adminUser.id].join(","), "with no queue team, admins get the popup");

    // 6. Team number first: a call to Admissions' number pops up for Admissions.
    await post("callid=IN-4&direction=in&callfrom=9999966666&callto=8045000002&dialstatus=ringing", "application/x-www-form-urlencoded");
    check(await popupRecipients(await idFor("IN-4")) === [rep.id].join(","), "a call to the team number pops up for the team");

    // 7. Wrong token → 404, nothing recorded.
    const before = (await q(`select count(*)::int as n from "TelephonyCallLog" where "tenantId" = $1`, [tenantId])).rows[0].n;
    response = await post("callid=X&dialstatus=BUSY", "application/x-www-form-urlencoded", "0".repeat(64));
    check(response.status === 404, "a wrong token is a 404");
    check((await q(`select count(*)::int as n from "TelephonyCallLog" where "tenantId" = $1`, [tenantId])).rows[0].n === before, "and records nothing");

    // 8. A7: the call activity names the provider, not a person.
    const activity = (await q(`select "createdSource" from "Activity" where "tenantId" = $1 and "leadId" = $2 order by "createdAt" desc limit 1`, [tenantId, ashaLeadId])).rows[0];
    check(activity?.createdSource?.kind === "TELEPHONY" && /Smoke dialler/.test(activity.createdSource.label), "the inbound call activity carries the telephony source");

    console.log(`telephony-custom-connector-smoke: ${checks} checks passed`);
  } finally {
    setTelephonyTransportForTests(null);
    process.env.APP_URL = savedAppUrl;
    // delete in FK order: Notification, CallDisposition, TelephonyCallLog, Activity, Lead, TeamMember, User, Team, Role, IntegrationSetting, tenant module rows, Tenant
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
```

`popupRecipients(callLogId)`: `select string_agg("userId", ',' order by "userId") from "Notification" where "tenantId" = $1 and data->>'type' = 'INBOUND_CALL' and data->>'callLogId' = $2`. Check the `Notification` columns and the `Activity."createdSource"` column name against A7's migration 0162 before writing the queries.

- [ ] **Step 2: run.** `npm run db:migrate:local` (0164 and 0168 applied), then `npx tsx scripts/telephony-custom-connector-smoke.ts` → "N checks passed"; run it twice in a row (cleanup works). Also run `npx tsx scripts/plivo-smoke.ts`, `npx tsx scripts/voice-bot-calls-smoke.ts`, `npx tsx scripts/call-queue-access-smoke.ts`, `npx tsx scripts/secrets-at-rest-smoke.ts`.
- [ ] **Step 3: full gate.** `npx tsc --noEmit -p . --incremental false`, `npm run lint:crm`, full `npx vitest run` (baseline from `constraints.md` plus this section's new files, all passing).

**Manual check:** the end-to-end run in Settings › Phone system › Test with a real dialler sandbox if the owner has one (not required for DONE).

---

## Risks and notes

- **Caddy change is a deploy step.** T11's Caddyfile edit only takes effect after the owner redeploys Caddy. Until then, the agent panel shows a blank frame in production (the app CSP replaces the wrapper's). Say this in the T11 report.
- **Old universal workspaces** read as "Custom (HTTP) connector" with their name kept. Their old signed-webhook integrations keep working (T6 keeps the `(provider, callId)` match). Their click-to-call now logs the call before the request (a failed request leaves a "failed" row instead of none), which is the intended behaviour.
- **Status words now map.** A provider that sent `ANSWER` to the signed endpoint used to store `ANSWER` as the status (so no CALL_ANSWERED automation fired). It now becomes `completed` and the automation fires. This is a visible fix; mention it in the owner summary.
- **Popups no longer go to the oldest user.** Workspaces that relied on that (by accident) will see popups move to lead owners, the queue team or admins.
- **Plivo team ringing** rings up to 10 team phones at once; the first to answer gets the call. A team larger than 10 rings the first 10 by name. Mention in the Plivo doc (T17).
- **Disposition push** is custom-connector only (Plivo has no outcome API).
- **Automation step phone default** stays DASHED (its UI and server agree); only subscriptions change to E164, as ruled.
- **Recording URLs from a custom dialler** are stored as links and not downloaded (unlike Plivo recordings); recording retention still clears the link when it expires.
- **The transport seam** is the only test hook; it throws in production and the unit test asserts the default is `safeOutboundFetch`. `tests/no-bare-fetch.test.ts` keeps passing because the seam calls `safeOutboundFetch`.

## Decisions needed from the owner

None. Everything above follows the owner decisions and coordinator rulings. Two choices were made inside those rulings and are listed so the owner can veto them: Plivo team-number calls ring the whole team at once (decision 6 says "ring that team first" without saying how), and rotating the secret call-update URL takes effect immediately with no grace period (as A4-5 did for messaging connectors).
