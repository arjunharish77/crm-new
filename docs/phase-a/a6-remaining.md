# Phase A — Section A6: Remaining admin gaps, outbound calls, telephony secrets

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


## Section summary

| Task | What | Fixes | Effort |
|---|---|---|---|
| A6-1 | Only workspace admins may change workspace settings (`PATCH /api/settings/general`), the product catalog and predictive-scoring settings. Includes the full sweep of workspace-configuration write routes. | Audit item 13a | S |
| A6-2a | One shared outbound HTTP helper `safeOutboundFetch` (SSRF guard, connection pinned to the checked address against DNS rebinding, no redirects, timeout, response size cap); adds `undici@7.30.2` (owner decision 30) | SEC-11, D4 | M |
| A6-2b | Switch the four unguarded call sites to it: automation "call app action", marketplace app reports, external-integration push, click-to-call custom provider | SEC-11 | S |
| A6-2c | A test that fails when someone adds a bare `fetch(` to server code | SEC-11 (lint-rule part) | S |
| A6-3a | Encrypt the telephony webhook secret and click-to-call custom header values; stop sending header values to reps | SEC-10 remainder | S |
| A6-3b | Add telephony settings to the A1-13 backfill script and its smoke | SEC-10 remainder | S |

**Total effort:** about 2.75–3.25 developer-days (2–2.5 as first planned, plus about 0.75 day for DNS-rebinding pinning in A6-2a after owner decision 30). **No migrations.** **One new dependency:** `undici@7.30.2` (A6-2a), added by editing `package.json` and running `npm run lockfile:update`, never plain `npm install` in `crm/`.

**Findings verified against current code (2026-12-03):**
- Item 13a is real: `PATCH /api/settings/general` calls only `requireInternalUser` (`src/app/api/settings/general/route.ts:22-34`), `updateGeneralSettingsForTenant` has no role check (`src/lib/repositories/admin-modules-postgres.ts:317-358`), and the `admin` module in `src/lib/module-access.ts` has `apiPrefixes: []`. The Settings screens are already admin-only in the browser (`src/app/dashboard/settings/layout.tsx:14`, `RoleGuard requiredRole="Tenant Admin"`), so admins notice nothing. Only direct API calls by non-admins are now refused.
- The sweep (A6-1 has the full table) found **two more gaps of the same kind**. (1) Product catalog writes (universities, programs, courses, intakes, fee plans, scholarship and eligibility rules): `requireCurrentUser` only, so **partners** can call them too, and the repository checks only that the module is on. (2) Predictive-scoring settings and feature catalog: `requireCurrentUser` only, while their sibling routes (promote, overrides, recompute) already need an admin. Everything else is already gated (most by the earlier Phase-3 access review, which `tests/admin-only-routes.test.ts` already pins).
- SEC-11 sites confirmed: `marketplace-postgres.ts:1473` (`invokeAppAction`, called by the automation `call_app_action` step at `automations-postgres.ts:875-887`) and `:1662` (`getAppReportData`), `external-integrations-postgres.ts:331` (`pushExternalIntegration`), `crm.ts:2403` (`buildClickToCallPayloadForTenant`). None of them calls `assertSafeOutboundUrl`. All four follow redirects (no `redirect` option) and read the whole response body with no size limit. Click-to-call also has **no timeout**. **Correction to the audit:** the click-to-call response body (2,000 characters) **and the custom header values** go back to **any** signed-in user who presses "Call" (`src/app/api/integrations/telephony/click-to-call/route.ts` uses `requireCurrentUser`; the payload's `request.headers` holds the merged header values, `crm.ts:2455`), not only to admins. The URL itself can only be set by admins and Integrations-full roles.
- SEC-10 remainder confirmed: `IntegrationSetting(type='TELEPHONY').config.webhookSecret`, `previousWebhookSecret` (`telephony-webhook.ts:86-104`, read at `:136-146`) and `config.clickToCallHeaders[].value` (`crm.ts:2328-2331`) are plain text. The Plivo auth token in the same row is already encrypted (`crm.ts:2155-2158`).

**Deploy order / dependencies:**
- A6-1 is independent. It edits the same route as A5-7 (A5-7 changes what `updateGeneralSettingsForTenant` stores; A6-1 changes only the route's permission check), so there is no conflict.
- A6-2b's automation part relies on nothing from A3, but **A6-2c's allow-list assumes A3-10 has landed** (A3-10 keeps one guarded `fetch` in `automations-postgres.ts`). If A6-2c runs before A3-10, see the note in A6-2c Step 3.
- A6-3a needs A1-8's helpers (`sealSecret`, `readStoredSecret`, `isEncryptedSecret`). A6-3b extends A1-13's `src/lib/server/secret-backfill.ts` and `scripts/secrets-at-rest-smoke.ts`, so it runs **after** A1-13. The backfill command runs once, after the deploy that contains A6-3a, together with the A1 backfill.

---

### Task A6-1: Only workspace admins change workspace settings, the catalog and scoring settings  (fixes: audit item 13a)

**Why:** Any signed-in rep can call `PATCH /api/settings/general` and rename the workspace or change its time zone and currency. The time zone drives calling quiet hours (A4-8), reminders and report buckets, so one rep could move a whole workspace's calling window. The same "signed in is enough" gap exists on the product catalog (fee plans, eligibility rules; partners included) and on predictive-scoring settings. The screens for all three are already admin-only. Only the API was open.

**Sweep: every write handler (POST/PATCH/PUT/DELETE) under `src/app/api/**` that changes workspace-wide configuration.** How it was done: a script extracted each write handler's body and listed its permission calls, then the server function each handler calls was read for checks the route doesn't make. Already-gated routes are grouped. "Admin" below means `requireTenantAdmin` in the route (A1-2 makes that "Admin & Settings = Full"), or an inline `isTenantAdmin || isPlatformAdmin || modules.admin === "full"` check, which is the same rule after A1-2.

| Area | Routes (write methods) | Check today | Verdict |
|---|---|---|---|
| **Workspace general settings** | `settings/general` PATCH | `requireInternalUser` only; repo has none | **Gap → `requireTenantAdmin` (this task)** |
| **Product catalog** | `catalog/[entity]` POST, `catalog/[entity]/[id]` PATCH DELETE, `catalog/programs` POST, `catalog/programs/[id]` PATCH DELETE | `requireCurrentUser` only (partners too); repo `catalog-postgres.ts:172-239` checks only `assertTenantModule("PRODUCT_CATALOG")` | **Gap → `requireTenantAdmin` (this task)**. UI lives in Settings › Data › Catalog (`src/app/dashboard/settings/data/catalog/page.tsx`). See Decision 1 |
| **Predictive-scoring settings** | `lead-scoring/self-learning/settings` PUT, `lead-scoring/self-learning/feature-catalog` PUT POST | `requireCurrentUser` only; `self-learning-scoring.ts:932,1051,1090` check only the module | **Gap → `requireTenantAdmin` (this task)**. Siblings `…/models/[versionId]/promote`, `…/overrides`, `…/recompute` are already admin |
| Lead statuses, opportunity types and stages, custom fields, type custom fields, activity types, teams, sales groups, roles, permission templates, users, admin/* | all write methods | Admin | OK |
| Case statuses, types, priorities, SLA policies, macros, queues, inbound addresses | all | Admin | OK |
| Task playbooks, task SLA policies, duplicate rules, API keys, module requests, onboarding dismiss | `settings/*`, `onboarding/dismiss` | Admin | OK |
| Assignment rules and rule sets, dedupe rules, lead-scoring rules | all | Admin | OK |
| Messaging: providers, senders, settings, templates and approval, snippets, consent, suppressions; marketing campaigns, fatigue settings, cost entries | all | Admin | OK |
| AI settings and prompt templates; knowledge-base categories and articles; next-best-action rules and strategies; gamification rules, settings, badges; commission rules; payout settings | all | Admin | OK |
| Marketplace apps, installs, actions, reports | all | Admin | OK |
| Exports: approvals, sensitive fields; CSV import jobs and templates | all | Admin (+ governance or import-approval access) | OK |
| Telephony settings, webhook-secret rotate, Plivo test, phone suppressions | `integrations/telephony*` | Admin or Integrations = Full (inline `hasTelephonyAdminAccess`) | OK |
| Webhook subscriptions, external integrations, inbound-webhook settings | `integrations/webhooks*`, `settings/integrations/external*`, `integrations/inbound/settings/*` | `hasIntegrationsAccess` | OK |
| Disposition groups and outcomes | `disposition-groups*`, `disposition-outcomes/[id]` | Inline admin check in each route | OK |
| Call scripts, call campaigns | `call-scripts*`, `call-campaigns*` | Inline admin check in the server function (`call-scripts.ts:18-21`, `call-campaigns.ts:62-65`) | OK |
| Agent availability (supervisor change) | `agent-availability/[userId]` PATCH | Repo checks the target's manager or an admin (`agent-availability.ts:147+`) | OK |
| Voice bots: bots, numbers, providers, holidays | `voice-bots/*` | `voiceBotRoute(request, "manage", …)` | OK |
| Application numbering rule | `applications/numbering` POST | `assertApplicationAccess(user, "manage")` (admin or Applications manage) | OK |
| Metrics and calculated metrics (incl. governance) | `metrics*`, `calculated-metrics*` | `assertMetricPermission` per action | OK |
| Journeys | `marketing/journeys*` | `assertJourneyPermission` | OK |
| Forms, automations | `forms*`, `automation-v2*` | Covered by A2-8 and A3-11 (and A3 decision notes) | Not re-planned |
| Personal settings (personalization, notifications, own sessions, own dashboard tabs and layouts, saved views, report schedules, export templates) | various | Signed in, scoped to the user's own rows | OK: personal, not workspace-wide |

Not a configuration write, but noticed: `POST /api/governance/audit-logs` lets any signed-in user add an `EXECUTE COMMAND` audit row with any `commandId` (`route.ts:58-70`). It can't change or hide other rows. Listed under Risks.

**Files:**
- Modify `src/app/api/settings/general/route.ts:1-34` (import; PATCH at `:22-34`)
- Modify `src/app/api/catalog/[entity]/route.ts:1-51` (import; POST at `:35-51`)
- Modify `src/app/api/catalog/[entity]/[id]/route.ts:1-44` (PATCH `:14-29`, DELETE `:31-44`)
- Modify `src/app/api/catalog/programs/route.ts:1-48` (import; POST at `:34-48`)
- Modify `src/app/api/catalog/programs/[id]/route.ts:1-34`
- Modify `src/app/api/lead-scoring/self-learning/settings/route.ts:1-31` (PUT at `:18-31`)
- Modify `src/app/api/lead-scoring/self-learning/feature-catalog/route.ts:1-48` (PUT `:23-37`, POST `:39-48`)
- Test: extend `tests/admin-only-routes.test.ts:9-27`; create `tests/settings-general-admin.test.ts`

**Interfaces:**
- Consumes `requireTenantAdmin(request)` from `@/lib/server/auth` (`auth.ts:293-300`; throws `Error("FORBIDDEN")` or `Error("UNAUTHORIZED")`). Consumes `userMessage(message, status)` from `@/lib/server/http` (`http.ts:42-44`) for the 403 text, so the browser shows it as written.
- Produces: 403 `{ code: "USER_MESSAGE", message }` with these messages:
  - settings: "Only workspace admins can change workspace settings."
  - catalog: "Only workspace admins can change the catalog."
  - scoring: "Only workspace admins can change predictive scoring settings."
- GET handlers are unchanged. `GET /api/settings/general` stays `requireInternalUser`, because `general-settings-provider.tsx:20` and `exports/page.tsx:150` load it for every user. Catalog and scoring GETs are unchanged too.

- [ ] **Step 1: failing tests**

  1. In `tests/admin-only-routes.test.ts`, add these entries to the `ADMIN_ONLY` object (after the `"governance/audit-logs/[id]/legal-hold"` line):
```ts
  // Phase A, A6-1 (audit item 13a): workspace name/time zone/currency, the product catalog and
  // predictive-scoring settings were open to any signed-in user (catalog: partners too).
  "settings/general": ["PATCH"],
  "catalog/[entity]": ["POST"], "catalog/[entity]/[id]": ["PATCH", "DELETE"],
  "catalog/programs": ["POST"], "catalog/programs/[id]": ["PATCH", "DELETE"],
  "lead-scoring/self-learning/settings": ["PUT"], "lead-scoring/self-learning/feature-catalog": ["PUT", "POST"],
```
  2. Create `tests/settings-general-admin.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A6-1 (audit item 13a): any rep could rename the workspace and change its time zone
// (which drives calling quiet hours) or currency. Reading stays open: every screen loads it.
const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn(), requireTenantAdmin: vi.fn() }));
const settings = vi.hoisted(() => ({ getGeneralSettingsForTenant: vi.fn(), updateGeneralSettingsForTenant: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/admin-modules", () => settings);

import { GET, PATCH } from "@/app/api/settings/general/route";

const rep = { id: "rep-1", tenantId: "tenant-1", isTenantAdmin: false };
const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
const stored = { companyName: "Acme Edu", timezone: "Asia/Kolkata", currency: "INR", language: "en", dateFormat: "dd/MM/yyyy" };

function patch(body: Record<string, unknown>) {
  return new Request("http://localhost/api/settings/general", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

describe("workspace general settings", () => {
  beforeEach(() => {
    auth.requireInternalUser.mockReset().mockResolvedValue(rep);
    auth.requireTenantAdmin.mockReset();
    settings.getGeneralSettingsForTenant.mockReset().mockResolvedValue(stored);
    settings.updateGeneralSettingsForTenant.mockReset().mockImplementation(async (_user: unknown, input: Record<string, unknown>) => ({ ...stored, ...input }));
  });

  it("any internal user can still read them", async () => {
    const response = await GET(new Request("http://localhost/api/settings/general"));
    expect(response.status).toBe(200);
    expect((await response.json()).timezone).toBe("Asia/Kolkata");
  });

  it("a rep can't change them", async () => {
    auth.requireTenantAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    const response = await PATCH(patch({ companyName: "Renamed", timezone: "America/New_York", currency: "USD" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "Only workspace admins can change workspace settings." });
    expect(settings.updateGeneralSettingsForTenant).not.toHaveBeenCalled();
    expect(auth.requireInternalUser).not.toHaveBeenCalled();
  });

  it("a workspace admin can", async () => {
    auth.requireTenantAdmin.mockResolvedValue(admin);
    const response = await PATCH(patch({ companyName: "Acme Education", timezone: "Asia/Kolkata", currency: "INR" }));
    expect(response.status).toBe(200);
    expect(settings.updateGeneralSettingsForTenant).toHaveBeenCalledWith(admin, { companyName: "Acme Education", timezone: "Asia/Kolkata", currency: "INR" });
  });

  it("signed out is 401", async () => {
    auth.requireTenantAdmin.mockRejectedValue(new Error("UNAUTHORIZED"));
    expect((await PATCH(patch({ companyName: "x" }))).status).toBe(401);
  });
});
```

- [ ] **Step 2: run, expected failure**

  `npx vitest run tests/admin-only-routes.test.ts tests/settings-general-admin.test.ts`
  → `admin-only-routes`: the 9 new cases fail ("expected … to match /requireTenantAdmin\(|requirePlatformAdmin\(/"; the catalog and scoring ones also fail the `not.toMatch(/requireCurrentUser\(/)` check). `settings-general-admin`: "a rep can't change them" gets 200 and the update was called; "a workspace admin can" fails because `requireInternalUser` returned the rep.

- [ ] **Step 3: implementation**

  1. `src/app/api/settings/general/route.ts`: change the imports to
```ts
import { requireInternalUser, requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
```
  and replace the PATCH handler with:
```ts
// Phase A, A6-1 (audit item 13a): the workspace name, time zone (calling quiet hours, reminders,
// report days) and currency are workspace settings -- admins only. GET stays open: every screen
// reads the time zone and currency.
export async function PATCH(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const body = await request.json().catch(() => null);
    const updated = await updateGeneralSettingsForTenant(user, body ?? {});
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return userMessage("Only workspace admins can change workspace settings.", 403);
    return serverError("Failed to update general settings", error);
  }
}
```
  2. Catalog. In all four catalog route files, replace `requireCurrentUser` with `requireTenantAdmin` **in the write handlers only**. `catalog/[entity]/route.ts` and `catalog/programs/route.ts` keep `requireCurrentUser` for GET, so import both there. `catalog/[entity]/[id]/route.ts` and `catalog/programs/[id]/route.ts` have no GET, so import only `requireTenantAdmin`. Add `userMessage` to the `@/lib/server/http` import of all four. In every write handler's `catch`, add as the second line (right after the `UNAUTHORIZED` line):
```ts
    if (error instanceof Error && error.message === "FORBIDDEN") return userMessage("Only workspace admins can change the catalog.", 403);
```
  and put this comment above each file's first write handler:
```ts
// Phase A, A6-1: catalog changes (universities, programs, fee plans, eligibility rules…) are
// workspace configuration -- admins only. They were open to any signed-in user, partners included.
```
  3. Scoring. In `lead-scoring/self-learning/settings/route.ts` and `lead-scoring/self-learning/feature-catalog/route.ts`: import `requireTenantAdmin` next to `requireCurrentUser` (GET keeps `requireCurrentUser`) and `userMessage` from `@/lib/server/http`. In PUT (both files) and POST (feature-catalog), replace `requireCurrentUser(request)` with `requireTenantAdmin(request)` and add after the `UNAUTHORIZED` line:
```ts
    if (error instanceof Error && error.message === "FORBIDDEN") return userMessage("Only workspace admins can change predictive scoring settings.", 403);
```
  with the comment `// Phase A, A6-1: like promote/overrides/recompute next door, admins only.` above each changed handler.

- [ ] **Step 4: run, expected pass**

  `npx vitest run tests/admin-only-routes.test.ts tests/settings-general-admin.test.ts` → all pass.
  Also run `npx vitest run tests/self-learning-scoring.test.ts tests/catalog-entity-crud.test.ts tests/catalog-postgres.test.ts`. They call the server functions directly, so they should be unaffected.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean; `npm run test` → green.
  - Source check that no write handler in the changed files still uses `requireCurrentUser`:
    `/usr/bin/grep -n "requireCurrentUser\|requireTenantAdmin" src/app/api/settings/general/route.ts src/app/api/catalog/*/route.ts src/app/api/catalog/*/*/route.ts src/app/api/catalog/programs/route.ts src/app/api/lead-scoring/self-learning/*/route.ts`. Only GET handlers show `requireCurrentUser` / `requireInternalUser`.
  - Manual (local dev server): signed in as a non-admin rep, `curl -X PATCH /api/settings/general` with their cookie → 403 with the message, and the workspace name is unchanged. As the admin, Settings › Workspace saves as before; Settings › Data › Catalog adds and edits a program as before.
  - What workspaces notice: nothing in the browser (these screens were already admin-only). Scripts or integrations that called these endpoints with a non-admin user's session now get 403. None are known.

---

### Task A6-2a: `safeOutboundFetch`, one helper for calls to addresses a workspace configured, pinned to the checked address  (fixes: SEC-11, D4, DNS rebinding)

> **Amended after owner decision 30:** DNS-rebinding pinning is in phase A: the destination is resolved once, every address is checked with the guard's rules, and the connection goes only to a checked address (undici `Agent` with `connect.lookup`), with the URL's host name kept for the Host header and TLS SNI. Adds the `undici` dependency.

**Why:** Six places already do "guard, `redirect: "manual"`, timeout, then fetch", each in its own way (`webhook-outbox.ts:150-153`, `marketplace-sync.ts:151`, `marketplace-events.ts:151`, `marketplace-diagnostics.ts:46`, `communications.ts:1051-1057`, `voice-bot-knowledge.ts:213-224`). Four more do none of it (A6-2b). One helper makes the safe way the easy way, and A6-2c makes it the only way.

DNS rebinding (owner decision 30): `assertSafeOutboundUrl` resolves the host name (`outbound-request-guard.ts:116`), and then `fetch` resolves it **again** to connect. A host name whose DNS answer flips between the two lookups (first a public address, then `127.0.0.1`, `169.254.169.254` or a Docker service) passes the check and still reaches the internal address. The helper now resolves once, checks every address, and connects only to a checked one.

**Design choices:**
- **New file `src/lib/server/safe-fetch.ts`**, not inside `outbound-request-guard.ts`. Tests mock the guard module; if the helper sat in the same module, its internal call would bypass the mock. The guard stays dependency-free (it imports only `node:dns/promises` and `node:net`); `undici` is imported only by `safe-fetch.ts`.
- **The guard returns what it checked.** New `resolveSafeOutboundDestination(rawUrl)` in `outbound-request-guard.ts` runs exactly the existing rules (scheme, blocked host names, literal IPs, every `dns.lookup` answer through `isBlockedIp`) and returns `{ url, hostname, addresses }`. `assertSafeOutboundUrl` becomes a one-line wrapper that discards the result, so its seven existing callers and its test (`tests/outbound-request-guard.test.ts:89-91`, `resolves.toBeUndefined()`) don't change.
- **Pinning with undici.** For each call the helper builds an undici `Agent({ connect: { lookup } })`. The `lookup` never touches DNS: it answers only for the checked host name and only with the checked addresses (all of them for Node's `autoSelectFamily` / `all: true` path, or the first of the wanted family). undici passes `connect` options through to `net.connect` / `tls.connect`, and it sets `servername` (TLS SNI and certificate check) and the `Host` header from the URL, which the helper doesn't change, so HTTPS keeps verifying the certificate against the real host name. Any other host name in `lookup` is refused (`ENOTFOUND`), so nothing can reach an unchecked address. A literal-IP URL needs no lookup and was checked by the guard. One `Agent` per call (no pooling): these are low-volume calls and a pooled agent would need per-host invalidation; it is destroyed after the body is read.
- **Global `fetch` with `dispatcher`, undici 7.** The helper keeps calling the global `fetch` and passes the agent as `dispatcher`. Node 24 bundles undici 7, and an `Agent` from the same major works as a dispatcher for the built-in `fetch`; undici 8 (the npm `latest`) is a different major and isn't supported there. Keeping global `fetch` also keeps every A6-2b test that stubs `fetch` valid. **Version: `undici@7.30.2`** (2026-11-05, the newest 7.x that is more than two weeks old; 7.30.3 came out 2026-12-02). `crm/node_modules` has no `undici`; the outer workspace has `undici@7.21.0` only as a transitive dependency (`../package-lock.json:27105`, required as `^7.19.1`); `crm/package-lock.json` has none. Pinned exactly (no caret) because it sits on the security path: bump it on purpose.
- **No redirects, rather than following up to 3 with a re-check at each hop.** Every caller is a machine-to-machine call to an endpoint an admin typed in (app webhooks, an ERP push URL, a dialler API), where a redirect is a misconfiguration. Following one would re-send the body and the credential headers (`X-API-Key`, `Authorization: Bearer`, click-to-call custom headers) to a host nobody approved, and turn a POST into a GET on 303. The existing guarded sites and A3-10 already refuse redirects the same way. A 3xx comes back as a non-ok answer with its status, and the caller records "HTTP 302", which tells the admin to fix the URL. The one place that legitimately needs redirects (voice-bot knowledge pages fetched from public websites) keeps its own per-hop loop and stays allow-listed in A6-2c.
- **One `AbortSignal.timeout`** covers the connect, the headers and reading the body. Each caller passes its own timeout: 10 s by default, 15 s for app calls and the ERP push (unchanged from today).
- **Size cap:** at most `maxResponseBytes` of the body are read (64 KB by default). The rest is cancelled, and `truncated: true` tells the caller. Callers already keep only 2,000 characters or parse JSON, so nothing needs more, except app report datasets (2 MB, see A6-2b).
- **SMTP is already pinned.** A4-2's `assertSafeSmtpDestination` returns the checked `{ address, servername }`, and A4-3 Step 3 already creates the nodemailer transport with `host: destination.address` and `servername: destination.servername` (a4-messaging.md, the `nodemailer.createTransport({ … })` block; its test asserts `host: "93.184.216.34", servername: "smtp.example.com"`). Nothing to add there.

**Files** (read 2026-12-03):
- Modify `package.json`: `dependencies` (lines 49-107), add `"undici": "7.30.2",` between `"tailwind-merge"` (line 105) and `"zod"` (line 106). Then run `npm run lockfile:update` (`scripts/update-lockfile.sh`: regenerates `crm/package-lock.json` on its own with npm 11 and runs `scripts/check-lockfile.js`). **Never plain `npm install` in `crm/`**: it updates the outer workspace's lockfile. To get it into local `node_modules` afterwards, use `npm ci` the usual way for this repo (outer-workspace mv-aside routine).
- Modify `src/lib/server/outbound-request-guard.ts`: replace `assertSafeOutboundUrl` (lines 87-128) with `resolveSafeOutboundDestination` plus the wrapper.
- Create `src/lib/server/safe-fetch.ts`.
- Tests: append to `tests/outbound-request-guard.test.ts` (its DNS mock is lines 7-11); create `tests/safe-fetch.test.ts`; create `tests/safe-fetch-pinning.test.ts`.

**Interfaces:**
- Guard (`@/lib/server/outbound-request-guard`):
  - `type SafeDestination = { url: URL; hostname: string; addresses: Array<{ address: string; family: 4 | 6 }> }`
  - `resolveSafeOutboundDestination(rawUrl: string): Promise<SafeDestination>` — same refusals and messages as before (`UnsafeDestinationError`).
  - `assertSafeOutboundUrl(rawUrl: string): Promise<void>` — unchanged signature and behaviour.
- Helper (`@/lib/server/safe-fetch`):
  - `safeOutboundFetch(url: string, init?: SafeOutboundInit, options?: SafeOutboundOptions): Promise<SafeOutboundResponse>`
  - `type SafeOutboundInit = Omit<RequestInit, "redirect" | "signal" | "window">`
  - `type SafeOutboundOptions = { timeoutMs?: number; maxResponseBytes?: number }`
  - `type SafeOutboundResponse = { status: number; ok: boolean; headers: Headers; text: string; truncated: boolean }`
  - `class OutboundTimeoutError extends Error` (`name = "OutboundTimeoutError"`, `timeoutMs`; message `"The request timed out after <n> s"`)
  - `DEFAULT_OUTBOUND_TIMEOUT_MS = 10_000`, `DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES = 65_536`
  - `pinnedLookup(destination: SafeDestination)` (a `net` lookup function) and `createPinnedAgent(destination: SafeDestination): Agent` — exported for the tests and for any later caller that must use `undici` directly.
- Throws: `UnsafeDestinationError` (from the guard, before any request), `OutboundTimeoutError`, or the original network error (`TypeError: fetch failed`, whose `cause.code` is `ENOTFOUND` if something asked the pinned lookup for another host). Never returns a followed redirect, never connects to an address the guard didn't check.

- [ ] **Step 1: failing tests.**

(a) Append to `tests/outbound-request-guard.test.ts` (it already mocks `node:dns/promises` as `dnsMocks.lookup`, lines 7-11):
```ts
describe("resolveSafeOutboundDestination (owner decision 30)", () => {
  it("returns the host name and every checked address", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    const destination = await resolveSafeOutboundDestination("https://API.Partner.example/hook");
    expect(destination.hostname).toBe("api.partner.example");
    expect(destination.url.href).toBe("https://api.partner.example/hook");
    expect(destination.addresses).toEqual([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
  });

  it("returns a literal public IP as its own address, without DNS", async () => {
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(resolveSafeOutboundDestination("http://8.8.8.8/x")).resolves.toMatchObject({ hostname: "8.8.8.8", addresses: [{ address: "8.8.8.8", family: 4 }] });
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it("refuses when any answer is private, like assertSafeOutboundUrl", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(resolveSafeOutboundDestination("https://mixed.example/")).rejects.toThrow("resolves to a disallowed address");
  });
});
```

(b) Create `tests/safe-fetch.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "undici";

// Phase A, A6-2a (SEC-11): the one helper for calling an address a workspace configured --
// SSRF guard first, connection pinned to the checked address, redirects never followed, one
// timeout, capped response.
const guard = vi.hoisted(() => ({ resolveSafeOutboundDestination: vi.fn() }));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: guard.resolveSafeOutboundDestination,
}));

import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { OutboundTimeoutError, safeOutboundFetch } from "@/lib/server/safe-fetch";

const fetchMock = vi.fn();
const publicDestination = async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] });

beforeEach(() => {
  guard.resolveSafeOutboundDestination.mockReset().mockImplementation(publicDestination);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("safeOutboundFetch", () => {
  it("checks the address first and never calls a refused one", async () => {
    guard.resolveSafeOutboundDestination.mockRejectedValueOnce(new UnsafeDestinationError("This destination is not allowed"));
    await expect(safeOutboundFetch("http://169.254.169.254/latest/meta-data/")).rejects.toBeInstanceOf(UnsafeDestinationError);
    expect(guard.resolveSafeOutboundDestination).toHaveBeenCalledWith("http://169.254.169.254/latest/meta-data/");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes method, headers and body through, with redirect manual, a timeout signal and a pinned dispatcher", async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"id":"42"}', { status: 201 }));
    const result = await safeOutboundFetch("https://erp.example.com/leads", { method: "POST", headers: { "X-API-Key": "k" }, body: "{}" });
    expect(result).toMatchObject({ status: 201, ok: true, text: '{"id":"42"}', truncated: false });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://erp.example.com/leads");
    expect(init).toMatchObject({ method: "POST", headers: { "X-API-Key": "k" }, body: "{}", redirect: "manual" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.dispatcher).toBeInstanceOf(Agent);
  });

  it("does not follow a redirect -- the 3xx comes back as a failed answer", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:6379/" } }));
    const result = await safeOutboundFetch("https://hooks.example.com/in", { method: "POST" });
    expect(result).toMatchObject({ status: 302, ok: false });
    expect(result.headers.get("location")).toBe("http://127.0.0.1:6379/");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores a caller's attempt to switch redirects back on or bring its own dispatcher", async () => {
    fetchMock.mockResolvedValueOnce(new Response("ok"));
    const own = new Agent();
    await safeOutboundFetch("https://hooks.example.com/in", { redirect: "follow", dispatcher: own } as any);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
    expect(fetchMock.mock.calls[0][1].dispatcher).not.toBe(own);
    await own.close();
  });

  it("reads at most maxResponseBytes and stops the download", async () => {
    const cancel = vi.fn();
    const chunk = new TextEncoder().encode("x".repeat(400));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 10) controller.enqueue(chunk);
        else controller.close();
      },
      cancel,
    });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));
    const result = await safeOutboundFetch("https://big.example.com/", {}, { maxResponseBytes: 1000 });
    expect(result.text).toHaveLength(1000);
    expect(result.truncated).toBe(true);
    expect(cancel).toHaveBeenCalled();
  });

  it("returns the whole body when it fits", async () => {
    fetchMock.mockResolvedValueOnce(new Response("small"));
    expect(await safeOutboundFetch("https://small.example.com/", {}, { maxResponseBytes: 1000 })).toMatchObject({ text: "small", truncated: false });
  });

  it("turns the timeout into OutboundTimeoutError", async () => {
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    }));
    const error = await safeOutboundFetch("https://slow.example.com/", {}, { timeoutMs: 20 }).catch((caught) => caught);
    expect(error).toBeInstanceOf(OutboundTimeoutError);
    expect(error.message).toBe("The request timed out after 1 s");
  });

  it("passes other network errors through unchanged", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(safeOutboundFetch("https://down.example.com/")).rejects.toThrow("fetch failed");
  });
});
```

(c) Create `tests/safe-fetch-pinning.test.ts` — the rebinding case with the **real** guard and a mocked DNS that answers public first and private second, plus a real local socket to prove Node honours the pinned lookup and keeps the Host header:
```ts
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Owner decision 30 (DNS rebinding): resolve once, check every address, connect only to a
// checked one. No external network: the "public" address is never dialled.
const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ default: { lookup: dnsMocks.lookup } }));
// Records the options of every undici Agent the helper builds, and still builds the real one.
const agentOptions = vi.hoisted(() => [] as any[]);
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return { ...actual, Agent: vi.fn(function (options: any) { agentOptions.push(options); return new actual.Agent(options); }) };
});

import { createPinnedAgent, pinnedLookup, safeOutboundFetch } from "@/lib/server/safe-fetch";
import type { SafeDestination } from "@/lib/server/outbound-request-guard";

type LookupAnswer = { error: NodeJS.ErrnoException | null; address: unknown; family?: number };
const ask = (lookup: ReturnType<typeof pinnedLookup>, hostname: string, options: any) =>
  new Promise<LookupAnswer>((resolve) => lookup(hostname, options, (error: any, address: any, family?: number) => resolve({ error, address, family })));

describe("DNS rebinding: public at check time, private at connect time", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    dnsMocks.lookup.mockReset()
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]) // what the guard sees
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]); // what a second lookup would get
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("connects only to the address that was checked, never to the rebound one", async () => {
    const dialled: unknown[] = [];
    // Stands in for undici's connect step: ask the request's dispatcher where to connect.
    fetchMock.mockImplementationOnce(async (url: string, init: any) => {
      expect(init.dispatcher).toBeDefined();
      const lookup = agentOptions.at(-1)?.connect?.lookup;
      expect(typeof lookup).toBe("function");
      const answer = await ask(lookup, new URL(url).hostname, { all: true });
      dialled.push(answer.address);
      return new Response("ok");
    });
    await safeOutboundFetch("http://rebind.example/hook", { method: "POST", body: "{}" });
    expect(dialled).toEqual([[{ address: "93.184.216.34", family: 4 }]]);
    expect(JSON.stringify(dialled)).not.toContain("127.0.0.1");
    expect(dnsMocks.lookup).toHaveBeenCalledTimes(1); // resolved once, by the guard
  });

  it("refuses a destination whose single answer already mixes in a private address", async () => {
    dnsMocks.lookup.mockReset().mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }]);
    await expect(safeOutboundFetch("http://rebind.example/hook")).rejects.toThrow("resolves to a disallowed address");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pinnedLookup", () => {
  const destination: SafeDestination = {
    url: new URL("https://api.partner.example/"),
    hostname: "api.partner.example",
    addresses: [{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }],
  };
  beforeEach(() => dnsMocks.lookup.mockReset().mockResolvedValue([{ address: "127.0.0.1", family: 4 }]));

  it("answers every call shape with checked addresses only, without DNS", async () => {
    const lookup = pinnedLookup(destination);
    expect((await ask(lookup, "api.partner.example", { all: true })).address).toEqual(destination.addresses);
    expect(await ask(lookup, "api.partner.example", { family: 4 })).toMatchObject({ error: null, address: "93.184.216.34", family: 4 });
    expect(await ask(lookup, "api.partner.example", { family: 6 })).toMatchObject({ error: null, address: "2606:2800:220:1::1", family: 6 });
    expect(await ask(lookup, "API.Partner.example", 0)).toMatchObject({ error: null, address: "93.184.216.34" });
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it("refuses any other host name", async () => {
    const answer = await ask(pinnedLookup(destination), "internal.example", { all: true });
    expect(answer.error?.code).toBe("ENOTFOUND");
  });
});

describe("the pinned agent with the real fetch (local socket only)", () => {
  let server: http.Server;
  let port: number;
  const seen: Array<{ host?: string; url?: string }> = [];
  beforeAll(async () => {
    server = http.createServer((request, response) => {
      seen.push({ host: request.headers.host, url: request.url });
      response.end("pinned");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // The guard would refuse 127.0.0.1; here the "checked" address is set by hand so the test
  // needs no outside network. What it proves: Node's fetch uses the dispatcher's lookup, the
  // Host header is the URL's host name, and an unchecked host name never connects.
  const local = (hostname: string): SafeDestination => ({ url: new URL(`http://${hostname}/`), hostname, addresses: [{ address: "127.0.0.1", family: 4 }] });

  it("connects to the pinned address and keeps the URL's host name in the Host header", async () => {
    const agent = createPinnedAgent(local("pinned.test"));
    try {
      const response = await fetch(`http://pinned.test:${port}/hello`, { dispatcher: agent } as any);
      expect(await response.text()).toBe("pinned");
      expect(seen.at(-1)).toEqual({ host: `pinned.test:${port}`, url: "/hello" });
      expect(dnsMocks.lookup).not.toHaveBeenCalled();
    } finally {
      await agent.close();
    }
  });

  it("won't connect for a host name it wasn't pinned to", async () => {
    const agent = createPinnedAgent(local("pinned.test"));
    const before = seen.length;
    try {
      const error = await fetch(`http://other.test:${port}/`, { dispatcher: agent } as any).catch((caught) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(error.cause?.code).toBe("ENOTFOUND");
      expect(seen.length).toBe(before);
    } finally {
      await agent.close();
    }
  });
});
```
(The first block stands in for undici's connect step by calling the recorded `connect.lookup` itself; the third block runs the real undici connect path against a local socket.)

- [ ] **Step 2: run, expected failure.**
  - `npx vitest run tests/outbound-request-guard.test.ts tests/safe-fetch.test.ts tests/safe-fetch-pinning.test.ts`
  - Expected: the new guard tests fail with `resolveSafeOutboundDestination is not a function`; the two new files fail to import (`Failed to resolve import "@/lib/server/safe-fetch"`, and `"undici"` until the dependency is added). The existing guard tests still pass.

- [ ] **Step 3: implementation.**

(a) `package.json` — in `dependencies`, between `"tailwind-merge": "^3.4.0",` and `"zod": "^4.6.7"`:
```json
    "undici": "7.30.2",
```
Then `npm run lockfile:update` → `crm/package-lock.json` gains `node_modules/undici` 7.30.2 and `scripts/check-lockfile.js` passes. Do **not** run plain `npm install` in `crm/`. Check: `/usr/bin/grep -n '"node_modules/undici"' -A2 package-lock.json` → version `7.30.2`. Install locally with the repo's usual `npm ci` routine (outer workspace moved aside), then `node -p "require('undici/package.json').version"` → `7.30.2`.

(b) `src/lib/server/outbound-request-guard.ts` — replace lines 87-128 (the comment and `assertSafeOutboundUrl`) with:
```ts
export type SafeDestination = { url: URL; hostname: string; addresses: Array<{ address: string; family: 4 | 6 }> };

// Validates a tenant-supplied destination URL: scheme, and every DNS-resolved address (so
// "myhost.example.com" that currently resolves to a private IP is caught, not just literal IPs).
// Call this immediately before each actual request, not only at configuration-save time -- a
// hostname's DNS record can change between when a webhook URL was saved and when it's used.
// Returns what it checked, so the caller can connect to exactly those addresses (owner decision
// 30: safe-fetch.ts pins the connection to them, so a DNS answer that flips after this check
// can't reach an internal address).
export async function resolveSafeOutboundDestination(rawUrl: string): Promise<SafeDestination> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeDestinationError("Destination is not a valid URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UnsafeDestinationError("Only http/https destinations are allowed");
  }

  const hostname = url.hostname.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new UnsafeDestinationError("This destination is not allowed");
  }

  // A literal IP in the URL itself (bypasses DNS lookup entirely).
  const literal = net.isIP(hostname);
  if (literal) {
    if (isBlockedIp(hostname)) throw new UnsafeDestinationError("This destination is not allowed");
    return { url, hostname, addresses: [{ address: hostname, family: literal === 6 ? 6 : 4 }] };
  }

  let addresses: { address: string; family: number }[];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new UnsafeDestinationError("Destination hostname could not be resolved");
  }
  if (!addresses.length) {
    throw new UnsafeDestinationError("Destination hostname could not be resolved");
  }
  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new UnsafeDestinationError("This destination resolves to a disallowed address");
    }
  }
  return { url, hostname, addresses: addresses.map(({ address, family }) => ({ address, family: family === 6 ? 6 : 4 })) };
}

export async function assertSafeOutboundUrl(rawUrl: string): Promise<void> {
  await resolveSafeOutboundDestination(rawUrl);
}
```

(c) Create `src/lib/server/safe-fetch.ts`:
```ts
import type { LookupFunction } from "node:net";
import { Agent } from "undici";
import { resolveSafeOutboundDestination, type SafeDestination } from "@/lib/server/outbound-request-guard";

// Phase A, A6-2a (SEC-11, backend audit D4): the one way server code calls an address that a
// workspace configured (app webhooks, external-integration pushes, click-to-call providers...).
//  - The address goes through the SSRF guard immediately before the call (a hostname can start
//    resolving to an internal address after it was saved).
//  - The connection goes only to an address the guard checked (owner decision 30, DNS
//    rebinding): an undici Agent whose connect.lookup answers from the checked list and never
//    asks DNS again. The URL is unchanged, so the Host header and TLS SNI/certificate check use
//    the real host name.
//  - Redirects are never followed: a 3xx comes back as a non-ok answer. Following one would
//    re-send the body and credential headers to a host nobody approved.
//  - One timeout covers connecting, the headers and reading the body.
//  - At most maxResponseBytes of the answer are read; the rest is cancelled (truncated: true).
// Fixed vendor hosts (api.plivo.com...) and env-configured internal services (ML service, voice
// bot service) may still call fetch directly -- see the allow-list in tests/no-bare-fetch.test.ts.
// undici is pinned to the major Node 24 bundles (7.x), so its Agent is a valid dispatcher for the
// built-in fetch.

export const DEFAULT_OUTBOUND_TIMEOUT_MS = 10_000;
export const DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES = 64 * 1024;

export class OutboundTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`The request timed out after ${Math.ceil(timeoutMs / 1000)} s`);
    this.name = "OutboundTimeoutError";
  }
}

export type SafeOutboundInit = Omit<RequestInit, "redirect" | "signal" | "window">;
export type SafeOutboundOptions = { timeoutMs?: number; maxResponseBytes?: number };
export type SafeOutboundResponse = { status: number; ok: boolean; headers: Headers; text: string; truncated: boolean };

// A net/tls lookup that only ever answers with the checked addresses, and only for the checked
// host name. Handles both call shapes Node uses: { all: true } (autoSelectFamily, the default)
// wants an array; otherwise one address and its family.
export function pinnedLookup(destination: SafeDestination): LookupFunction {
  return ((hostname: string, options: unknown, callback: (...args: any[]) => void) => {
    const opts = typeof options === "number" ? { family: options } : ((options ?? {}) as { family?: number | string; all?: boolean });
    const wanted = opts.family === "IPv4" ? 4 : opts.family === "IPv6" ? 6 : Number(opts.family ?? 0);
    const candidates = destination.addresses.filter((entry) => !wanted || entry.family === wanted);
    if (String(hostname).toLowerCase() !== destination.hostname || candidates.length === 0) {
      const error = Object.assign(new Error(`Refusing to connect to ${hostname}: not the checked destination`), { code: "ENOTFOUND", hostname });
      callback(error, opts.all ? [] : "", 0);
      return;
    }
    if (opts.all) {
      callback(null, candidates.map(({ address, family }) => ({ address, family })));
      return;
    }
    callback(null, candidates[0].address, candidates[0].family);
  }) as LookupFunction;
}

export function createPinnedAgent(destination: SafeDestination): Agent {
  return new Agent({ connect: { lookup: pinnedLookup(destination) } as any });
}

function isAbort(error: unknown) {
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

async function readCapped(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: Buffer.concat(chunks).toString("utf8"), truncated: false };
    const room = maxBytes - size;
    if (value.byteLength > room) {
      if (room > 0) chunks.push(Buffer.from(value.subarray(0, room)));
      await reader.cancel().catch(() => undefined);
      return { text: Buffer.concat(chunks).toString("utf8"), truncated: true };
    }
    chunks.push(Buffer.from(value));
    size += value.byteLength;
  }
}

export async function safeOutboundFetch(url: string, init: SafeOutboundInit = {}, options: SafeOutboundOptions = {}): Promise<SafeOutboundResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS;
  const maxBytes = Math.max(0, options.maxResponseBytes ?? DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES);
  const destination = await resolveSafeOutboundDestination(url);
  const dispatcher = createPinnedAgent(destination);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    // Spread first, then force: a caller can't switch redirects back on, drop the timeout or
    // bring its own (unpinned) dispatcher.
    const response = await fetch(url, { ...init, redirect: "manual", signal, dispatcher } as RequestInit);
    const { text, truncated } = await readCapped(response, maxBytes);
    return { status: response.status, ok: response.ok, headers: response.headers, text, truncated };
  } catch (error) {
    if (isAbort(error) || signal.aborted) throw new OutboundTimeoutError(timeoutMs);
    throw error;
  } finally {
    // One agent per call; the body has been read (or the call failed), so close its socket now.
    dispatcher.destroy().catch(() => undefined);
  }
}
```

(d) A6-2b's tests mock the guard's `assertSafeOutboundUrl`. Since the helper now calls `resolveSafeOutboundDestination`, A6-2b Step 1 mocks that instead (amended there, see the note at the top of A6-2b).

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/safe-fetch.test.ts tests/safe-fetch-pinning.test.ts tests/outbound-request-guard.test.ts` → all pass. Run on **Node 24** (`engines` requires it; CI and the Docker image use it). On an older local Node, the local-socket block can fail because that Node's built-in fetch bundles an older undici major.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - `node -p "process.versions.undici"` inside the web image (`docker compose run --rm --no-deps web node -p "process.versions.undici"`) → `7.x`. If it prints `8.x` (a future Node 24 minor), move `undici` in `package.json` to the same 8.x and rerun `npm run lockfile:update`.
  - Real HTTPS check (local, needs internet): `npx tsx -e "import('./src/lib/server/safe-fetch').then(m => m.safeOutboundFetch('https://example.com/')).then(r => console.log(r.status, r.truncated))"` → `200 false` (the certificate was verified against `example.com` while connecting to the pinned IP, so SNI is right).
  - `/usr/bin/grep -rn "resolveSafeOutboundDestination\|createPinnedAgent" src` → only `outbound-request-guard.ts` and `safe-fetch.ts`.
  - No behaviour change for users yet: nothing calls the helper until A6-2b.

---

### Task A6-2b: Put the four unguarded call sites through `safeOutboundFetch`  (fixes: SEC-11)

> **Amended after owner decision 30:** the test mocks below stub the guard's `resolveSafeOutboundDestination` (which `safeOutboundFetch` now calls, A6-2a) instead of `assertSafeOutboundUrl`, answering with a public address; the call-site code is unchanged.

**Why (verified, see Section summary):** anyone who can set these URLs (admins, Integrations-full roles, app developers in the workspace) can point them at `http://169.254.169.254/…`, `http://ml-service:8000`, `http://voice-bot:8765` or `http://redis:6379` inside the VPS network. Three of the four store or return the response body, which turns the call into a read oracle: app action run history (2,000 chars), report cache rows, push attempts, and the click-to-call answer (2,000 chars, returned to **every** rep who presses Call). Redirects are followed, so even a safe-looking public URL can bounce the call inside. Click-to-call has no timeout at all.

**Files:**
- Modify `src/lib/repositories/marketplace-postgres.ts:1-7` (import), `:1425-1488` (`invokeAppAction`; the fetch block is `:1465-1487`), `:1620-1675` (`getAppReportData`; the fetch block is `:1648-1675`)
- Modify `src/lib/repositories/external-integrations-postgres.ts:1-12` (import, constant), `:310-352` (`pushExternalIntegration`)
- Modify `src/lib/server/crm.ts:20` (import next to the guard import), `:2400-2409` (custom-provider branch of `buildClickToCallPayloadForTenant`)
- Test: create `tests/outbound-call-sites.test.ts`; extend `tests/click-to-call.test.ts`

**Interfaces:**
- Consumes `safeOutboundFetch`, `OutboundTimeoutError` (A6-2a).
- Return shapes of `invokeAppAction`, `getAppReportData`, `pushExternalIntegration` and `buildClickToCallPayloadForTenant` are unchanged. New failure texts appear in `errorMessage` / `providerResponse.error`: the guard's messages ("This destination is not allowed", "This destination resolves to a disallowed address", "Destination hostname could not be resolved", "Only http/https destinations are allowed"), "The request timed out after N s", "HTTP 3xx", "App response is larger than 2 MB".
- Constants: in `marketplace-postgres.ts`, `APP_CALL_TIMEOUT_MS = 15_000`, `APP_ACTION_MAX_RESPONSE_BYTES = 64 * 1024`, `APP_REPORT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024`. In `external-integrations-postgres.ts`, `PUSH_MAX_RESPONSE_BYTES = 256 * 1024`. In `crm.ts`, `CLICK_TO_CALL_TIMEOUT_MS = 10_000`, `CLICK_TO_CALL_MAX_RESPONSE_BYTES = 16 * 1024`.

- [ ] **Step 1: failing tests**

  1. Create `tests/outbound-call-sites.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A6-2b (SEC-11): app actions, app report datasets and external-integration pushes go
// through safeOutboundFetch -- guard, no redirects, timeout, size cap.
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) };
});
const guard = vi.hoisted(() => ({ resolveSafeOutboundDestination: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/module-entitlements", () => ({
  assertModuleEnabled: vi.fn().mockResolvedValue(undefined),
  assertTenantModule: vi.fn().mockResolvedValue(undefined),
  isModuleEnabledForTenant: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: guard.resolveSafeOutboundDestination,
}));

import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { getAppReportData, invokeAppAction } from "@/lib/repositories/marketplace-postgres";
import { pushExternalIntegration } from "@/lib/repositories/external-integrations-postgres";

const user = { id: "user-1", tenantId: "tenant-1" };
const fetchMock = vi.fn();
const publicDestination = async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] });
const refused = () => guard.resolveSafeOutboundDestination.mockRejectedValueOnce(new UnsafeDestinationError("This destination resolves to a disallowed address"));

beforeEach(() => {
  dbMocks.query.mockReset();
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
  guard.resolveSafeOutboundDestination.mockReset().mockImplementation(publicDestination);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("automation app action (invokeAppAction)", () => {
  const appRows = () => dbMocks.queryOne
    .mockResolvedValueOnce({ id: "install-1" })
    .mockResolvedValueOnce({ scope: "write" })
    .mockResolvedValueOnce({ webhookUrl: "http://10.0.0.5/hook", name: "App", isActive: true })
    .mockResolvedValueOnce({ inputSchema: [] })
    .mockResolvedValueOnce(null);
  const runRow = () => dbMocks.execute.mock.calls.at(-1)![1] as unknown[];

  it("refuses an internal webhook address without calling it, and records why", async () => {
    appRows();
    refused();
    const result = await invokeAppAction(user, "app-1", "push", {}, "automation-1");
    expect(result).toMatchObject({ status: "FAILED", errorMessage: "This destination resolves to a disallowed address" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(runRow()[6]).toBe("FAILED");
  });

  it("does not follow redirects", async () => {
    appRows();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }));
    const result = await invokeAppAction(user, "app-1", "push", {}, null);
    expect(result).toMatchObject({ status: "FAILED", httpStatus: 302, errorMessage: "HTTP 302" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it("keeps 2,000 characters of a large answer", async () => {
    appRows();
    fetchMock.mockResolvedValueOnce(new Response("y".repeat(100_000), { status: 200 }));
    const result = await invokeAppAction(user, "app-1", "push", {}, null);
    expect(result.status).toBe("SUCCESS");
    expect((result as { responseBody: string }).responseBody).toHaveLength(2000);
  });
});

describe("app report dataset (getAppReportData)", () => {
  const reportRows = () => dbMocks.queryOne
    .mockResolvedValueOnce({ id: "install-1" })
    .mockResolvedValueOnce({ scope: "read" })
    .mockResolvedValueOnce({ webhookUrl: "https://app.example.com/hook", isActive: true, cacheTtlMinutes: 5, columnSchema: [] })
    .mockResolvedValueOnce(null);
  const cacheRow = () => dbMocks.execute.mock.calls.at(-1)![1] as unknown[];

  it("refuses an unsafe address and caches the error, not a response", async () => {
    reportRows();
    refused();
    const result = await getAppReportData(user, "app-1", "admissions", { forceRefresh: true });
    expect(result).toMatchObject({ status: "ERROR", errorMessage: "This destination resolves to a disallowed address", rows: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cacheRow()[5]).toBe("ERROR");
  });

  it("rejects an answer over 2 MB", async () => {
    reportRows();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ rows: [{ note: "z".repeat(2 * 1024 * 1024) }] }), { status: 200 }));
    const result = await getAppReportData(user, "app-1", "admissions", { forceRefresh: true });
    expect(result).toMatchObject({ status: "ERROR", errorMessage: "App response is larger than 2 MB" });
  });

  it("still reads normal rows", async () => {
    reportRows();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ rows: [{ a: 1 }, { a: 2 }] }), { status: 200 }));
    const result = await getAppReportData(user, "app-1", "admissions", { forceRefresh: true });
    expect(result).toMatchObject({ status: "OK", rows: [{ a: 1 }, { a: 2 }] });
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });
});

describe("external-integration push", () => {
  const integration = () => dbMocks.queryOne
    .mockResolvedValueOnce({ id: "int-1", endpointUrl: "https://erp.example.com/leads", authType: "NONE", httpMethod: "POST", config: { payloadTemplate: "{}" }, secretConfig: {} })
    .mockImplementationOnce(async (_sql: string, params: unknown[]) => ({ id: "attempt-1", status: params[9], errorMessage: params[10], responseStatusCode: params[6] }));

  it("refuses an internal address without calling it", async () => {
    integration();
    refused();
    const attempt = await pushExternalIntegration(user, "int-1", {});
    expect(attempt).toMatchObject({ status: "FAILED", errorMessage: "This destination resolves to a disallowed address" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow redirects", async () => {
    integration();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "http://172.17.0.1/" } }));
    const attempt = await pushExternalIntegration(user, "int-1", {});
    expect(attempt).toMatchObject({ status: "FAILED", responseStatusCode: 301, errorMessage: "Request failed with status 301" });
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it("a timeout is recorded as 'Request timed out'", async () => {
    integration();
    fetchMock.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    const attempt = await pushExternalIntegration(user, "int-1", {});
    expect(attempt).toMatchObject({ status: "FAILED", errorMessage: "Request timed out" });
  });
});
```
  2. In `tests/click-to-call.test.ts`: below the existing `vi.mock` lines, add
```ts
const guardMocks = vi.hoisted(() => ({ resolveSafeOutboundDestination: vi.fn() }));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: guardMocks.resolveSafeOutboundDestination,
}));
```
  add `guardMocks.resolveSafeOutboundDestination.mockReset().mockImplementation(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] }));` to the `beforeEach`, and append inside the top-level `describe`:
```ts
  describe("custom provider call (SEC-11)", () => {
    it("refuses an internal address without calling it", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ config: { clickToCallUrl: "http://169.254.169.254/latest/meta-data/" } });
      const { UnsafeDestinationError } = await import("@/lib/server/outbound-request-guard");
      guardMocks.resolveSafeOutboundDestination.mockRejectedValueOnce(new UnsafeDestinationError("This destination is not allowed"));
      const fetchSpy = vi.spyOn(global, "fetch");
      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect(result).toMatchObject({ executed: true, success: false, providerResponse: { error: "This destination is not allowed" } });
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it("calls with redirect manual and a timeout, and does not treat a redirect as success", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ config: { clickToCallUrl: "https://dialer.example.com/call" } });
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success", { status: 302, headers: { location: "http://10.0.0.1/" } }));
      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect(result.success).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const init = fetchSpy.mock.calls[0][1] as RequestInit;
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      fetchSpy.mockRestore();
    });
  });
```

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/outbound-call-sites.test.ts tests/click-to-call.test.ts` → the "refuses" cases call `fetch` and return a different error (the mock has nothing queued). `redirect` is `undefined`. The 2 MB report is accepted. In the click-to-call 302 case, `success` is already `false` (a 302 is not `ok`), but the `redirect`/`signal` assertions fail.

- [ ] **Step 3: implementation**

  1. `src/lib/repositories/marketplace-postgres.ts`
     - Import: `import { safeOutboundFetch } from "@/lib/server/safe-fetch";`
     - Above `invokeAppAction`:
```ts
// Phase A, A6-2b (SEC-11): calls to an app's webhook URL (automation actions, report datasets)
// go through safeOutboundFetch -- SSRF guard, no redirects, 15 s, capped answer.
const APP_CALL_TIMEOUT_MS = 15_000;
const APP_ACTION_MAX_RESPONSE_BYTES = 64 * 1024;
const APP_REPORT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function parseJsonOrNull(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
```
     - In `invokeAppAction`, replace everything from `const controller = new AbortController();` (`:1468`) to the end of the `try/catch/finally` (`:1487`) with:
```ts
  try {
    const headers: Record<string, string> = { "content-type": "application/json", "x-app-timestamp": timestamp, "x-app-event": `action:${actionKey}` };
    Object.assign(headers, appSignatureHeaders(signingRow, timestamp, rawBody));
    const response = await safeOutboundFetch(app.webhookUrl, { method: "POST", headers, body: rawBody }, { timeoutMs: APP_CALL_TIMEOUT_MS, maxResponseBytes: APP_ACTION_MAX_RESPONSE_BYTES });
    const responseBody = response.text.slice(0, 2000);
    if (!response.ok) {
      await recordRun("FAILED", response.status, responseBody, `HTTP ${response.status}`);
      return { status: "FAILED" as const, httpStatus: response.status, errorMessage: `HTTP ${response.status}` };
    }
    await recordRun("SUCCESS", response.status, responseBody, null);
    return { status: "SUCCESS" as const, httpStatus: response.status, responseBody };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Network error";
    await recordRun("FAILED", null, null, errorMessage);
    return { status: "FAILED" as const, errorMessage };
  }
```
     - In `getAppReportData`, delete `const controller = …` and `const timeout = …` (`:1651-1652`), and replace the `try { … } catch { … } finally { clearTimeout(timeout); }` block (`:1659-1675`) with:
```ts
  try {
    const headers: Record<string, string> = { "content-type": "application/json", "x-app-timestamp": timestamp, "x-app-event": `report:${reportKey}` };
    Object.assign(headers, appSignatureHeaders(signingRow, timestamp, rawBody));
    const response = await safeOutboundFetch(report.webhookUrl, { method: "POST", headers, body: rawBody }, { timeoutMs: APP_CALL_TIMEOUT_MS, maxResponseBytes: APP_REPORT_MAX_RESPONSE_BYTES });
    const body = response.ok && !response.truncated ? parseJsonOrNull(response.text) : null;
    if (!response.ok) {
      status = "ERROR";
      errorMessage = `HTTP ${response.status}`;
    } else if (response.truncated) {
      status = "ERROR";
      errorMessage = "App response is larger than 2 MB";
    } else if (!Array.isArray(body?.rows)) {
      status = "ERROR";
      errorMessage = "App response missing a `rows` array";
    } else {
      rows = body.rows.slice(0, 500);
    }
  } catch (error) {
    status = "ERROR";
    errorMessage = error instanceof Error ? error.message : "Network error";
  }
```
  2. `src/lib/repositories/external-integrations-postgres.ts`
     - Import: `import { OutboundTimeoutError, safeOutboundFetch } from "@/lib/server/safe-fetch";`. After `PUSH_TIMEOUT_MS` (`:12`): `const PUSH_MAX_RESPONSE_BYTES = 256 * 1024;`
     - In `pushExternalIntegration`, delete `const controller …` / `const timeout …` (`:321-322`), and replace the `try { … } catch { … } finally { … }` (`:330-352`) with:
```ts
  try {
    // Phase A, A6-2b (SEC-11): SSRF guard, no redirects (the credentials must not follow one),
    // 15 s, at most 256 KB of the answer kept.
    const response = await safeOutboundFetch(resolved.url.toString(), {
      method: resolved.method,
      headers: resolved.headers,
      body: resolved.method === "GET" || resolved.method === "HEAD" ? undefined : JSON.stringify(resolved.body),
    }, { timeoutMs: PUSH_TIMEOUT_MS, maxResponseBytes: PUSH_MAX_RESPONSE_BYTES });
    responseStatusCode = response.status;
    responseBody = response.text ? (response.truncated ? response.text : tryParseJson(response.text)) : null;
    if (response.ok) {
      status = "SUCCESS";
      externalRecordId = extractExternalRecordId(responseBody);
    } else {
      errorMessage = `Request failed with status ${response.status}`;
    }
  } catch (error) {
    // Refused address, timeout or network failure: no status/body at all -- distinct from an
    // HTTP error status, which is handled above.
    errorMessage = error instanceof OutboundTimeoutError ? "Request timed out" : error instanceof Error ? error.message : "Network error";
  }
```
  3. `src/lib/server/crm.ts`
     - Import next to line 20: `import { safeOutboundFetch } from "@/lib/server/safe-fetch";`
     - Near `buildClickToCallPayloadForTenant`: `const CLICK_TO_CALL_TIMEOUT_MS = 10_000; const CLICK_TO_CALL_MAX_RESPONSE_BYTES = 16 * 1024;`
     - Replace the custom-provider branch (`:2400-2409`) with:
```ts
  } else if (url && input.execute !== false) {
    executed = true;
    try {
      // Phase A, A6-2b (SEC-11): the dialler URL goes through the SSRF guard (the answer is shown
      // to the rep, so an internal address would be a read oracle), no redirects, 10 s -- the rep
      // is waiting -- and at most 16 KB of the answer is read.
      const response = await safeOutboundFetch(url, { method, headers, body }, { timeoutMs: CLICK_TO_CALL_TIMEOUT_MS, maxResponseBytes: CLICK_TO_CALL_MAX_RESPONSE_BYTES });
      const responseKeyword = String(config.clickToCallResponseKeyword ?? "success").toLowerCase();
      success = response.ok && (!responseKeyword || response.text.toLowerCase().includes(responseKeyword));
      providerResponse = { status: response.status, ok: response.ok, body: response.text.slice(0, 2000) };
    } catch (error: any) {
      providerResponse = { error: error?.message ?? "Provider request failed" };
    }
  }
```

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/outbound-call-sites.test.ts tests/click-to-call.test.ts tests/safe-fetch.test.ts tests/marketplace.test.ts tests/data-platform-module-gate.test.ts tests/dashboard-widget-app-report.test.ts tests/telephony-module-gate.test.ts` → all pass. If `tests/data-platform-module-gate.test.ts` or `tests/telephony-module-gate.test.ts` now fail with "Destination hostname could not be resolved" (they reach a real call with a made-up host), add the same `vi.mock("@/lib/server/outbound-request-guard", …)` block as in step 1.2 to that file. Do not change assertions.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean; `npm run test` → green.
  - `/usr/bin/grep -n "fetch(" src/lib/repositories/marketplace-postgres.ts src/lib/repositories/external-integrations-postgres.ts src/lib/server/crm.ts` → only `safeOutboundFetch(` matches.
  - Manual (local dev server, admin): Settings › Integrations › Phone system, set the click-to-call URL to `http://127.0.0.1:3000/api/health` and press "Generate Payload" with execute on (or click Call on a lead). The result shows `providerResponse.error: "This destination is not allowed"`, and nothing reaches the local server. With a public test endpoint (e.g. a webhook.site URL) the call still goes out.
  - What workspaces notice: integrations pointed at private/internal addresses, or at a URL that redirects, now fail with a clear message (app action run history, report widget error, push attempt, click-to-call result). Before the deploy, run this read-only query to see which configured URLs will start failing:
```sql
select 'app' as kind, id, "webhookUrl" as url from "MarketplaceApp" where "webhookUrl" ~* '^https?://(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.|\[)'
union all
select 'integration', id, "endpointUrl" from "ExternalIntegration" where "endpointUrl" ~* '^https?://(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.|\[)'
union all
select 'click-to-call', "tenantId", config->>'clickToCallUrl' from "IntegrationSetting" where type = 'TELEPHONY' and config->>'clickToCallUrl' ~* '^https?://(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.|\[)';
```
    (Hostnames that resolve to private addresses are not caught by the regex. The guard catches them at call time.)

---

### Task A6-2c: A test that fails on a new bare `fetch(` in server code  (fixes: SEC-11, "lint rule banning bare fetch")

> **Coordinator note (2026-12-04):** after the A3 amendments, the automation webhook step calls `safeOutboundFetch` (A3-10a) and `webhook-outbox.ts` delivers background steps (A3-10b). Remove the `automations-postgres.ts` entry from this test's allow-list (it no longer has a direct `fetch`) and keep `webhook-outbox.ts` at 2. Do this task after A3-10a and A3-10b.

**Why:** SEC-11 regressed once already: the guard existed, and later code called `fetch` without it. A source-scan test (same idea as `tests/admin-only-routes.test.ts`, which reads route files with `readFileSync`) makes every new direct `fetch` a deliberate, reviewed decision. A vitest test is used rather than an ESLint rule: the repo's lint config is shared with client code, where `fetch`/`apiFetch` are normal, and a test can carry a per-file count and reason.

**Files:**
- Create `tests/no-bare-fetch.test.ts`

**Interfaces:** none (test only). The allow-list is the contract: file → number of direct `fetch(` calls → reason.

**Scope of the scan:** `src/lib/server`, `src/lib/repositories` and `src/app/api` (route handlers are server code too). Lines that start with `//`, `/*` or `*` are skipped. Counted: `fetch(` not preceded by a letter, digit, `.` or `$` (so `apiFetch(`, `safeOutboundFetch(` and `x.fetch(` don't count), plus `globalThis.fetch(`. Also fails on any `node:http`/`node:https` import (a raw client would bypass the rule).

- [ ] **Step 1: failing test.** Create `tests/no-bare-fetch.test.ts`:
```ts
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// Phase A, A6-2c (SEC-11): server code calls an address a workspace configured only through
// safeOutboundFetch (src/lib/server/safe-fetch.ts): SSRF guard, no redirects, timeout, size cap.
// The files below may still call fetch() directly -- the count and the reason are part of each
// entry. A new direct fetch( anywhere in server code, or one more in a listed file, fails here.
// Use safeOutboundFetch. Only a fixed vendor host or an env-configured internal service may be
// added here, with its reason.
const ROOTS = ["src/lib/server", "src/lib/repositories", "src/app/api"];

const ALLOWED: Record<string, { count: number; reason: string }> = {
  "src/lib/server/safe-fetch.ts": { count: 1, reason: "the helper itself" },
  // Tenant-configured, already guarded inline (guard + redirect manual + timeout). Candidates to
  // move onto safeOutboundFetch later (backend audit D4); counted so no new call slips in.
  "src/lib/server/webhook-outbox.ts": { count: 2, reason: "guarded inline (assertSafeOutboundUrl, redirect manual, timeout)" },
  "src/lib/server/marketplace-sync.ts": { count: 1, reason: "guarded inline" },
  "src/lib/server/marketplace-events.ts": { count: 1, reason: "guarded inline" },
  "src/lib/server/marketplace-diagnostics.ts": { count: 1, reason: "guarded inline" },
  "src/lib/server/communications.ts": { count: 1, reason: "generic HTTP provider, guarded inline (timeout: A4-1)" },
  "src/lib/server/ai-assistant.ts": { count: 1, reason: "AI endpoint, guarded inline" },
  "src/lib/server/voice-bot-knowledge.ts": { count: 1, reason: "public web pages: follows redirects on purpose, guard re-checked at every hop" },
  "src/lib/repositories/automations-postgres.ts": { count: 1, reason: "automation webhook step, guarded inline by A3-10" },
  // Fixed vendor hosts (not configurable by a workspace).
  "src/lib/server/plivo.ts": { count: 2, reason: "api.plivo.com / media.plivo.com" },
  "src/lib/server/voice-bots.ts": { count: 1, reason: "api.plivo.com" },
  "src/lib/server/voice-bot-calls.ts": { count: 3, reason: "api.plivo.com" },
  "src/lib/server/voice-providers.ts": { count: 5, reason: "Google/Azure TTS (guarded), api.anthropic.com, api.groq.com" },
  "src/app/api/integrations/telephony/plivo/test/route.ts": { count: 1, reason: "api.plivo.com" },
  // Administrator-owned internal services, configured only by server env vars.
  "src/lib/server/ml-service-client.ts": { count: 1, reason: "ML_SERVICE_URL" },
  "src/lib/server/connector-health.ts": { count: 1, reason: "ML_SERVICE_URL health check" },
  "src/lib/server/voice-bot-service.ts": { count: 2, reason: "VOICE_BOT_SERVICE_URL" },
  "src/app/api/monitoring/route.ts": { count: 1, reason: "Sentry tunnel, only to the SENTRY_DSN_WEB host" },
  // Not a server call.
  "src/app/api/tracking/script/route.ts": { count: 1, reason: "text of the browser script this route serves" },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

function countFetchCalls(source: string) {
  const code = source.split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
  return (code.match(/(?<![\w.$])fetch\s*\(/g)?.length ?? 0) + (code.match(/\bglobalThis\.fetch\s*\(/g)?.length ?? 0);
}

describe("no bare fetch in server code (SEC-11)", () => {
  const root = process.cwd();
  const files = ROOTS.flatMap((dir) => sourceFiles(join(root, dir)));
  const name = (file: string) => relative(root, file).split(sep).join("/");
  const found = new Map(files.map((file) => [name(file), countFetchCalls(readFileSync(file, "utf8"))]));

  it("every direct fetch( is allow-listed, no more often than allowed", () => {
    const unexpected = [...found]
      .filter(([file, count]) => count > (ALLOWED[file]?.count ?? 0))
      .map(([file, count]) => `${file}: ${count} direct fetch call(s), allowed ${ALLOWED[file]?.count ?? 0} -- use safeOutboundFetch from src/lib/server/safe-fetch.ts`);
    expect(unexpected).toEqual([]);
  });

  it("the allow-list has no stale entries (lower a count when a call moves to safeOutboundFetch)", () => {
    const stale = Object.entries(ALLOWED)
      .filter(([file, entry]) => (found.get(file) ?? 0) < entry.count)
      .map(([file, entry]) => `${file}: allowed ${entry.count}, found ${found.get(file) ?? 0}`);
    expect(stale).toEqual([]);
  });

  it("no server code opens raw HTTP connections instead", () => {
    const raw = files.filter((file) => /from\s+["'](node:)?https?["']|require\(["'](node:)?https?["']\)/.test(readFileSync(file, "utf8"))).map(name);
    expect(raw).toEqual([]);
  });

  it("the SEC-11 call sites use safeOutboundFetch", () => {
    for (const file of ["src/lib/repositories/marketplace-postgres.ts", "src/lib/repositories/external-integrations-postgres.ts", "src/lib/server/crm.ts"]) {
      expect(readFileSync(join(root, file), "utf8"), file).toMatch(/safeOutboundFetch\(/);
    }
  });
});
```

- [ ] **Step 2: run, expected failure.** Write the test **before** A6-2b is merged, or run it on a branch without A6-2b: `npx vitest run tests/no-bare-fetch.test.ts` → the first case lists `marketplace-postgres.ts: 2`, `external-integrations-postgres.ts: 1` and `crm.ts: 1`, and the last case fails. With A6-2a not yet in place, `safe-fetch.ts` is also listed as stale. (If A6-2a/b are already done when you write this, temporarily add `await fetch(url)` to `crm.ts` to see the first case fail, then remove it.)

- [ ] **Step 3: implementation.** No production code. After A6-2a and A6-2b, the counts above are exact as of 2026-12-03 **plus A3-10** (A3-10 keeps one guarded `fetch` in `automations-postgres.ts`). If another task changed a count by the time you run this (A4-1/A4-3 edit `communications.ts`, A4-11 edits `ai-assistant.ts`), run the scan below, check each differing call by hand (it must be guarded, or a fixed host, or env-configured), and fix the count:
```
node -e 'const fs=require("fs"),p=require("path");const w=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>{const f=p.join(d,e.name);return e.isDirectory()?w(f):(/\.(ts|tsx)$/.test(e.name)?[f]:[])});for(const r of ["src/lib/server","src/lib/repositories","src/app/api"])for(const f of w(r)){const c=fs.readFileSync(f,"utf8").split("\n").filter(l=>!/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");const n=(c.match(/(?<![\w.$])fetch\s*\(/g)||[]).length+(c.match(/\bglobalThis\.fetch\s*\(/g)||[]).length;if(n)console.log(n,f)}'
```
  **If A3-10 has not landed yet:** `automations-postgres.ts` still has its unguarded `fetch`, and this test can't tell the difference (count 1 either way). Leave the entry as it is, and do not ship before A3-10.

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/no-bare-fetch.test.ts` → 4 passed.

- [ ] **Step 5: Verify.** `npm run test` → green. Sanity check: add `const x = await fetch("https://example.com");` to any file under `src/lib/server`, and the test fails naming that file. Remove it.

---

### Task A6-3a: Telephony webhook secret and click-to-call header values encrypted at rest; reps no longer receive them  (fixes: SEC-10 remainder)

**Why:** `IntegrationSetting(type='TELEPHONY').config` holds three secrets in plain text, next to a Plivo token that is already encrypted. (1) `webhookSecret` and (2) `previousWebhookSecret` (`telephony-webhook.ts:86-104`). Whoever has them can post fake call events into the workspace: call logs, activities, and "call missed/answered" automations. (3) `clickToCallHeaders[].value` (`crm.ts:2328-2331`), typically the dialler's API key. A database dump or backup leak exposes all three. Separately, **every rep who presses Call** gets the merged header values back in the click-to-call answer (`request.headers`, `crm.ts:2455`), plus the dialler URL (which can also carry a key) and the provider's raw answer. Reps' screens use none of these (`src/hooks/use-click-to-call.ts:25-39`, `src/components/leads/lead-contact-card.tsx:128-131` read only `success`/`blocked`/`blockReason`). Only the admin's "Generate Payload" test tool (`use-integrations-settings.tsx:651-661`) shows them.

**Approach (same pattern as A1-11):** store ciphertext with A1-8's `sealSecret`, and accept legacy plain text when reading (`readStoredSecret`), so the deploy never breaks a live provider. Header **key names** stay readable (they are names like `X-Api-Key`, and the settings editor needs the shape `[{ key, value }]`). Only the values are sealed, one by one, so the stored shape is unchanged. The admin settings screen still receives the current webhook secret and the header values in clear (it copies the secret into the provider's dashboard and edits the headers), which is the same as today and admin-only. The previous webhook secret is no longer sent to the browser at all, only whether there is one (the screen only checks that it exists, `section-phone-system.tsx:151`).

**Files:**
- Create `src/lib/server/telephony-secrets.ts`
- Modify `src/lib/server/telephony-webhook.ts:1-9` (import), `:86-104` (`rotateTelephonyWebhookSecret`), `:136-146` (`verifyTelephonyWebhookRequest`)
- Modify `src/lib/server/crm.ts:20` (imports), `:2184-2190` (`saveTelephonySettingsForTenant` merged config), `:2324-2331` (header building in `buildClickToCallPayloadForTenant`), `:2445-2464` (its return value)
- Modify `src/app/api/integrations/telephony/route.ts:1-5` (import), `:15-35` (`publicTelephonySettings`)
- Modify `scripts/api-regression-smoke.js:280` (read the secret through the settings API instead of raw SQL)
- Modify `src/lib/server/secret-encryption.ts` header comment (written by A1-8): remove the "Still plain text (follow-up…)" sentence and add "telephony webhook secrets and click-to-call header values (A6-3a)" to the encrypted list
- Tests: create `tests/telephony-secrets.test.ts`; extend `tests/telephony-webhook.test.ts` (and change its assertion at `:184`), `tests/telephony-settings-crud.test.ts`, `tests/click-to-call.test.ts`

**Interfaces:**
- Consumes (A1-8, `@/lib/server/secret-encryption`): `sealSecret(value: string): string`, `readStoredSecret(value): string | null`, `isEncryptedSecret(value): value is string`. Consumes `hasIntegrationsAccess(user)` (`@/lib/server/integrations-access`, imports nothing).
- Produces (`@/lib/server/telephony-secrets`):
  - `type ClickToCallHeader = { key: string; value: string }`
  - `openStoredSecretOrNull(value: unknown): string | null`. Decrypts or passes legacy plain text through. Returns `null` for empty or undecryptable values (never throws).
  - `sealClickToCallHeaders(value: unknown): ClickToCallHeader[]`. Every non-empty value sealed. Idempotent.
  - `openClickToCallHeaders(value: unknown): ClickToCallHeader[]`
  - `hasPlaintextTelephonySecrets(config: Record<string, unknown> | null | undefined): boolean`
  - `sealTelephonySecrets(config: Record<string, unknown>): Record<string, unknown>`. Seals the three kinds of secret wherever they are plain. Idempotent. Used by A6-3b.
  - `telephonyConfigForAdmin(config: Record<string, unknown>): Record<string, unknown>`. Returns the current secret and header values in clear, and `previousWebhookSecret: "set" | null`.
- `rotateTelephonyWebhookSecret` keeps its return shape `{ webhookSecret (plain), hasPreviousSecret, previousWebhookSecretExpiresAt }`.
- `buildClickToCallPayloadForTenant` return value, for users **without** integrations access (not admin, not Integrations = Full): `clickToCallUrl: ""`, `request: null`, and `providerResponse` without `body` (status/ok/error/blocked only). Admins and Integrations-full roles get exactly what they get today.

- [ ] **Step 1: failing tests**

  1. Create `tests/telephony-secrets.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { isEncryptedSecret, readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";
import {
  hasPlaintextTelephonySecrets,
  openClickToCallHeaders,
  openStoredSecretOrNull,
  sealClickToCallHeaders,
  sealTelephonySecrets,
  telephonyConfigForAdmin,
} from "@/lib/server/telephony-secrets";

// Phase A, A6-3a (SEC-10 remainder): the telephony webhook secrets and click-to-call header values
// are stored encrypted; plain text written before this change is still read.
describe("click-to-call header values", () => {
  it("are sealed one by one; key names and empty values stay as they are", () => {
    const sealed = sealClickToCallHeaders([{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }]);
    expect(sealed[0].key).toBe("X-Api-Key");
    expect(isEncryptedSecret(sealed[0].value)).toBe(true);
    expect(sealed[1]).toEqual({ key: "X-Empty", value: "" });
    expect(JSON.stringify(sealed)).not.toContain("dialer-key");
  });

  it("open both sealed and legacy plain values", () => {
    expect(openClickToCallHeaders([{ key: "A", value: sealSecret("one") }, { key: "B", value: "legacy" }])).toEqual([{ key: "A", value: "one" }, { key: "B", value: "legacy" }]);
    expect(openClickToCallHeaders(undefined)).toEqual([]);
  });

  it("are never sealed twice", () => {
    const once = sealClickToCallHeaders([{ key: "A", value: "v" }]);
    expect(sealClickToCallHeaders(once)).toEqual(once);
  });
});

describe("telephony config", () => {
  const legacy = { provider: "custom", webhookSecret: "current", previousWebhookSecret: "old", previousWebhookSecretExpiresAt: null, clickToCallHeaders: [{ key: "X-Api-Key", value: "k" }] };

  it("finds plain text and seals all of it, once", () => {
    expect(hasPlaintextTelephonySecrets(legacy)).toBe(true);
    const sealed = sealTelephonySecrets(legacy);
    expect(hasPlaintextTelephonySecrets(sealed)).toBe(false);
    expect(readStoredSecret(sealed.webhookSecret as string)).toBe("current");
    expect(readStoredSecret(sealed.previousWebhookSecret as string)).toBe("old");
    expect(sealed.provider).toBe("custom");
    expect(sealTelephonySecrets(sealed)).toEqual(sealed);
    expect(hasPlaintextTelephonySecrets({ provider: "plivo", webhookSecret: null })).toBe(false);
    expect(hasPlaintextTelephonySecrets(null)).toBe(false);
  });

  it("the admin's settings screen gets the current secret and headers in clear, and only whether a previous secret exists", () => {
    expect(telephonyConfigForAdmin(sealTelephonySecrets(legacy))).toMatchObject({
      provider: "custom", webhookSecret: "current", previousWebhookSecret: "set", clickToCallHeaders: [{ key: "X-Api-Key", value: "k" }],
    });
    expect(telephonyConfigForAdmin({ provider: "" })).toMatchObject({ webhookSecret: null, previousWebhookSecret: null, clickToCallHeaders: [] });
  });

  it("an unreadable value shows as empty instead of breaking the screen", () => {
    expect(openStoredSecretOrNull("v1:bad:bad:bad")).toBeNull();
    expect(telephonyConfigForAdmin({ webhookSecret: "v1:bad:bad:bad" }).webhookSecret).toBeNull();
  });
});
```
  2. `tests/telephony-webhook.test.ts`: add `import { isEncryptedSecret, readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";`. In "moves the current secret to previous and issues a new current secret" (`:175-186`), replace the two assertions at `:184-185` with:
```ts
      expect(readStoredSecret(updateCall[1][0].previousWebhookSecret)).toBe(SECRET);
      expect(isEncryptedSecret(updateCall[1][0].previousWebhookSecret)).toBe(true);
      expect(isEncryptedSecret(updateCall[1][0].webhookSecret)).toBe(true);
      expect(readStoredSecret(updateCall[1][0].webhookSecret)).toBe(result.webhookSecret);
      expect(result.webhookSecret).toMatch(/^[0-9a-f]{32}$/);
```
  and add inside `describe("verifyTelephonyWebhookRequest", …)`:
```ts
    it("accepts a signature made with a secret that is stored encrypted (A6-3a)", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "setting-1", config: { webhookSecret: sealSecret(SECRET) }, isActive: true });
      const timestamp = String(Math.floor(Date.now() / 1000));
      expect(await verifyTelephonyWebhookRequest(TENANT_ID, "{}", { timestamp, signature: sign(SECRET, timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
    });

    it("accepts the encrypted previous secret within the grace window", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({
        id: "setting-1",
        config: { webhookSecret: sealSecret("new-secret"), previousWebhookSecret: sealSecret(SECRET), previousWebhookSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() },
        isActive: true,
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      expect(await verifyTelephonyWebhookRequest(TENANT_ID, "{}", { timestamp, signature: sign(SECRET, timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
    });
```
  3. `tests/telephony-settings-crud.test.ts`: add `import { isEncryptedSecret, readStoredSecret } from "@/lib/server/secret-encryption";` and inside the `describe`:
```ts
  it("stores click-to-call header values encrypted, keeping the key names (A6-3a)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "setting-1", config: { provider: "custom" } })
      .mockResolvedValueOnce({ id: "setting-1", type: "TELEPHONY", config: {}, isActive: true });

    await saveTelephonySettingsForTenant(user, { provider: "custom", clickToCallHeaders: [{ key: "X-Api-Key", value: "dialer-key" }], isActive: true });

    const stored = dbMocks.queryOne.mock.calls[1][1][0].clickToCallHeaders;
    expect(stored[0].key).toBe("X-Api-Key");
    expect(isEncryptedSecret(stored[0].value)).toBe(true);
    expect(readStoredSecret(stored[0].value)).toBe("dialer-key");
  });
```
  4. `tests/click-to-call.test.ts` (after A6-2b's guard mock is in place): add `import { sealSecret } from "@/lib/server/secret-encryption";` and inside the top-level `describe`:
```ts
  describe("custom header values (A6-3a)", () => {
    const sealedConfig = () => ({ config: { clickToCallUrl: "https://dialer.example.com/call?key=url-key", clickToCallHeaders: [{ key: "X-Api-Key", value: sealSecret("dialer-key") }] } });

    it("sends the real header value to the dialler", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(sealedConfig());
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success", { status: 200 }));
      await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect((fetchSpy.mock.calls[0][1] as RequestInit).headers).toMatchObject({ "X-Api-Key": "dialer-key" });
      fetchSpy.mockRestore();
    });

    it("a rep gets the outcome only: no header values, dialler URL or raw provider answer", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(sealedConfig());
      const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValueOnce(new Response("success: internal-detail", { status: 200 }));
      const result = await buildClickToCallPayloadForTenant(user, { phoneNumber: "9876543210" });
      expect(result).toMatchObject({ executed: true, success: true, clickToCallUrl: "", request: null, providerResponse: { status: 200, ok: true } });
      expect(JSON.stringify(result)).not.toContain("dialer-key");
      expect(JSON.stringify(result)).not.toContain("url-key");
      expect(JSON.stringify(result)).not.toContain("internal-detail");
      fetchSpy.mockRestore();
    });

    it("an admin's test tool still gets the full request", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(sealedConfig());
      const result = await buildClickToCallPayloadForTenant({ ...user, isTenantAdmin: true } as any, { phoneNumber: "9876543210", execute: false });
      expect(result.clickToCallUrl).toBe("https://dialer.example.com/call?key=url-key");
      expect(result.request).toMatchObject({ headers: { "X-Api-Key": "dialer-key" } });
    });
  });
```

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/telephony-secrets.test.ts tests/telephony-webhook.test.ts tests/telephony-settings-crud.test.ts tests/click-to-call.test.ts` → `telephony-secrets` can't import the module. The rotate test sees a plain `previousWebhookSecret`. The "encrypted secret" verify tests return `INVALID_SIGNATURE` (the HMAC is computed with the ciphertext). The settings test sees a plain header value. Click-to-call sends the ciphertext as the header value and returns `request.headers` to the rep.

- [ ] **Step 3: implementation**

  1. Create `src/lib/server/telephony-secrets.ts`:
```ts
import { isEncryptedSecret, readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";

// Phase A, A6-3a (SEC-10 remainder): secrets in IntegrationSetting(type 'TELEPHONY').config --
// webhookSecret, previousWebhookSecret and the click-to-call header values -- are stored
// encrypted. Header key names stay readable (the settings editor needs [{ key, value }]); only
// values are sealed. Readers also accept the plain text written before this change, until
// scripts/encrypt-secrets-at-rest.ts (A1-13 + A6-3b) has run. The Plivo token in the same row
// was already encrypted (plivoAuthTokenEncrypted).

export type ClickToCallHeader = { key: string; value: string };

const isPlain = (value: unknown): value is string => typeof value === "string" && value !== "" && !isEncryptedSecret(value);

function headerRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object") : [];
}

export function openStoredSecretOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return readStoredSecret(value);
  } catch {
    return null; // wrong key or damaged value: treat as "not set" rather than failing the caller
  }
}

export function sealClickToCallHeaders(value: unknown): ClickToCallHeader[] {
  return headerRows(value).map((row) => {
    const plain = String(row.value ?? "");
    return { key: String(row.key ?? ""), value: plain ? sealSecret(plain) : "" };
  });
}

export function openClickToCallHeaders(value: unknown): ClickToCallHeader[] {
  return headerRows(value).map((row) => ({ key: String(row.key ?? ""), value: openStoredSecretOrNull(row.value) ?? "" }));
}

export function hasPlaintextTelephonySecrets(config: Record<string, unknown> | null | undefined): boolean {
  if (!config) return false;
  return isPlain(config.webhookSecret) || isPlain(config.previousWebhookSecret) || headerRows(config.clickToCallHeaders).some((row) => isPlain(row.value));
}

export function sealTelephonySecrets(config: Record<string, unknown>): Record<string, unknown> {
  return {
    ...config,
    ...(isPlain(config.webhookSecret) ? { webhookSecret: sealSecret(config.webhookSecret) } : {}),
    ...(isPlain(config.previousWebhookSecret) ? { previousWebhookSecret: sealSecret(config.previousWebhookSecret) } : {}),
    ...(Array.isArray(config.clickToCallHeaders) ? { clickToCallHeaders: sealClickToCallHeaders(config.clickToCallHeaders) } : {}),
  };
}

// Admin settings screen only (GET/POST /api/integrations/telephony): the current secret in clear
// (it is pasted into the provider's dashboard), header values in clear for editing, and only
// whether a previous secret is still in its grace window.
export function telephonyConfigForAdmin(config: Record<string, unknown>): Record<string, unknown> {
  return {
    ...config,
    webhookSecret: openStoredSecretOrNull(config.webhookSecret),
    previousWebhookSecret: config.previousWebhookSecret ? "set" : null,
    clickToCallHeaders: openClickToCallHeaders(config.clickToCallHeaders),
  };
}
```
  2. `src/lib/server/telephony-webhook.ts`
     - Imports: `import { sealSecret } from "@/lib/server/secret-encryption";` and `import { openStoredSecretOrNull } from "@/lib/server/telephony-secrets";`
     - `rotateTelephonyWebhookSecret`: replace the `nextConfig` build and the `return` with:
```ts
  // Phase A, A6-3a: both secrets are stored encrypted; the new one is returned in clear once,
  // for the admin to paste into the provider. A legacy plain-text current secret is encrypted as
  // it moves to "previous".
  const newSecret = randomUUID().replace(/-/g, "");
  const existingSecret = typeof setting.config?.webhookSecret === "string" && setting.config.webhookSecret ? setting.config.webhookSecret : null;
  const nextConfig = {
    ...setting.config,
    webhookSecret: sealSecret(newSecret),
    previousWebhookSecret: existingSecret ? sealSecret(existingSecret) : null,
    previousWebhookSecretExpiresAt: existingSecret ? new Date(now.getTime() + ROTATION_GRACE_MS).toISOString() : null,
  };
```
       …(unchanged `update` and audit log)…
```ts
  return { webhookSecret: newSecret, hasPreviousSecret: !!existingSecret, previousWebhookSecretExpiresAt: nextConfig.previousWebhookSecretExpiresAt };
```
     - `verifyTelephonyWebhookRequest`: `const currentSecret = openStoredSecretOrNull(setting?.config?.webhookSecret);` and `const previousSecret = openStoredSecretOrNull(setting?.config?.previousWebhookSecret);` (the rest is unchanged).
  3. `src/lib/server/crm.ts`
     - Imports: `import { openClickToCallHeaders, sealClickToCallHeaders } from "@/lib/server/telephony-secrets";` and `import { hasIntegrationsAccess } from "@/lib/server/integrations-access";`
     - `saveTelephonySettingsForTenant`, in `mergedConfig` directly after `...safeConfig,`:
```ts
    // Phase A, A6-3a: click-to-call header values (usually the dialler's API key) are stored
    // encrypted. The admin screen gets them back in clear and sends them in clear, so they are
    // re-sealed on every save (sealing is idempotent).
    ...(safeConfig.clickToCallHeaders !== undefined ? { clickToCallHeaders: sealClickToCallHeaders(safeConfig.clickToCallHeaders) } : {}),
```
     - `buildClickToCallPayloadForTenant` header building (`:2326-2332`):
```ts
  const headers = {
    ...(requestType === "JSON" ? { "Content-Type": "application/json" } : {}),
    ...openClickToCallHeaders(config.clickToCallHeaders).reduce((acc, header) => {
      if (header.key) acc[header.key] = merge(header.value);
      return acc;
    }, {} as Record<string, string>),
  };
```
     - Its `return` (`:2445-2464`): before it add
```ts
  // Phase A, A6-3a: the dialler URL (it can carry a key), the request (header values are usually
  // API keys) and the provider's raw answer are for people who manage telephony -- the settings
  // test tool. Reps' call buttons only read success/blocked/blockReason.
  const isPlivo = String(config.provider).toLowerCase() === "plivo";
  const showProviderDetails = hasIntegrationsAccess(user);
  const visibleProviderResponse = !showProviderDetails && providerResponse && "body" in providerResponse
    ? { status: providerResponse.status, ok: providerResponse.ok }
    : providerResponse;
```
       and in the returned object use `clickToCallUrl: isPlivo || !showProviderDetails ? "" : url,`, `providerResponse: visibleProviderResponse,` and `request: isPlivo ? { method: "POST", headers: {}, body: undefined } : showProviderDetails ? { method, headers, body } : null,`. Everything else is unchanged. The Plivo error path keeps `providerResponse.error`, which the route at `click-to-call/route.ts:12-14` reads.
  4. `src/app/api/integrations/telephony/route.ts`: import `telephonyConfigForAdmin` from `@/lib/server/telephony-secrets`, and in `publicTelephonySettings` change the final `return` to
```ts
  return { ...settings, config: { ...telephonyConfigForAdmin(config), hasPlivoAuthToken: !!plivoAuthTokenEncrypted }, plivoCallbackUrls, plivoCallbackError };
```
  5. `scripts/api-regression-smoke.js:280`: replace the raw SQL read with the settings API (the secret is ciphertext in the database now):
```js
  // A6-3a: the telephony webhook secret is encrypted at rest; the admin settings API returns it in clear.
  const telephonySettings = await api(user, "GET", "/api/integrations/telephony", undefined, [200, 403], "telephony settings (admin)");
  const telephonySetting = telephonySettings?.config?.webhookSecret ? { secret: telephonySettings.config.webhookSecret } : null;
```
     (the following `if (telephonySetting?.secret)` block is unchanged).

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/telephony-secrets.test.ts tests/telephony-webhook.test.ts tests/telephony-settings-crud.test.ts tests/click-to-call.test.ts tests/telephony-module-gate.test.ts tests/secret-at-rest-helpers.test.ts` → all pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean; `npm run test` → green.
  - `/usr/bin/grep -rn "webhookSecret\|previousWebhookSecret\|clickToCallHeaders" src --include='*.ts'` → every server read goes through `openStoredSecretOrNull` / `openClickToCallHeaders` / `telephonyConfigForAdmin`, and every write through `sealSecret` / `sealClickToCallHeaders` (`src/app/dashboard/**` only sees the admin API's decrypted view).
  - Manual (local dev server, admin): Settings › Integrations › Phone system. "Rotate secret" shows a new secret, and `select config->>'webhookSecret' from "IntegrationSetting" where type = 'TELEPHONY'` shows `v1:…`. Add a custom header, save, and reload: the value shows in clear in the editor and as `v1:…` in the database. "Generate Payload" still copies the full request. As a rep, pressing Call on a lead still starts the call, and the browser devtools response has `request: null`.
  - `node scripts/api-regression-smoke.js` against the local dev server (if you have it set up): the signed telephony webhook check still passes.
  - What workspaces notice: nothing. Existing plain-text secrets keep working until A6-3b's backfill encrypts them.

---

### Task A6-3b: Add telephony secrets to the A1-13 backfill  (fixes: SEC-10 remainder, existing rows)

**Why:** A6-3a encrypts on write. Rows saved before the deploy stay plain text until an admin rotates or saves. A1-13 already ships the one-off, idempotent backfill (`src/lib/server/secret-backfill.ts`, `scripts/encrypt-secrets-at-rest.ts`, `scripts/secrets-at-rest-smoke.ts`), so telephony is added to it rather than building a second script.

**Files (all created by A1-13; this task edits them after A1-13 is done):**
- Modify `src/lib/server/secret-backfill.ts` (counts type, initial counts, one new block before the TOTP block)
- Modify `scripts/secrets-at-rest-smoke.ts` (one more row, three more checks)
- Modify `scripts/encrypt-secrets-at-rest.ts` (header comment only)

**Interfaces:**
- `SecretBackfillCounts` gains `telephony: number` (TELEPHONY settings rows changed, or that would change in dry-run).
- Consumes `hasPlaintextTelephonySecrets`, `sealTelephonySecrets` (A6-3a). Same optimistic `where id = $2 and config = $3::jsonb` update as A1-13's inbound-webhook block, so a row an admin saves meanwhile is skipped, not overwritten.

- [ ] **Step 1: failing smoke.** In `scripts/secrets-at-rest-smoke.ts`:
  - add `import { openClickToCallHeaders } from "../src/lib/server/telephony-secrets";`
  - after the `INBOUND_WEBHOOK` insert:
```ts
    const telephonySettingId = randomUUID();
    await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive") values ($1, $2, 'TELEPHONY', $3, true)`, [telephonySettingId, tenantId, {
      provider: "custom", clickToCallUrl: "https://dialer.smoke.invalid/call", webhookSecret: "tel-current", previousWebhookSecret: "tel-previous",
      clickToCallHeaders: [{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }],
    }]);
```
  - extend the dry-run check to `… && dry.totpSeeds === 1 && dry.telephony === 1`
  - after the TOTP seed check:
```ts
    const telephony = (await q(`select config from "IntegrationSetting" where id = $1`, [telephonySettingId])).rows[0].config;
    check(isEncryptedSecret(telephony.webhookSecret) && readStoredSecret(telephony.webhookSecret) === "tel-current", "telephony webhook secret is encrypted and reads back");
    check(isEncryptedSecret(telephony.previousWebhookSecret) && readStoredSecret(telephony.previousWebhookSecret) === "tel-previous", "telephony previous webhook secret is encrypted and reads back");
    check(isEncryptedSecret(telephony.clickToCallHeaders[0].value) && JSON.stringify(openClickToCallHeaders(telephony.clickToCallHeaders)) === JSON.stringify([{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }]) && telephony.provider === "custom", "click-to-call header values are encrypted, names and other settings untouched");
```
  - the success line's expected count goes from 12 to 15 (A1-13 prints the number of checks; nothing to change there).

- [ ] **Step 2: run, expected failure.** `npx tsx scripts/secrets-at-rest-smoke.ts` → `AssertionError: dry run counts one of each and skips the empty provider` (`dry.telephony` is `undefined`).

- [ ] **Step 3: implementation.** In `src/lib/server/secret-backfill.ts`:
  - import: `import { hasPlaintextTelephonySecrets, sealTelephonySecrets } from "@/lib/server/telephony-secrets";`
  - type: `export type SecretBackfillCounts = { apiKeys: number; communicationProviders: number; externalIntegrations: number; inboundWebhooks: number; telephony: number; totpSeeds: number };` and add `telephony: 0` to the initial `counts`.
  - after the `INBOUND_WEBHOOK` loop, before the TOTP block:
```ts
  // Phase A, A6-3b: telephony webhook secrets and click-to-call header values (A6-3a).
  const telephonySettings = await queryAsSystem<{ id: string; config: Record<string, unknown> }>(
    `select id, config from "IntegrationSetting" where type = 'TELEPHONY'${scope()}`, args);
  for (const row of telephonySettings) {
    if (!hasPlaintextTelephonySecrets(row.config)) continue;
    counts.telephony += 1;
    if (dryRun) continue;
    await executeAsSystem(`update "IntegrationSetting" set config = $1 where id = $2 and config = $3::jsonb`, [sealTelephonySecrets(row.config), row.id, JSON.stringify(row.config)]);
  }
```
  - In `scripts/encrypt-secrets-at-rest.ts`'s header comment, add "telephony webhook secrets and click-to-call header values" to the list.

- [ ] **Step 4: run, expected pass.** `npx tsx scripts/secrets-at-rest-smoke.ts` → `secrets-at-rest-smoke: 15 checks passed`.

- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean. Locally: `npx tsx scripts/encrypt-secrets-at-rest.ts --dry-run` shows a `telephony` count. Run it without `--dry-run`, then `--dry-run` again → all zeros. A Plivo workspace still places calls (the Plivo token is not touched), and a signed telephony webhook is still accepted. Production runbook: unchanged from A1-13 (one run after the deploy that contains A1-9..A1-12 **and A6-3a**).

---

## Decisions needed from the owner

1. **Who may edit the product catalog (A6-1)?** Universities, programs, courses, intakes, fee plans, scholarship and eligibility rules feed applications, numbering and the voice bot's knowledge. Today any signed-in user can change them, partners included.
   - **A. (Recommended, planned)** Workspace admins only. This matches where the screen lives (Settings › Data › Catalog, already admin-only in the browser).
   - B. Admins **and** roles with Applications = "manage" (`canUseApplications(user, "manage")`, `src/lib/application-access.ts:6-13`), so an admissions-operations head who isn't a workspace admin can keep fee plans current. Same effort: use `assertApplicationAccess(user, "manage")` in the four catalog routes instead of `requireTenantAdmin`, and leave them out of `tests/admin-only-routes.test.ts`. The Settings › Data › Catalog page would then also need to be reachable for those roles (it isn't today).

2. **Pin outbound connections to the checked IP address (DNS rebinding) in phase A or later (A6-2a)? Answered 2026-12-03 (owner decision 30): phase A.**
   > **Amended after owner decision 30:** done in A6-2a now. `resolveSafeOutboundDestination` resolves once and checks every address; `safeOutboundFetch` connects only to those addresses through an undici `Agent` with a pinned `connect.lookup`, keeping the URL's host name for the Host header and TLS SNI. Adds `undici@7.30.2` (same major as Node 24's built-in fetch). SMTP was already pinned by A4-2/A4-3 (nodemailer connects to the checked address with `servername`). The six older guarded senders (`webhook-outbox.ts`, `marketplace-*.ts`, `communications.ts` HTTP connector, `voice-bot-knowledge.ts`) still resolve twice until they move onto `safeOutboundFetch` (see Risks).

---

## Risks / notes

- **Existing integrations that point at internal addresses or redirect will stop working (A6-2b).** Run the read-only query in A6-2b Step 5 on production before deploying, and tell affected customers. A URL that only redirects (most often `http://` → `https://`, or a trailing-slash redirect) now fails with "HTTP 301/302/308". The fix on the customer's side is to enter the final URL. The query can't detect this. Watch app action run history, push attempts and click-to-call results for `HTTP 3xx` in the first days.
- **Order of work.** A1-8 → A6-3a; A1-13 → A6-3b; A3-10 → A6-2c (see A6-2c Step 3). A6-1 and A6-2a/b don't depend on other sections. A1-10 also edits `external-integrations-postgres.ts` (`loadActiveIntegration`, writes). A6-2b edits only `pushExternalIntegration`'s request block. If both are open at once, rebase carefully. As the A1 planner noted, A1-10's push test then needs the guard mocked (the same `vi.mock("@/lib/server/outbound-request-guard", …)` block as A6-2b Step 1.2).
- **A1-2 changes who counts as an admin.** Everything in A6-1 uses `requireTenantAdmin`, so it follows. The inline checks the sweep marked OK (`call-scripts.ts:18-21`, `call-campaigns.ts:62-65`, disposition routes, `agent-availability.ts:20`) already use `modules.admin === "full"`, the same rule A1-2 adopts.
- **A5-7 touches the same feature.** A5-7 changes what `PATCH /api/settings/general` stores (language ignored). A6-1 changes who may call it. Separate lines, no conflict. A5's note also suggests a warning on the workspace currency field ("Amounts are not converted"). That is UI wording, not planned here.
- **Rolling back after the backfill.** Once A6-3b's backfill has run, older code would send ciphertext as click-to-call header values and fail every telephony webhook signature. Roll forward, never back, the same as A1's note on the encryption key. `MARKETPLACE_SECRET_ENCRYPTION_KEY` now also protects the telephony secrets.
- **Telephony settings API shape.** `config.previousWebhookSecret` now comes back as `"set"` or `null` instead of the old secret. The only reader is `section-phone-system.tsx:151`, which checks that it exists. The browser never needed the old secret.
- **Follow-ups noticed, not planned:**
  - `POST /api/governance/audit-logs` (`route.ts:58-70`) lets any signed-in user add "EXECUTE COMMAND" audit rows with any `commandId`. It is noise, not tampering (it can't change or hide other rows). Rate-limit it, or check `commandId` against the command list.
  - Catalog **reads** (`GET /api/catalog/*`) stay `requireCurrentUser`, so partners can read fee plans and eligibility rules. This may be intended for partner-submitted applications. Confirm.
  - The already-guarded senders (`webhook-outbox.ts:153,285`, `marketplace-sync.ts:151`, `marketplace-events.ts:151`, `marketplace-diagnostics.ts:46`, `communications.ts:1052`) read the whole response body with no size cap. Moving them onto `safeOutboundFetch` (D4) is mechanical. Lower each A6-2c allow-list count as they move.
  - Click-to-call substitutes `@LeadName`/`@AgentEmail`/phone tokens into the **URL** without URL-encoding (`crm.ts:2303-2325`). A lead name containing `&` or `#` can change the query string. It can't change the host unless the admin's template puts a token there, and the guard checks the final URL anyway. Encode tokens that land in the URL.
  - IPv6 in the guard: a literal IPv6 URL (`http://[::1]/`) is refused only by accident. `URL.hostname` keeps the brackets, so `net.isIP` says no, the DNS lookup of `"[::1]"` fails, and the guard says "could not be resolved". IPv4-mapped addresses are only matched in dotted form (`outbound-request-guard.ts:73`). DNS answers come back dotted (getaddrinfo prints mapped addresses that way), so this is not exploitable today. Strip brackets and handle `::ffff:7f00:1` explicitly when the guard is next touched.
- **DNS rebinding is closed only for calls through `safeOutboundFetch` (decision 30).** The already-guarded senders listed above (webhook outbox, marketplace sync/events/diagnostics, the HTTP message connector in `communications.ts`, voice-bot knowledge pages) still call `assertSafeOutboundUrl` and then a plain `fetch`, which resolves again. Moving each onto `safeOutboundFetch` (D4, mechanical) closes it for them; the voice-bot page fetcher needs its per-hop loop to call `resolveSafeOutboundDestination` + `createPinnedAgent` itself. Worth doing in phase B's first week.
- **`undici` must stay on the major Node bundles.** The pinned `Agent` is passed to Node's built-in `fetch` as `dispatcher`; that is only supported within the same undici major. A6-2a Step 5 checks `process.versions.undici` in the image. When the Node base image moves to a Node line with undici 8, bump `undici` with it (and rerun `tests/safe-fetch-pinning.test.ts`, whose local-socket block catches a mismatch).
- **`/usr/bin/grep`**, not the shell `grep`, for every verification search. macOS has no `timeout`.
