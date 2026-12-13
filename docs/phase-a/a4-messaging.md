# Phase A — Section A4: Messaging, calling and AI sending

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


## Section summary

This section makes the **current** message senders (outbox → SMTP / generic HTTP), the provider
webhook, campaign launches, calling-hours checks, the AI "confirm and send" path and tenant
suspension safe and correct for launch. It does not redesign channels (WhatsApp BSPs, SMS DLT,
email providers are phase C) and does not touch voice bots beyond the quiet-hours check that
click-to-call and voice bots share.

All findings were re-checked against the code on 2026-12-03. Every one is still present:

| Finding | Still true? | Where (verified) |
|---|---|---|
| BE-9 | Yes. One `now` per tick feeds every claim's lease (`communications.ts:1253`, `:1284-1292`). `fetch` has no `signal` (`:1052-1057`). Write-backs are `where id = $3` only (`:1297-1312`). | `src/lib/server/communications.ts` |
| SEC-3 / BE-13 / LEGAL-4 | Yes. Raw-socket SMTP (`:1066-1132`): no STARTTLS, `AUTH PLAIN` in clear on 587/25, no CR/LF stripping, no dot-stuffing, 4xx/5xx replies never recognised, host not run through the guard. Nothing adds an unsubscribe link or `List-Unsubscribe` header. The public unsubscribe API already exists (`src/app/api/public/unsubscribe/[outboxId]/route.ts`), and its POST already handles an RFC 8058 one-click body (the JSON parse fails, so it falls back to the `CHANNEL` scope). | `communications.ts`, `system-email.ts` (nodemailer 10.2.1 installed) |
| SEC-7 | Yes, exactly as described (`src/app/api/communications/webhooks/[channel]/route.ts:7-24`). Also: `CommunicationOutbox` has **no** `providerMessageId` column, so the outbox row can't be found from a provider event today. | route + `migrations/0016` |
| BE-10 | Yes (`marketing-communications.ts:495-540`). **Correction to the audit:** `MarketingCampaignRecipient` has no `stepOrder` column at all (the step lives in `metadata.stepOrder`), so the fix has to add the column before the unique key. | `migrations/0021:54-77` |
| BE-11 / LEGAL-3 | Yes (`telephony-webhook.ts:37-50`, `agent-availability.ts:32-42`, both use `now.getHours()`). The task reminder text uses server `toLocaleString()` (`tasks-postgres.ts:971`). | |
| AI-2 | Yes. The confirm route needs only a signed-in user. `confirmAndSendAiDraft` checks neither the record nor the recipient. `POST /api/communications/outbox` spreads the whole request body into `queueCommunicationForTenant`, so a caller can also set `sourceType`, `providerConfigId`, `scheduledAt`, `fallback` and `deliveryControls`. **UI use of that POST:** only the "Send message" row action in list views (`src/components/views/view-row-actions.tsx:429`, email to the record's own address with `entityType`/`entityId`). | |
| AI-1 | Yes (`ai-assistant.ts:267-276`). The model is a free-text field (settings page `:160`), and the endpoint is any OpenAI-compatible URL (OpenAI, Groq, Anthropic, Gemini or self-hosted). | |
| BE-18 | Yes. API-key auth (`api-keys-postgres.ts:279-321`) never reads `Tenant.status`. SCIM goes through the same function (`scim-http.ts:42`), so one fix covers both. None of the outbox, webhook outbox, automation queue or campaign launch sweeps join `Tenant`. | |

**What existing workspaces will notice** (also stated per task):
- SMTP connectors on port 587/25 now **require STARTTLS** and must use port 25, 465, 587 or 2525 on a public address. A connector that relied on plain text, or that points at an internal host, stops sending, and the outbox shows a clear error.
- A rejected recipient (5xx) now fails at once instead of after 5 retries.
- Marketing and automation emails get a one-line unsubscribe footer and a one-click unsubscribe header.
- The old provider webhook URL (`/api/communications/webhooks/<channel>?tenantId=…&secret=…`) stops working (410). Each connector shows its own webhook URL in Settings › Integrations, and admins paste it into their provider. **Tell the owner:** any provider dashboard already set up with the old URL must be updated.
- Click-to-call quiet hours and agent working hours follow the workspace time zone (India: 21:00–09:00 IST really means IST).
- AI "confirm and send" and the list-view "Send message" only send to the record's own email or phone, and only for people who can open the record.
- AI requests have a per-user limit (20 per minute, 200 per 24 hours), and spend caps now count Claude, Groq and Gemini models.
- A suspended workspace's API keys, SCIM, outbox, webhooks, automations and campaign launches stop, and running campaigns are paused. On reactivation, held messages go out, and any message held more than 7 days past its send time is cancelled ("held over 7 days while suspended") instead of arriving late (owner decision 22). After 7 days or less the paused campaigns carry on; after more than 7 days they stay paused until an admin resumes them, and delayed automation steps and webhook deliveries more than 7 days overdue are cancelled too (owner decision 22b).

**Migrations used:** `0158_messaging_webhook_tokens.sql` (Task A4-5), `0159_campaign_recipient_unique_step.sql` (Task A4-7) and `0160_suspension_cutoffs.sql` (Task A4-13, owner decisions 22 and 22b: `Tenant."suspendedAt"` and the `CANCELLED` statuses; 0155 is A3-10b's and 0152 A1-16's). No other numbers are used.

**Effort:** about 5 developer-days, plus about half a day for the decision 22 amendment to A4-13 (cancel-on-reactivation, campaign resume, smoke checks) and about another half day for decision 22b (`suspendedAt`, long-suspension cut-offs for automation steps and webhooks, run-history rows, campaign note and Resume button): **about 6 days**.

**Order:** A4-1 → A4-2 → A4-3 → A4-4 → A4-5 → A4-6 → A4-7, then A4-8 … A4-13 in any order. A4-3 and A4-4 edit the same `sendMessage`. A4-5 edits the write-back written in A4-1.

**Task list**
- A4-1 Outbox: fresh lease per message, lease-guarded write-back, HTTP timeout (BE-9)
- A4-2 Outbound guard for SMTP host/port (SEC-3)
- A4-3 Replace the hand-written SMTP client with nodemailer (SEC-3, BE-13, LEGAL-4)
- A4-4 One-click unsubscribe header and footer for marketing email (LEGAL-4)
- A4-5 Migration 0158 + per-connector webhook token, events resolved from the outbox row (SEC-7)
- A4-6 New provider webhook route, retire the global secret, show the URL in settings (SEC-7)
- A4-7 Migration 0159 + one transaction per campaign recipient (BE-10)
- A4-8 Quiet hours, agent working hours and the reminder text in the workspace time zone (BE-11, LEGAL-3)
- A4-9 AI confirm-and-send: record access + recipient must belong to the record (AI-2)
- A4-10 Lock down `POST /api/communications/outbox` and apply the approval policy (AI-2)
- A4-11 AI price table, per-user request limits, token/timeout clamps (AI-1)
- A4-12 Suspended workspaces: API keys and SCIM refused (BE-18)
- A4-13 Suspended workspaces: background sweeps skip them, campaigns pause on suspend; on reactivation anything more than 7 days overdue is cancelled, and after a suspension of more than 7 days campaigns stay paused (BE-18; owner decisions 22 and 22b)

---

### Task A4-1: Outbox — fresh lease per message, lease-guarded write-back, HTTP timeout  (fixes: BE-9)

**Why:** A slow tick claims later messages with a lease that has already expired, so the next tick sends them again (SMS/WhatsApp are paid twice). A hung provider call has no timeout. The final write doesn't check that this run still owns the message.

**Files:**
- Modify: `src/lib/server/communications.ts` — `sendGenericHttp` (read `:1037-1064`), `processCommunicationOutbox` (read `:1236-1346`)
- Modify: `tests/communications.test.ts` — the existing outbox tests at `:95-141` and `:172-194` and the fallback test at `:412-446` (their mocks change because the write-backs move from `query` to `queryOne`)
- Test (create): `tests/communications-outbox-lease.test.ts`

**Interfaces:**
- Consumes: `queryOne`, `query` (`@/lib/db/query`). `COMMUNICATION_LEASE_DURATION_MS` already exists in the file.
- Produces: no new exports. `processCommunicationOutbox(limit, now)` can now return a processed item with `status: "LEASE_LOST"`. `sendGenericHttp` passes `signal: AbortSignal.timeout(15000)`. A new body token, `{{outboxId}}`, is available in generic-HTTP body and header templates, as an idempotency key for providers that accept one.

- [ ] **Step 1: failing test.** Create `tests/communications-outbox-lease.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));

const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
  execute: executeMock,
  queryAsSystem: queryMock,
  queryOneAsSystem: queryOneMock,
  executeAsSystem: executeMock,
}));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })),
  UnsafeDestinationError: class extends Error {},
}));

const MESSAGE = {
  id: "outbox-1",
  tenantId: "tenant-1",
  channel: "WHATSAPP",
  recipient: "+919999999999",
  subject: null,
  body: "Hello",
  payload: {},
  attempts: 0,
};
const PROVIDER = {
  id: "provider-1",
  channel: "WHATSAPP",
  providerType: "GENERIC_HTTP",
  config: { endpointUrl: "https://provider.example/send", bodyTemplate: { to: "{{recipient}}", text: "{{body}}", ref: "{{outboxId}}" } },
  secretConfig: {},
};

function primeHappyPath(writeBack: unknown) {
  queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([MESSAGE]);
  queryOneMock
    .mockResolvedValueOnce({ id: "outbox-1" }) // claim
    .mockResolvedValueOnce(PROVIDER) // getProviderForMessage
    .mockResolvedValueOnce({ id: "sender-1", address: "+911111111111" }) // getSenderForMessage
    .mockResolvedValueOnce(writeBack) // lease-guarded SENT write-back
    .mockResolvedValueOnce({ id: "event-1" }); // recordDeliveryEvent insert
}

describe("communication outbox leases (BE-9)", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
    executeMock.mockReset();
    vi.restoreAllMocks();
  });

  it("takes each message's lease from the clock at claim time, not from the tick's start", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ providerMessageId: "p-1" }), { status: 200 }));
    primeHappyPath({ id: "outbox-1" });
    const tickStart = new Date(Date.now() - 10 * 60_000); // a tick that started 10 minutes ago
    const before = Date.now();

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, tickStart);

    const [, claimParams] = queryOneMock.mock.calls[0];
    const lease = new Date(claimParams[1]).getTime();
    expect(lease).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(new Date(claimParams[0]).getTime()).toBeGreaterThanOrEqual(before);
  });

  it("bounds the provider HTTP call with a timeout and passes the outbox id as a token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    primeHappyPath({ id: "outbox-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({ to: "+919999999999", text: "Hello", ref: "outbox-1" });
  });

  it("guards the SENT write-back with the lease this run took", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    primeHappyPath({ id: "outbox-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());

    const [, claimParams] = queryOneMock.mock.calls[0];
    const [writeSql, writeParams] = queryOneMock.mock.calls[3];
    expect(String(writeSql)).toContain("status = 'SENDING' and \"leaseExpiresAt\" = $3::timestamptz");
    expect(writeParams[2]).toBe(claimParams[1]);
  });

  it("records nothing more when another run took the message over meanwhile", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    primeHappyPath(null); // the guarded write-back matched no row

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date());

    expect(result.processed).toEqual([{ id: "outbox-1", status: "LEASE_LOST" }]);
    const eventInserts = queryOneMock.mock.calls.filter(([sql]) => String(sql).includes('insert into "CommunicationDeliveryEvent"'));
    expect(eventInserts).toHaveLength(0);
  });

  it("guards the failure write-back with the lease too", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([MESSAGE]);
    queryOneMock
      .mockResolvedValueOnce({ id: "outbox-1" }) // claim
      .mockResolvedValueOnce(null) // no provider -> COMMUNICATION_PROVIDER_NOT_CONFIGURED
      .mockResolvedValueOnce(null); // failure write-back lost the lease

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date());

    const [failSql] = queryOneMock.mock.calls[2];
    expect(String(failSql)).toContain("status = 'SENDING' and \"leaseExpiresAt\" = $6::timestamptz");
    expect(result.processed).toEqual([{ id: "outbox-1", status: "LEASE_LOST" }]);
  });
});
```

- [ ] **Step 2: run it and see it fail.**
  `npx vitest run tests/communications-outbox-lease.test.ts`
  Expected: 5 failures. The lease is `tickStart + 5 min` (below `before + 5 min`). `init.signal` is undefined and `ref` is `""`. The write-back is a `query` call, so `queryOneMock.mock.calls[3]` is the event insert. `LEASE_LOST` is never returned.

- [ ] **Step 3: implementation.** In `src/lib/server/communications.ts`:

(a) In `replacePayloadTokens`, add the outbox id to the token map:

```ts
function replacePayloadTokens(value: unknown, message: any, sender: any): unknown {
  if (typeof value === "string") {
    return renderTemplate(value, {
      recipient: message.recipient,
      subject: message.subject ?? "",
      body: message.body,
      sender: sender?.address ?? "",
      // BE-9: a stable per-message key, for providers that accept an idempotency key or a
      // client reference -- a retried send then can't create a second message there.
      outboxId: message.id ?? "",
    });
  }
  if (Array.isArray(value)) return value.map((item) => replacePayloadTokens(item, message, sender));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, replacePayloadTokens(nested, message, sender)]));
  }
  return value;
}
```

(b) In `sendGenericHttp`, add the timeout to the `fetch` options (keep everything else):

```ts
const SEND_HTTP_TIMEOUT_MS = 15_000;
// … inside sendGenericHttp:
  const response = await fetch(endpointUrl, {
    method: String(provider.config?.method ?? "POST"),
    headers: { "Content-Type": "application/json", ...headers, ...secretHeaders },
    body: JSON.stringify(replacePayloadTokens(bodyTemplate, message, sender)),
    redirect: "manual",
    // BE-9: a hung provider used to hold the whole outbox until the tick timeout.
    signal: AbortSignal.timeout(SEND_HTTP_TIMEOUT_MS),
  });
```
Put `SEND_HTTP_TIMEOUT_MS` next to `COMMUNICATION_LEASE_DURATION_MS`.

(c) In `processCommunicationOutbox`, replace the claim and the `try { … } catch { … }` block (from `const claimTime = now.toISOString();` down to the `await recordDeliveryEvent(… failed ? "FAILED" : "RETRY_SCHEDULED" …)` call) with:

```ts
    // BE-9: the claim time and lease come from the clock now, per message. The tick's `now` can be
    // minutes old by the time a slow tick gets here, and a lease computed from it was already
    // expired, so the next tick sent the same message again.
    const claimedAt = new Date();
    const claimTime = claimedAt.toISOString();
    const leaseExpiresAt = new Date(claimedAt.getTime() + COMMUNICATION_LEASE_DURATION_MS).toISOString();
    const claimed = await queryOne<{ id: string }>(
      `update "CommunicationOutbox"
       set status = 'SENDING', attempts = attempts + 1, "lastAttemptAt" = $1, "leaseExpiresAt" = $2, "updatedAt" = $1
       where id = $3
         and (status = 'QUEUED' or (status = 'SENDING' and "leaseExpiresAt" is not null and "leaseExpiresAt" <= $1))
       returning id`,
      [claimTime, leaseExpiresAt, message.id],
    );
    if (!claimed) continue;
    try {
      const result = await sendMessage(message);
      const sentAt = new Date().toISOString();
      // Only the run that still holds the lease records the result. If the lease ran out and
      // another run took the message over, that run records it.
      const written = await queryOne<{ id: string }>(
        `update "CommunicationOutbox"
         set status = 'SENT', "sentAt" = $1, "updatedAt" = $1, "leaseExpiresAt" = null, error = null
         where id = $2 and status = 'SENDING' and "leaseExpiresAt" = $3::timestamptz
         returning id`,
        [sentAt, message.id, leaseExpiresAt],
      );
      if (!written) {
        console.warn("Communication outbox lease lost after send", { outboxId: message.id });
        processed.push({ id: message.id, status: "LEASE_LOST" });
        continue;
      }
      await recordDeliveryEvent(message.tenantId, message.id, message.channel, "SENT", result, message.entityType, message.entityId);
      processed.push({ id: message.id, status: "SENT" });
    } catch (error: any) {
      const attempts = Number(message.attempts ?? 0) + 1;
      const failed = attempts >= 5;
      const nextAttemptAt = new Date(now.getTime() + Math.min(60, 2 ** attempts) * 60000).toISOString();
      const written = await queryOne<{ id: string }>(
        `update "CommunicationOutbox"
         set status = $1, error = $2, "nextAttemptAt" = $3, "leaseExpiresAt" = null, "updatedAt" = $4
         where id = $5 and status = 'SENDING' and "leaseExpiresAt" = $6::timestamptz
         returning id`,
        [failed ? "FAILED" : "QUEUED", error?.message ?? "Communication send failed", nextAttemptAt, new Date().toISOString(), message.id, leaseExpiresAt],
      );
      if (!written) {
        processed.push({ id: message.id, status: "LEASE_LOST" });
        continue;
      }
      await recordDeliveryEvent(message.tenantId, message.id, message.channel, failed ? "FAILED" : "RETRY_SCHEDULED", {
        error: error?.message ?? "Communication send failed",
        attempts,
      }, message.entityType, message.entityId);
```
Leave everything after this (the `processed.push` for the failure and the delayed-fallback block) unchanged. Update the comment above `COMMUNICATION_LEASE_DURATION_MS` to say the lease is taken per message.

Why exact timestamp equality is safe: the lease is written from a JS ISO string (millisecond precision) into a `timestamptz` (microsecond precision), so the stored value equals the same string cast back.

(d) Update the existing tests in `tests/communications.test.ts`:
- `"processes queued HTTP connector messages and records sent events"` (`:95`): remove the third `queryMock` value (`.mockResolvedValueOnce(1)`). Insert `.mockResolvedValueOnce({ id: "outbox-1" })` into the `queryOneMock` chain between the sender mock and the `{ id: "event-1" }` mock, with the comment `// lease-guarded SENT write-back`.
- `"the claim's SQL guards on QUEUED-or-expired-lease …"` (`:172`): replace the last assertion with
  ```ts
  const lease = new Date(claimParams[1]).getTime();
  expect(lease - new Date(claimParams[0]).getTime()).toBe(5 * 60 * 1000);
  ```
  The lease is now measured from the claim time, not from the `now` argument.
- `"fires a delayed fallback send once processCommunicationOutbox exhausts retries (FAILED)"` (`:412`): remove `.mockResolvedValueOnce(1); // FAILED update` from `queryMock`. Insert `.mockResolvedValueOnce({ id: "outbox-1" }) // lease-guarded FAILED write-back` into `queryOneMock` right after the `getProviderForMessage -> null` mock. Change `queryOneMock.mock.calls[4]` to `queryOneMock.mock.calls[5]`.

- [ ] **Step 4: run the tests and see them pass.**
  `npx vitest run tests/communications-outbox-lease.test.ts tests/communications.test.ts`
  Expected: all tests pass (5 new; the existing communications tests still pass after the three mock edits).

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0, no output.
  - `npm run lint:crm` → no errors.
  - `npx vitest run tests/communications*.test.ts tests/marketing*.test.ts` → all pass.
  - What workspaces notice: nothing visible. Duplicate sends after a slow tick stop, and a hung HTTP provider times out after 15 s and retries.

---

### Task A4-2: Outbound guard for the SMTP host and port  (fixes: SEC-3 — the unguarded host)

**Why:** The tenant's SMTP host and port go straight to `net.connect`, so the worker can be pointed at `postgres:5432`, `redis:6379` or `169.254.169.254`. This adds a guard for SMTP destinations that also pins the address it checked, so a DNS change can't swap it before the connection is made.

**Files:**
- Modify: `src/lib/server/outbound-request-guard.ts` (read `:1-140`; add after `assertSafeOutboundUrl`)
- Test: `tests/outbound-request-guard.test.ts` (append a `describe` block; read `:1-40` for the DNS mock style)

**Interfaces:**
- Consumes: the file's private `isBlockedIp`, `BLOCKED_HOSTNAMES`, `dns.lookup`.
- Produces:
  ```ts
  export const ALLOWED_SMTP_PORTS: readonly number[]; // [25, 465, 587, 2525]
  export async function assertSafeSmtpDestination(host: string, port: number): Promise<{ address: string; servername: string }>;
  ```
  It throws `UnsafeDestinationError` with a message that A4-3 shows to admins.

- [ ] **Step 1: failing test.** Append to `tests/outbound-request-guard.test.ts`:

```ts
describe("assertSafeSmtpDestination", () => {
  it("allows a public SMTP host on a standard port and returns the vetted address to connect to", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("smtp.example.com", 587)).resolves.toEqual({ address: "93.184.216.34", servername: "smtp.example.com" });
  });

  it.each([22, 80, 443, 5432, 6379, 0, Number.NaN])("rejects non-SMTP port %s without a DNS lookup", async (port) => {
    const { assertSafeSmtpDestination, UnsafeDestinationError } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("smtp.example.com", port)).rejects.toThrow(UnsafeDestinationError);
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it.each(["localhost", "127.0.0.1", "10.0.0.5", "169.254.169.254", "::1"])("rejects internal host %s", async (host) => {
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination(host, 587)).rejects.toThrow();
  });

  it("rejects a hostname that resolves to a private address (e.g. the docker 'postgres' service)", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "172.18.0.3", family: 4 }]);
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("postgres", 587)).rejects.toThrow("disallowed address");
  });

  it("rejects a host containing whitespace, CR/LF or a URL", async () => {
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("smtp.example.com\r\nRCPT", 587)).rejects.toThrow("not a valid host name");
    await expect(assertSafeSmtpDestination("https://smtp.example.com", 587)).rejects.toThrow("not a valid host name");
  });

  it("says when the host can't be resolved (a temporary problem the sender retries)", async () => {
    dnsMocks.lookup.mockRejectedValueOnce(new Error("ENOTFOUND"));
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("nope.example.com", 587)).rejects.toThrow("could not be resolved");
  });
});
```

- [ ] **Step 2: run it and see it fail.**
  `npx vitest run tests/outbound-request-guard.test.ts`
  Expected: the new tests fail with `assertSafeSmtpDestination is not a function`. The existing tests still pass.

- [ ] **Step 3: implementation.** Append to `src/lib/server/outbound-request-guard.ts`:

```ts
// SEC-3: a tenant's SMTP connector (host + port) is a destination the worker connects to, exactly
// like a webhook URL. Only ordinary mail ports are allowed (so the connector can't be used to probe
// postgres:5432, redis:6379 or the ML service), and only public addresses. The vetted address is
// returned so the caller connects to THAT address (with `servername` for TLS), and a DNS answer
// that changes between this check and the connection can't swap in an internal address.
export const ALLOWED_SMTP_PORTS: readonly number[] = [25, 465, 587, 2525];

const HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export async function assertSafeSmtpDestination(host: string, port: number): Promise<{ address: string; servername: string }> {
  if (!Number.isInteger(port) || !ALLOWED_SMTP_PORTS.includes(port)) {
    throw new UnsafeDestinationError(`SMTP port must be one of ${ALLOWED_SMTP_PORTS.join(", ")}`);
  }
  const hostname = String(host ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!hostname) throw new UnsafeDestinationError("SMTP host is required");
  if (BLOCKED_HOSTNAMES.has(hostname)) throw new UnsafeDestinationError("This destination is not allowed");

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new UnsafeDestinationError("This destination is not allowed");
    return { address: hostname, servername: hostname };
  }
  if (!HOSTNAME_PATTERN.test(hostname)) throw new UnsafeDestinationError("SMTP host is not a valid host name");

  let addresses: { address: string }[];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new UnsafeDestinationError("SMTP host could not be resolved");
  }
  if (!addresses.length) throw new UnsafeDestinationError("SMTP host could not be resolved");
  for (const { address } of addresses) {
    if (isBlockedIp(address)) throw new UnsafeDestinationError("This destination resolves to a disallowed address");
  }
  return { address: addresses[0].address, servername: hostname };
}
```

- [ ] **Step 4: run it and see it pass.**
  `npx vitest run tests/outbound-request-guard.test.ts` → all pass (new and existing).

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0.
  - `npm run lint:crm` → no errors.
  - Nobody calls this yet (A4-3 does), so workspaces notice nothing.

---

### Task A4-3: Replace the hand-written SMTP client with nodemailer  (fixes: SEC-3, BE-13, LEGAL-4 — the transport part)

> **Coordinator note (read first):** Task A1-10 (encrypted provider secrets) runs before this one. It changes `getProviderForMessage` to return rows through `withOpenProviderSecrets(...)`. Keep that wrapper when you add `"updatedAt"` to the selects here. `provider.secretConfig` then already holds the decrypted username, password and headers that the nodemailer transport needs.

**Why:** The raw-socket client sends the SMTP password in clear on 587/25 because it never issues STARTTLS. It lets CR/LF from lead data inject headers or SMTP commands, corrupts lines that start with ".", and turns every 4xx/5xx reply into a 15 s timeout that is retried 5 times. nodemailer, already used for system email, fixes all of this. Recipient validation is strict, and a permanent rejection fails the message at once.

**Files:**
- Create: `src/lib/server/smtp-sender.ts`
- Modify: `src/lib/server/communications.ts` — the imports (`:1-14`, remove `net` and `tls`), `getProviderForMessage` (`:967-985`, add `"updatedAt"` to both selects), `sendMessage` (`:1006-1020`), delete `sendSmtpEmail` (`:1066-1132`), and the failure branch of `processCommunicationOutbox` (as rewritten in A4-1)
- Modify: `tests/communications.test.ts` — the guard mock (`:36-39`), adding `assertSafeSmtpDestination`
- Modify (optional, see Step 0): `package.json` `nodemailer` version
- Test (create): `tests/smtp-sender.test.ts`

**Interfaces:**
- Consumes: `assertSafeSmtpDestination(host, port)` from A4-2. `nodemailer.createTransport`.
- Produces (from `@/lib/server/smtp-sender`):
  ```ts
  export class PermanentSendError extends Error { readonly permanent: true }
  export function isPermanentSendError(error: unknown): boolean;
  export function isStrictEmailAddress(value: string): boolean;
  export function headerSafe(value: string): string;           // CR/LF/NUL → single space
  export function mapSmtpError(error: unknown): Error;          // 5xx (not 503) → PermanentSendError, others retryable
  export async function sendSmtpEmail(
    provider: { id: string; updatedAt?: unknown; config?: Record<string, any>; secretConfig?: Record<string, any> },
    sender: { name?: string | null; address?: string | null } | null,
    message: { id: string; recipient: string; subject?: string | null; body: string; headers?: Record<string, string> },
  ): Promise<{ messageId: string | null }>;
  export function closeSmtpTransport(providerId: string): void;
  export function resetSmtpTransportsForTests(): void;
  ```
- `processCommunicationOutbox`: a `PermanentSendError` marks the message `FAILED` at once (no retries).

- [ ] **Step 0 (dependency, optional but recommended):** LEGAL-4 asks for nodemailer ≥ 10.6.3 (installed: 10.2.1, `package.json:91` says `^10.0.13`). If no other Phase A section has already done it, change `"nodemailer": "^10.0.13"` to `"nodemailer": "^10.6.3"` in `package.json` and run `npm run lockfile:update` (never a plain `npm install` in `crm/`). Expected: `package-lock.json` changes only the nodemailer entries, and `node -e "console.log(require('nodemailer/package.json').version)"` prints ≥ 10.6.3. Skip this step if the version is already ≥ 10.6.3.

- [ ] **Step 1: failing test.** Create `tests/smtp-sender.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => {
  const sendMail = vi.fn();
  const close = vi.fn();
  const createTransport = vi.fn(() => ({ sendMail, close }));
  return { sendMail, close, createTransport };
});
vi.mock("nodemailer", () => ({ default: { createTransport: mail.createTransport } }));

const guard = vi.hoisted(() => ({
  assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })),
}));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeSmtpDestination: guard.assertSafeSmtpDestination,
  UnsafeDestinationError: class UnsafeDestinationError extends Error {},
}));

const provider = (overrides: Record<string, unknown> = {}) => ({
  id: "smtp-1",
  updatedAt: "2026-12-01T00:00:00.000Z",
  config: { host: "smtp.example.com", port: 587, heloDomain: "mail.school.example" },
  secretConfig: { username: "user", password: "secret" },
  ...overrides,
});
const sender = { name: "Admissions", address: "admissions@school.example" };
const message = { id: "outbox-1", recipient: "parent@example.com", subject: "Fees", body: "Hello\n.\nSecond line" };

describe("smtp-sender", () => {
  beforeEach(async () => {
    // Drop pooled transports from the previous test first (this calls close()), then reset the mocks.
    const { resetSmtpTransportsForTests } = await import("@/lib/server/smtp-sender");
    resetSmtpTransportsForTests();
    mail.sendMail.mockReset().mockResolvedValue({ messageId: "<abc@school.example>" });
    mail.close.mockReset();
    mail.createTransport.mockClear();
    guard.assertSafeSmtpDestination.mockClear();
  });

  it("requires STARTTLS on 587, connects to the vetted address and verifies TLS against the host name", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await expect(sendSmtpEmail(provider(), sender, message)).resolves.toEqual({ messageId: "<abc@school.example>" });
    expect(guard.assertSafeSmtpDestination).toHaveBeenCalledWith("smtp.example.com", 587);
    expect(mail.createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: "93.184.216.34", port: 587, secure: false, requireTLS: true, servername: "smtp.example.com",
      pool: true, auth: { user: "user", pass: "secret" }, name: "mail.school.example",
      disableFileAccess: true, disableUrlAccess: true,
    }));
    expect(mail.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: { name: "Admissions", address: "admissions@school.example" },
      to: "parent@example.com",
      subject: "Fees",
      text: "Hello\n.\nSecond line",
    }));
  });

  it("uses implicit TLS on 465", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider({ config: { host: "smtp.example.com", port: 465 } }), sender, message);
    expect(mail.createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 465, secure: true, requireTLS: false }));
  });

  it("reuses the pooled transport for the same connector version and replaces it when the connector changes", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider(), sender, message);
    await sendSmtpEmail(provider(), sender, message);
    expect(mail.createTransport).toHaveBeenCalledTimes(1);
    await sendSmtpEmail(provider({ updatedAt: "2026-12-02T00:00:00.000Z" }), sender, message);
    expect(mail.createTransport).toHaveBeenCalledTimes(2);
    expect(mail.close).toHaveBeenCalledTimes(1);
  });

  it.each(["parent@example.com\r\nRCPT TO:<x@evil.example>", "not-an-email", "a@b", "a..b@example.com", ""])(
    "refuses recipient %j permanently without connecting",
    async (recipient) => {
      const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
      const error = await sendSmtpEmail(provider(), sender, { ...message, recipient }).catch((e) => e);
      expect(isPermanentSendError(error)).toBe(true);
      expect(String(error.message)).toBe("INVALID_RECIPIENT");
      expect(mail.sendMail).not.toHaveBeenCalled();
    },
  );

  it("flattens CR/LF in the subject and the sender name so they can't add headers", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider(), { name: "Adm\r\nBcc: x@evil.example", address: "admissions@school.example" }, { ...message, subject: "Hi\r\nBcc: x@evil.example" });
    const sent = mail.sendMail.mock.calls[0][0];
    expect(sent.subject).toBe("Hi Bcc: x@evil.example");
    expect(sent.from.name).toBe("Adm Bcc: x@evil.example");
  });

  it("passes extra headers through (used for List-Unsubscribe)", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider(), sender, { ...message, headers: { "List-Unsubscribe": "<https://crm.example/api/public/unsubscribe/outbox-1>" } });
    expect(mail.sendMail.mock.calls[0][0].headers).toEqual({ "List-Unsubscribe": "<https://crm.example/api/public/unsubscribe/outbox-1>" });
  });

  it("maps a 550 rejection to a permanent failure and a 451 to a retry", async () => {
    const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
    mail.sendMail.mockRejectedValueOnce(Object.assign(new Error("550 5.1.1 user unknown"), { code: "EENVELOPE", responseCode: 550 }));
    const rejected = await sendSmtpEmail(provider(), sender, message).catch((e) => e);
    expect(isPermanentSendError(rejected)).toBe(true);
    expect(rejected.message).toMatch(/^SMTP_REJECTED_550/);

    mail.sendMail.mockRejectedValueOnce(Object.assign(new Error("451 try later"), { code: "EENVELOPE", responseCode: 451 }));
    const deferred = await sendSmtpEmail(provider(), sender, message).catch((e) => e);
    expect(isPermanentSendError(deferred)).toBe(false);
    expect(deferred.message).toMatch(/^SMTP_TEMPORARY_451/);
  });

  it("drops the pooled connection after a connection/TLS/auth error so the next send reconnects", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    mail.sendMail.mockRejectedValueOnce(Object.assign(new Error("Connection closed"), { code: "ECONNECTION" }));
    await sendSmtpEmail(provider(), sender, message).catch(() => undefined);
    await sendSmtpEmail(provider(), sender, message);
    expect(mail.close).toHaveBeenCalledTimes(1);
    expect(mail.createTransport).toHaveBeenCalledTimes(2);
  });

  it("fails permanently when the connector points at a disallowed destination, without creating a transport", async () => {
    guard.assertSafeSmtpDestination.mockRejectedValueOnce(new Error("SMTP port must be one of 25, 465, 587, 2525"));
    const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
    const error = await sendSmtpEmail(provider({ config: { host: "postgres", port: 5432 } }), sender, message).catch((e) => e);
    expect(isPermanentSendError(error)).toBe(true);
    expect(error.message).toContain("SMTP_DESTINATION_NOT_ALLOWED");
    expect(mail.createTransport).not.toHaveBeenCalled();
  });

  it("retries (not permanent) when the SMTP host can't be resolved right now", async () => {
    guard.assertSafeSmtpDestination.mockRejectedValueOnce(new Error("SMTP host could not be resolved"));
    const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
    const error = await sendSmtpEmail(provider(), sender, message).catch((e) => e);
    expect(isPermanentSendError(error)).toBe(false);
  });
});
```

Also add a test to `tests/communications-outbox-lease.test.ts` (created in A4-1) proving that a permanent error fails the message at once:

```ts
  it("fails a message at once (no retries) when the send error is permanent", async () => {
    const { PermanentSendError } = await import("@/lib/server/smtp-sender");
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...MESSAGE, channel: "EMAIL", recipient: "bad", attempts: 0 }]);
    queryOneMock
      .mockResolvedValueOnce({ id: "outbox-1" }) // claim
      .mockResolvedValueOnce({ id: "smtp-1", channel: "EMAIL", providerType: "SMTP", config: { host: "smtp.example.com", port: 587 }, secretConfig: {} })
      .mockResolvedValueOnce({ id: "sender-1", address: "admissions@school.example" })
      .mockResolvedValueOnce({ id: "outbox-1" }) // failure write-back
      .mockResolvedValueOnce({ id: "event-1" });
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date());
    expect(result.processed[0]).toMatchObject({ id: "outbox-1", status: "FAILED", error: "INVALID_RECIPIENT" });
    expect(queryOneMock.mock.calls[3][1][0]).toBe("FAILED");
    expect(PermanentSendError).toBeTypeOf("function");
  });
```

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/smtp-sender.test.ts tests/communications-outbox-lease.test.ts`
  Expected: `smtp-sender.test.ts` fails to import (`Cannot find module '@/lib/server/smtp-sender'`). The new outbox test fails the same way.

- [ ] **Step 3: implementation.**

(a) Create `src/lib/server/smtp-sender.ts`:

```ts
import nodemailer, { type Transporter } from "nodemailer";
import { assertSafeSmtpDestination } from "@/lib/server/outbound-request-guard";

// Workspace SMTP connectors (SEC-3 / BE-13). Replaces the hand-written socket client in
// communications.ts: nodemailer does STARTTLS (required on 25/587/2525, implicit TLS on 465), dot
// stuffing, MIME and header encoding (Hindi/Tamil subjects), and adds Date and Message-ID.
// Connections are pooled per connector and rebuilt when the connector is edited (cache key =
// id + updatedAt) or after TRANSPORT_TTL_MS, so a changed DNS answer is checked again.

export class PermanentSendError extends Error {
  readonly permanent = true as const;
  constructor(message: string) {
    super(message);
    this.name = "PermanentSendError";
  }
}

export function isPermanentSendError(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { permanent?: unknown }).permanent === true;
}

const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// A plain addr-spec only (no display name, no quoted local part, no comments): what a CRM record
// holds. Anything else -- CR/LF included -- is refused before a connection is opened.
export function isStrictEmailAddress(value: string): boolean {
  if (typeof value !== "string" || value.length > 254) return false;
  const at = value.lastIndexOf("@");
  if (at < 1 || at > 64) return false;
  const local = value.slice(0, at);
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  return EMAIL_PATTERN.test(value);
}

// Subject and display names come from templates filled with lead data (public forms). nodemailer
// encodes header values, but a line break in them is never wanted: flatten it.
export function headerSafe(value: string): string {
  return String(value ?? "").replace(/[\r\n\0]+/g, " ").trim();
}

type SmtpProvider = { id: string; updatedAt?: unknown; config?: Record<string, any>; secretConfig?: Record<string, any> };
type SmtpSender = { name?: string | null; address?: string | null } | null;
type SmtpMessage = { id: string; recipient: string; subject?: string | null; body: string; headers?: Record<string, string> };

const TRANSPORT_TTL_MS = 10 * 60_000;
const RECONNECT_CODES = new Set(["ECONNECTION", "ETLS", "ESOCKET", "EAUTH", "ETIMEDOUT", "EREQUIRETLS", "EDNS", "EPROTOCOL"]);
const transports = new Map<string, { key: string; transporter: Transporter; createdAt: number }>();

function cacheKey(provider: SmtpProvider) {
  const stamp = provider.updatedAt ? new Date(provider.updatedAt as string).getTime() : 0;
  return `${provider.id}:${Number.isFinite(stamp) ? stamp : 0}`;
}

export function closeSmtpTransport(providerId: string) {
  const entry = transports.get(providerId);
  if (!entry) return;
  transports.delete(providerId);
  try {
    entry.transporter.close();
  } catch {
    // already closed
  }
}

export function resetSmtpTransportsForTests() {
  for (const providerId of [...transports.keys()]) closeSmtpTransport(providerId);
}

async function getTransport(provider: SmtpProvider): Promise<Transporter> {
  const key = cacheKey(provider);
  const cached = transports.get(provider.id);
  if (cached && cached.key === key && Date.now() - cached.createdAt < TRANSPORT_TTL_MS) return cached.transporter;
  if (cached) closeSmtpTransport(provider.id);

  const host = String(provider.config?.host ?? "").trim();
  if (!host) throw new PermanentSendError("SMTP_HOST_REQUIRED");
  const port = Number(provider.config?.port ?? 587);
  let destination: { address: string; servername: string };
  try {
    destination = await assertSafeSmtpDestination(host, port);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "not allowed";
    // A lookup failure can be temporary; a wrong port or an internal address is not.
    if (/could not be resolved/i.test(reason)) throw new Error(`SMTP_HOST_UNRESOLVED: ${reason}`);
    throw new PermanentSendError(`SMTP_DESTINATION_NOT_ALLOWED: ${reason}`);
  }
  const secure = provider.config?.secure === true || port === 465;
  const username = provider.secretConfig?.username ? String(provider.secretConfig.username) : "";
  const password = provider.secretConfig?.password ? String(provider.secretConfig.password) : "";
  const heloDomain = headerSafe(String(provider.config?.heloDomain ?? ""));

  const transporter = nodemailer.createTransport({
    pool: true,
    maxConnections: 2,
    maxMessages: 100,
    host: destination.address,
    port,
    secure,
    // Without implicit TLS, STARTTLS is mandatory: the password must never cross the network in clear.
    requireTLS: !secure,
    servername: destination.servername,
    tls: { minVersion: "TLSv1.2" },
    ...(heloDomain ? { name: heloDomain } : {}),
    auth: username ? { user: username, pass: password } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    dnsTimeout: 5_000,
    // Only our own text goes into the message: no file or URL is ever read.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  transports.set(provider.id, { key, transporter, createdAt: Date.now() });
  return transporter;
}

// 5xx (except 503 "bad sequence") is a permanent refusal: the outbox marks the message FAILED at
// once instead of retrying it 5 times. 4xx and connection problems are retried.
export function mapSmtpError(error: unknown): Error {
  if (isPermanentSendError(error)) return error as Error;
  const e = (error ?? {}) as { responseCode?: number; code?: string; message?: string };
  const responseCode = Number(e.responseCode);
  const detail = headerSafe(String(e.message ?? "")).slice(0, 200);
  if (Number.isFinite(responseCode) && responseCode >= 500 && responseCode < 600 && responseCode !== 503) {
    return new PermanentSendError(`SMTP_REJECTED_${responseCode}: ${detail}`);
  }
  if (Number.isFinite(responseCode) && responseCode >= 400) return new Error(`SMTP_TEMPORARY_${responseCode}: ${detail}`);
  return new Error(`SMTP_${e.code || "SEND_FAILED"}: ${detail}`);
}

export async function sendSmtpEmail(provider: SmtpProvider, sender: SmtpSender, message: SmtpMessage): Promise<{ messageId: string | null }> {
  const recipient = String(message.recipient ?? "").trim();
  if (!isStrictEmailAddress(recipient)) throw new PermanentSendError("INVALID_RECIPIENT");
  const fromAddress = String(sender?.address || provider.config?.fromAddress || "").trim();
  if (!fromAddress) throw new PermanentSendError("SMTP_FROM_REQUIRED");
  if (!isStrictEmailAddress(fromAddress)) throw new PermanentSendError("SMTP_FROM_INVALID");
  const fromName = sender?.name ? headerSafe(String(sender.name)) : "";

  const transporter = await getTransport(provider);
  try {
    const info = await transporter.sendMail({
      from: fromName ? { name: fromName, address: fromAddress } : fromAddress,
      to: recipient,
      subject: headerSafe(String(message.subject ?? "")),
      text: String(message.body ?? ""),
      headers: message.headers,
    });
    return { messageId: info?.messageId ? String(info.messageId) : null };
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code && RECONNECT_CODES.has(code)) closeSmtpTransport(provider.id);
    throw mapSmtpError(error);
  }
}
```
If `tsc` rejects `servername` as a top-level option in the installed `@types/nodemailer`, check `node_modules/@types/nodemailer/lib/smtp-connection/index.d.ts` (the nodemailer source reads `options.servername`, `dist/cjs/smtp-connection/index.js:176`). If the type lacks it, cast the options object `as SMTPTransport.Options & { servername: string }` (import `type SMTPTransport from "nodemailer/lib/smtp-transport"`). Do not move it under `tls`: nodemailer only fills `tls.servername` from the top-level value.

(b) In `src/lib/server/communications.ts`:
- Remove `import net from "net";` and `import tls from "tls";`. Add `import { isPermanentSendError, PermanentSendError, sendSmtpEmail } from "@/lib/server/smtp-sender";`.
- In both selects of `getProviderForMessage`, change `select id, channel, "providerType", name, config, "secretConfig"` to `select id, channel, "providerType", name, config, "secretConfig", "updatedAt"`.
- Replace `sendMessage` with:

```ts
async function sendMessage(message: any) {
  const provider = await getProviderForMessage(message);
  if (!provider) throw new Error("COMMUNICATION_PROVIDER_NOT_CONFIGURED");
  if (provider.channel !== message.channel) throw new Error("COMMUNICATION_PROVIDER_CHANNEL_MISMATCH");
  const sender = await getSenderForMessage(message);

  if (provider.providerType === "SMTP") {
    if (message.channel !== "EMAIL") throw new PermanentSendError("SMTP_ONLY_SUPPORTS_EMAIL");
    const sent = await sendSmtpEmail(provider, sender, { id: message.id, recipient: message.recipient, subject: message.subject, body: message.body });
    return { providerMessageId: sent.messageId };
  }

  const result = await sendGenericHttp(provider, sender, message);
  return { providerMessageId: result.providerMessageId ?? null, providerPayload: result };
}
```
- Delete the whole old `async function sendSmtpEmail(provider: any, sender: any, message: any) { … }` (`:1066-1132`).
- In the failure branch of `processCommunicationOutbox`, change `const failed = attempts >= 5;` to

```ts
      // A permanent refusal (bad address, 5xx, connector pointing somewhere not allowed) is not
      // retried: retrying a 550 five times only delayed every other message.
      const failed = isPermanentSendError(error) || attempts >= 5;
```

(c) In `tests/communications.test.ts`, change the guard mock (`:36-39`) to:

```ts
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })),
  UnsafeDestinationError: class extends Error {},
}));
```

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/smtp-sender.test.ts tests/communications-outbox-lease.test.ts tests/communications.test.ts`
  Expected: all pass.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0.
  - `npm run lint:crm` → no errors.
  - `/usr/bin/grep -n "net.connect\|tls.connect\|AUTH PLAIN" src/lib/server/communications.ts` → no output.
  - `npm run test` → all pass.
  - Manual check against a real mailbox (optional, local): configure an SMTP connector with Gmail/Office 365/SES on 587, queue a message from the list-view "Send message", run `curl -X POST -H "x-cron-secret: $COMMUNICATIONS_CRON_SECRET" http://localhost:3000/api/communications/process-due` (or wait for the worker), and expect the mail to arrive with a `Message-ID`, a `Date`, and a correct UTF-8 subject.
  - What workspaces notice: SMTP connectors on 587/25 must support STARTTLS. Port must be 25/465/587/2525 and the host public. A connector that breaks these rules shows `SMTP_DESTINATION_NOT_ALLOWED: …` on its messages. A bad address fails at once with `INVALID_RECIPIENT` or `SMTP_REJECTED_550: …`.

---

### Task A4-4: One-click unsubscribe header and footer link for marketing email  (fixes: LEGAL-4)

**Why:** No outgoing email carries an unsubscribe link or `List-Unsubscribe` header. Gmail and Yahoo require one-click unsubscribe from bulk senders, and DPDP s.6(4) says withdrawing consent must be as easy as giving it. The unsubscribe page and API already exist, and the API's POST already accepts the RFC 8058 one-click body. Only the link and the header are missing. Effort ≈ 2–3 hours.

**Files:**
- Modify: `src/lib/server/communications.ts` — add `marketingUnsubscribe` near `sendMessage`, change `sendMessage` (as rewritten in A4-3) and `replacePayloadTokens` (as rewritten in A4-1)
- Test (create): `tests/communications-unsubscribe.test.ts`
- Test (create): `tests/unsubscribe-one-click.test.ts`

**Interfaces:**
- Consumes: `appBaseUrlString()` from `@/lib/app-url`. `sendSmtpEmail(…, { headers })` from A4-3.
- Produces:
  ```ts
  export function marketingUnsubscribe(message: { id: string; channel: string; sourceType?: string | null; entityType?: string | null; entityId?: string | null }):
    { pageUrl: string; headers: Record<string, string>; footer: string } | null;
  ```
  A new `{{unsubscribeUrl}}` token for generic-HTTP body templates.
- "Marketing" means `sourceType` `MARKETING_CAMPAIGN` or `AUTOMATION` (journeys run as automations). This is the same set the fatigue rules already treat as marketing (`communications.ts:824`). See Decision D2.

- [ ] **Step 1: failing tests.**

Create `tests/communications-unsubscribe.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
const queryMock = vi.fn();
const queryOneMock = vi.fn();
vi.mock("@/lib/db/query", () => ({
  query: queryMock, queryOne: queryOneMock, execute: vi.fn(),
  queryAsSystem: queryMock, queryOneAsSystem: queryOneMock, executeAsSystem: vi.fn(),
}));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  assertSafeSmtpDestination: vi.fn(),
  UnsafeDestinationError: class extends Error {},
}));
const sendSmtpEmailMock = vi.fn(async () => ({ messageId: "<m1@school.example>" }));
vi.mock("@/lib/server/smtp-sender", () => ({
  sendSmtpEmail: sendSmtpEmailMock,
  isPermanentSendError: () => false,
  PermanentSendError: class extends Error {},
}));

const SMTP_PROVIDER = { id: "smtp-1", channel: "EMAIL", providerType: "SMTP", config: { host: "smtp.example.com", port: 587 }, secretConfig: {} };
const message = (overrides: Record<string, unknown>) => ({
  id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "parent@example.com", subject: "Open day",
  body: "Join us on Saturday.", payload: {}, attempts: 0, entityType: "LEAD", entityId: "lead-1", ...overrides,
});

describe("marketing email unsubscribe (LEGAL-4)", () => {
  const previousAppUrl = process.env.APP_URL;
  beforeEach(() => {
    process.env.APP_URL = "https://crm.example.com";
    queryMock.mockReset();
    queryOneMock.mockReset();
    sendSmtpEmailMock.mockClear();
  });
  afterEach(() => { process.env.APP_URL = previousAppUrl; });

  it("adds List-Unsubscribe, List-Unsubscribe-Post and a footer link to campaign email", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([message({ sourceType: "MARKETING_CAMPAIGN", sourceId: "campaign-1" })]);
    queryOneMock
      .mockResolvedValueOnce(null) // getMarketingDeliveryControls -> no throttle/quiet hours
      .mockResolvedValueOnce({ id: "outbox-1" }) // claim
      .mockResolvedValueOnce(SMTP_PROVIDER)
      .mockResolvedValueOnce({ id: "sender-1", address: "admissions@school.example" })
      .mockResolvedValueOnce({ id: "outbox-1" }) // write-back
      .mockResolvedValueOnce({ id: "event-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date("2026-12-03T06:00:00.000Z")); // 11:30 IST, outside quiet hours

    const [, , sent] = sendSmtpEmailMock.mock.calls[0] as any[];
    expect(sent.headers).toEqual({
      "List-Unsubscribe": "<https://crm.example.com/api/public/unsubscribe/outbox-1>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(sent.body.startsWith("Join us on Saturday.")).toBe(true);
    expect(sent.body).toContain("Unsubscribe: https://crm.example.com/unsubscribe/outbox-1");
  });

  it("leaves transactional email (report schedules, case replies, AI one-off sends) untouched", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([message({ sourceType: "REPORT_SCHEDULE" })]);
    queryOneMock
      .mockResolvedValueOnce({ id: "outbox-1" })
      .mockResolvedValueOnce(SMTP_PROVIDER)
      .mockResolvedValueOnce({ id: "sender-1", address: "admissions@school.example" })
      .mockResolvedValueOnce({ id: "outbox-1" })
      .mockResolvedValueOnce({ id: "event-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());

    const [, , sent] = sendSmtpEmailMock.mock.calls[0] as any[];
    expect(sent.headers).toBeUndefined();
    expect(sent.body).toBe("Join us on Saturday.");
  });

  it("marketingUnsubscribe returns nothing for SMS/WhatsApp or a message not linked to a record", async () => {
    const { marketingUnsubscribe } = await import("@/lib/server/communications");
    expect(marketingUnsubscribe({ id: "o", channel: "SMS", sourceType: "MARKETING_CAMPAIGN", entityType: "LEAD", entityId: "l" })).toBeNull();
    expect(marketingUnsubscribe({ id: "o", channel: "EMAIL", sourceType: "MARKETING_CAMPAIGN", entityType: "MANUAL", entityId: null })).toBeNull();
    expect(marketingUnsubscribe({ id: "o", channel: "EMAIL", sourceType: "AUTOMATION", entityType: "LEAD", entityId: "l" })?.pageUrl).toBe("https://crm.example.com/unsubscribe/o");
  });
});
```

Create `tests/unsubscribe-one-click.test.ts`. It locks in the behaviour the header relies on: mail providers POST `List-Unsubscribe=One-Click` as a form body, not JSON.

```ts
import { describe, expect, it, vi } from "vitest";

const executeMock = vi.fn(async () => 1);
vi.mock("@/lib/db/query", () => ({
  queryOne: vi.fn(async () => ({ id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "parent@example.com", entityType: "LEAD", entityId: "lead-1" })),
  execute: executeMock,
}));
vi.mock("@/lib/server/marketing-journeys", () => ({
  setPreferenceForRecord: vi.fn(async () => undefined),
  cancelPendingJourneyStepsForRecord: vi.fn(async () => undefined),
}));

describe("RFC 8058 one-click unsubscribe", () => {
  it("opts the record out of email when a mail provider posts List-Unsubscribe=One-Click", async () => {
    const { POST } = await import("@/app/api/public/unsubscribe/[outboxId]/route");
    const response = await POST(
      new Request("https://crm.example.com/api/public/unsubscribe/outbox-1", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      }),
      { params: Promise.resolve({ outboxId: "outbox-1" }) },
    );
    expect(response.status).toBe(200);
    const consentInsert = executeMock.mock.calls.find(([sql]) => String(sql).includes('insert into "CommunicationConsent"'));
    expect(consentInsert?.[1]).toEqual(expect.arrayContaining(["tenant-1", "LEAD", "lead-1", "EMAIL"]));
  });
});
```

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/communications-unsubscribe.test.ts tests/unsubscribe-one-click.test.ts`
  Expected: the first two unsubscribe tests fail (`sent.headers` undefined, no footer), and the third fails with `marketingUnsubscribe is not a function`. `unsubscribe-one-click.test.ts` already passes: it guards the existing route against future changes.

- [ ] **Step 3: implementation** in `src/lib/server/communications.ts`.

Add the import `import { appBaseUrlString } from "@/lib/app-url";`. Above `sendMessage`, add:

```ts
// LEGAL-4: marketing email carries a one-click unsubscribe (RFC 8058 header, handled by
// POST /api/public/unsubscribe/<outboxId>, which already accepts the form body mail providers
// send) and a visible footer link to the unsubscribe page. Transactional mail (report schedules,
// case replies, one-off sends) is left alone. The unsubscribe endpoint needs a record to opt
// out, so a message with no linked record (manual campaign recipients) gets neither.
const UNSUBSCRIBE_SOURCE_TYPES = new Set(["MARKETING_CAMPAIGN", "AUTOMATION"]);

export function marketingUnsubscribe(message: { id: string; channel: string; sourceType?: string | null; entityType?: string | null; entityId?: string | null }) {
  if (message.channel !== "EMAIL") return null;
  if (!UNSUBSCRIBE_SOURCE_TYPES.has(String(message.sourceType ?? "").toUpperCase())) return null;
  const entityType = String(message.entityType ?? "").toUpperCase();
  if (!message.entityId || (entityType !== "LEAD" && entityType !== "OPPORTUNITY")) return null;
  const base = appBaseUrlString();
  const id = encodeURIComponent(String(message.id));
  const pageUrl = `${base}/unsubscribe/${id}`;
  return {
    pageUrl,
    headers: {
      "List-Unsubscribe": `<${base}/api/public/unsubscribe/${id}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    footer: `\n\n-- \nDon't want these emails? Unsubscribe: ${pageUrl}`,
  };
}
```

Replace `sendMessage` (the A4-3 version) with:

```ts
async function sendMessage(message: any) {
  const provider = await getProviderForMessage(message);
  if (!provider) throw new Error("COMMUNICATION_PROVIDER_NOT_CONFIGURED");
  if (provider.channel !== message.channel) throw new Error("COMMUNICATION_PROVIDER_CHANNEL_MISMATCH");
  const sender = await getSenderForMessage(message);
  // Added at send time, not stored in the outbox body, so the record's message history shows
  // what the person wrote.
  const unsubscribe = marketingUnsubscribe(message);
  const outgoing = unsubscribe
    ? { ...message, body: `${message.body}${unsubscribe.footer}`, unsubscribeUrl: unsubscribe.pageUrl }
    : message;

  if (provider.providerType === "SMTP") {
    if (message.channel !== "EMAIL") throw new PermanentSendError("SMTP_ONLY_SUPPORTS_EMAIL");
    const sent = await sendSmtpEmail(provider, sender, {
      id: outgoing.id,
      recipient: outgoing.recipient,
      subject: outgoing.subject,
      body: outgoing.body,
      headers: unsubscribe?.headers,
    });
    return { providerMessageId: sent.messageId };
  }

  const result = await sendGenericHttp(provider, sender, outgoing);
  return { providerMessageId: result.providerMessageId ?? null, providerPayload: result };
}
```

In `replacePayloadTokens`, add `unsubscribeUrl: message.unsubscribeUrl ?? "",` to the token map, next to `outboxId`.

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/communications-unsubscribe.test.ts tests/unsubscribe-one-click.test.ts tests/communications.test.ts tests/communications-outbox-lease.test.ts`
  Expected: all pass.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors.
  - Manual (local): queue a campaign email to a lead, let the outbox send it to a test inbox. In Gmail, "Show original" shows `List-Unsubscribe: <https://…/api/public/unsubscribe/<id>>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, and the body ends with the unsubscribe line. Running `curl -X POST -d 'List-Unsubscribe=One-Click' https://<APP_URL>/api/public/unsubscribe/<id>` returns `{"success":true,"scope":"CHANNEL"}`.
  - Production prerequisite: `APP_URL` must be the public **https** address. Gmail ignores a non-https `List-Unsubscribe` URL.
  - What workspaces notice: campaign and automation/journey emails get a one-line unsubscribe footer. Gmail and Yahoo show an "Unsubscribe" button next to the sender.

---

### Task A4-5: Migration 0158 + per-connector webhook token; events resolved from the outbox row  (fixes: SEC-7 — the server side)

**Why:** Today one global secret, also accepted in the URL, lets its holder write delivery, reply or click events into **any** workspace, for any record id they choose, and fire that workspace's automations. Each connector gets its own random token, checked in constant time. The workspace comes from the connector, and the record from the provider's message id → our outbox row. Nothing is taken from the request body or the query string.

**Files:**
- Create: `migrations/0158_messaging_webhook_tokens.sql`
- Modify: `src/lib/server/communications.ts` — `redactProvider` (`:136-139`), `listCommunicationProvidersForTenant` (`:155-165`), `upsertCommunicationProviderForTenant` (`:167-205`), the SENT write-back in `processCommunicationOutbox` (A4-1 version), `sendMessage` (provider message id from the HTTP response), and new exports at the end of the file
- Test (create): `tests/communications-provider-webhook.test.ts`
- Test (modify): `tests/communications-outbox-lease.test.ts` (one added test)

**Interfaces:**
- DB: `CommunicationProviderConfig."webhookToken" text not null` (64 hex characters, random default), `CommunicationOutbox."providerMessageId" text`, and two partial indexes.
- Produces (in `@/lib/server/communications`):
  ```ts
  export function normalizeWebhookEventType(value: unknown): string; // "delivered" → "DELIVERED"; junk → "PROVIDER_EVENT"
  export type ProviderWebhookResult =
    | { ok: true; eventId: string | null; duplicate: boolean }
    | { ok: false; reason: "NOT_FOUND" | "INVALID_TOKEN" | "INACTIVE" };
  export async function recordProviderWebhookForConfig(input: { providerConfigId: string; token: string; payload: Record<string, unknown> }): Promise<ProviderWebhookResult>;
  export async function rotateCommunicationProviderWebhookTokenForTenant(user: TenantUser, providerId: string): Promise<any>; // admin-shaped provider incl. webhookUrl
  ```
  `listCommunicationProvidersForTenant` and `upsertCommunicationProviderForTenant` now return `webhookUrl: string` per provider and never `webhookToken`.
- Consumes: `runWithTenantContext` from `@/lib/db/tenant-context`, `timingSafeEqual` from `crypto`, `appBaseUrlString` (imported in A4-4).

- [ ] **Step 1: migration.** Create `migrations/0158_messaging_webhook_tokens.sql`:

```sql
-- SEC-7 (2026-12): provider delivery webhooks are authenticated per connector, not with one
-- server-wide secret. Each CommunicationProviderConfig gets its own random token (64 hex chars,
-- from two gen_random_uuid() values -- built in since Postgres 13, no extension needed); the
-- webhook URL is /api/communications/webhooks/provider/<configId>/<token>. Existing connectors get
-- a token now; their admins copy the new URL from Settings > Integrations.
alter table "CommunicationProviderConfig" add column if not exists "webhookToken" text;
update "CommunicationProviderConfig"
   set "webhookToken" = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
 where "webhookToken" is null;
alter table "CommunicationProviderConfig"
  alter column "webhookToken" set default (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''));
alter table "CommunicationProviderConfig" alter column "webhookToken" set not null;

-- The provider's own id for a sent message, so a delivery/reply event is matched to OUR outbox
-- row (and through it to the record) instead of trusting a record id in the webhook body.
alter table "CommunicationOutbox" add column if not exists "providerMessageId" text;
create index if not exists "CommunicationOutbox_tenant_providerMessageId_idx"
  on "CommunicationOutbox" ("tenantId", "providerMessageId") where "providerMessageId" is not null;
-- Duplicate-delivery check for provider retries.
create index if not exists "CommunicationDeliveryEvent_tenant_providerMessage_event_idx"
  on "CommunicationDeliveryEvent" ("tenantId", "providerMessageId", "eventType") where "providerMessageId" is not null;
```
Run `npm run db:migrate:local`. Expected: `0158_messaging_webhook_tokens.sql` is applied. Then
`psql "$DATABASE_URL" -c 'select count(*) filter (where "webhookToken" is null) as missing, min(length("webhookToken")) from "CommunicationProviderConfig"'`
should print `missing = 0` and `min = 64` (or a null min if there are no connectors).

- [ ] **Step 2: failing tests.** Create `tests/communications-provider-webhook.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  config: null as any,
  outbox: null as any,
  seen: null as any,
  inserts: [] as any[][],
  providerRows: [] as any[],
}));
const queryOneImpl = async (sql: string, params: any[] = []) => {
  if (sql.includes('from "CommunicationProviderConfig" where id = $1')) return db.config && db.config.id === params[0] ? db.config : null;
  if (sql.includes('from "CommunicationOutbox"') && sql.includes('"providerMessageId" = $2')) return db.outbox;
  if (sql.includes('from "CommunicationDeliveryEvent"') && sql.includes('"eventType" = $3')) return db.seen;
  if (sql.includes('insert into "CommunicationDeliveryEvent"')) {
    db.inserts.push(params);
    return { id: "event-1", tenantId: params[1], outboxId: params[2], channel: params[3], eventType: params[4], providerMessageId: params[5], entityType: params[7], entityId: params[8] };
  }
  return null;
};
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string) => (sql.includes('from "CommunicationProviderConfig"') ? db.providerRows : [])),
  queryOne: vi.fn(queryOneImpl),
  queryOneAsSystem: vi.fn(queryOneImpl),
  queryAsSystem: vi.fn(async () => []),
  execute: vi.fn(async () => 1),
  executeAsSystem: vi.fn(async () => 1),
  jsonbParam: (v: unknown) => JSON.stringify(v),
}));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
const runAutomationsForEvent = vi.fn(async () => []);
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ updateMessageActivityForEvent: vi.fn(async () => undefined), createMessageActivity: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  assertSafeSmtpDestination: vi.fn(),
  UnsafeDestinationError: class extends Error {},
}));

const TOKEN = "a".repeat(64);
beforeEach(() => {
  db.config = { id: "provider-1", tenantId: "tenant-1", channel: "WHATSAPP", isActive: true, webhookToken: TOKEN };
  db.outbox = { id: "outbox-1", entityType: "LEAD", entityId: "lead-1" };
  db.seen = null;
  db.inserts = [];
  db.providerRows = [];
  runAutomationsForEvent.mockClear();
  process.env.APP_URL = "https://crm.example.com";
});

describe("provider webhook per connector (SEC-7)", () => {
  it("refuses a wrong token and writes nothing", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: "b".repeat(64), payload: { status: "delivered" } }))
      .resolves.toEqual({ ok: false, reason: "INVALID_TOKEN" });
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: "short", payload: {} }))
      .resolves.toEqual({ ok: false, reason: "INVALID_TOKEN" });
    expect(db.inserts).toHaveLength(0);
  });

  it("refuses an unknown connector and a turned-off one", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await expect(recordProviderWebhookForConfig({ providerConfigId: "nope", token: TOKEN, payload: {} })).resolves.toEqual({ ok: false, reason: "NOT_FOUND" });
    db.config.isActive = false;
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: {} })).resolves.toEqual({ ok: false, reason: "INACTIVE" });
  });

  it("takes the workspace from the connector and the record from the outbox row, never from the body", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    const result = await recordProviderWebhookForConfig({
      providerConfigId: "provider-1",
      token: TOKEN,
      payload: { providerMessageId: "wamid.1", status: "delivered", tenantId: "tenant-2", entityType: "OPPORTUNITY", entityId: "victim" },
    });
    expect(result).toEqual({ ok: true, eventId: "event-1", duplicate: false });
    const [, tenantId, outboxId, channel, eventType, providerMessageId, , entityType, entityId] = db.inserts[0];
    expect({ tenantId, outboxId, channel, eventType, providerMessageId, entityType, entityId }).toEqual({
      tenantId: "tenant-1", outboxId: "outbox-1", channel: "WHATSAPP", eventType: "DELIVERED", providerMessageId: "wamid.1", entityType: "LEAD", entityId: "lead-1",
    });
    expect(runAutomationsForEvent).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), "COMMUNICATION_DELIVERED", "LEAD", "lead-1", expect.anything());
  });

  it("records an event for an unknown message id without a record (no automations fire)", async () => {
    db.outbox = null;
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: { messageId: "unknown", status: "read", entityType: "LEAD", entityId: "victim" } });
    expect(db.inserts[0][2]).toBeNull();
    expect(db.inserts[0][7]).toBeNull();
    expect(runAutomationsForEvent).not.toHaveBeenCalled();
  });

  it("ignores a provider's repeat of an event it already sent", async () => {
    db.seen = { id: "event-0" };
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: { providerMessageId: "wamid.1", status: "delivered" } }))
      .resolves.toEqual({ ok: true, eventId: "event-0", duplicate: true });
    expect(db.inserts).toHaveLength(0);
  });

  it("reads Twilio-style form fields (MessageSid / MessageStatus)", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: { MessageSid: "SM123", MessageStatus: "undelivered" } });
    expect(db.inserts[0][4]).toBe("UNDELIVERED");
    expect(db.inserts[0][5]).toBe("SM123");
  });

  it("normalizeWebhookEventType keeps a short UPPER_SNAKE name and replaces anything else", async () => {
    const { normalizeWebhookEventType } = await import("@/lib/server/communications");
    expect(normalizeWebhookEventType("delivered")).toBe("DELIVERED");
    expect(normalizeWebhookEventType("link clicked")).toBe("LINK_CLICKED");
    expect(normalizeWebhookEventType("x'); drop table")).toBe("PROVIDER_EVENT");
    expect(normalizeWebhookEventType("A".repeat(80))).toBe("PROVIDER_EVENT");
    expect(normalizeWebhookEventType(undefined)).toBe("PROVIDER_EVENT");
  });

  it("lists each connector's webhook URL to admins and never the raw token field", async () => {
    db.providerRows = [{ id: "provider-1", tenantId: "tenant-1", channel: "WHATSAPP", providerType: "GENERIC_HTTP", name: "BSP", config: {}, secretConfig: { headers: { a: 1 } }, isActive: true, webhookToken: TOKEN }];
    const { listCommunicationProvidersForTenant } = await import("@/lib/server/communications");
    const [row] = await listCommunicationProvidersForTenant({ id: "admin-1", tenantId: "tenant-1" });
    expect(row.webhookUrl).toBe(`https://crm.example.com/api/communications/webhooks/provider/provider-1/${TOKEN}`);
    expect(row).not.toHaveProperty("webhookToken");
    expect(row.secretConfig).toEqual({ headers: "********" });
  });
});
```

Add to `tests/communications-outbox-lease.test.ts`:

```ts
  it("stores the provider's message id on the outbox row when it is SENT", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ messageId: "wamid.HBg" }), { status: 200 }));
    primeHappyPath({ id: "outbox-1" });
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());
    const [writeSql, writeParams] = queryOneMock.mock.calls[3];
    expect(String(writeSql)).toContain('"providerMessageId" = $4');
    expect(writeParams[3]).toBe("wamid.HBg");
  });
```

- [ ] **Step 3: run and see the failures.**
  `npx vitest run tests/communications-provider-webhook.test.ts tests/communications-outbox-lease.test.ts`
  Expected: the webhook tests fail with `recordProviderWebhookForConfig is not a function` / `normalizeWebhookEventType is not a function`. The list test fails because there is no `webhookUrl`. The new outbox test fails because the SQL has no `"providerMessageId"`.

- [ ] **Step 4: implementation** in `src/lib/server/communications.ts`.

(a) Imports: change `import { randomUUID } from "crypto";` to `import { randomUUID, timingSafeEqual } from "crypto";`. Add `import { runWithTenantContext } from "@/lib/db/tenant-context";`.

(b) Replace `redactProvider` and add the admin shape:

```ts
function redactProvider(row: any) {
  const { webhookToken: _webhookToken, ...rest } = row;
  const secretKeys = Object.keys(rest.secretConfig ?? {});
  return { ...rest, secretConfig: secretKeys.length ? Object.fromEntries(secretKeys.map((key) => [key, "********"])) : {} };
}

// SEC-7: the connector's own delivery-webhook address (admins paste it into the provider). Only
// returned by the admin-only provider endpoints; never written to the audit log.
function providerWebhookUrl(row: { id: string; webhookToken?: string | null }) {
  if (!row.webhookToken) return null;
  return `${appBaseUrlString()}/api/communications/webhooks/provider/${encodeURIComponent(row.id)}/${row.webhookToken}`;
}

function toAdminProvider(row: any) {
  return { ...redactProvider(row), webhookUrl: providerWebhookUrl(row) };
}
```

(c) In `listCommunicationProvidersForTenant`, add `"webhookToken"` to the select list and change `return rows.map(redactProvider);` to `return rows.map(toAdminProvider);`. In `upsertCommunicationProviderForTenant`, add `"webhookToken"` to the `returning` list and change the final `return redactProvider(row);` to `return toAdminProvider(row);`. Keep `redactProvider(row)` in its `createAuditLog` call.

(d) SENT write-back in `processCommunicationOutbox` (A4-1 version): change the SQL and params to

```ts
      const written = await queryOne<{ id: string }>(
        `update "CommunicationOutbox"
         set status = 'SENT', "sentAt" = $1, "updatedAt" = $1, "leaseExpiresAt" = null, error = null, "providerMessageId" = $4
         where id = $2 and status = 'SENDING' and "leaseExpiresAt" = $3::timestamptz
         returning id`,
        [sentAt, message.id, leaseExpiresAt, result.providerMessageId ? String(result.providerMessageId).slice(0, 200) : null],
      );
```

(e) In `sendMessage`, change the generic-HTTP return line to read the message id that providers commonly return:

```ts
  const result = await sendGenericHttp(provider, sender, outgoing);
  const providerMessageId = result.providerMessageId ?? result.messageId ?? result.message_id ?? result.sid ?? result.messages?.[0]?.id ?? null;
  return { providerMessageId: providerMessageId == null ? null : String(providerMessageId), providerPayload: result };
```
(`messages[0].id` is the WhatsApp Cloud API shape, `sid` is Twilio.)

(f) Append the new exports at the end of the file:

```ts
// ------------------------------------------------------------------------------------------
// Provider delivery webhooks (SEC-7). One random token per connector, in the URL path (most SMS /
// WhatsApp providers can't set custom headers), compared in constant time. The workspace is the
// connector's; the record is found from the provider's message id via our own outbox row --
// tenantId/entityType/entityId in the request are ignored, so a webhook can't target another
// workspace or pick which record's automations run.
// ------------------------------------------------------------------------------------------

const WEBHOOK_EVENT_TYPE = /^[A-Z][A-Z0-9_]{0,39}$/;

export function normalizeWebhookEventType(value: unknown): string {
  const text = String(value ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  return WEBHOOK_EVENT_TYPE.test(text) ? text : "PROVIDER_EVENT";
}

function tokensMatch(expected: string, supplied: string) {
  const a = Buffer.from(String(expected), "utf8");
  const b = Buffer.from(String(supplied), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type ProviderWebhookResult =
  | { ok: true; eventId: string | null; duplicate: boolean }
  | { ok: false; reason: "NOT_FOUND" | "INVALID_TOKEN" | "INACTIVE" };

export async function recordProviderWebhookForConfig(input: { providerConfigId: string; token: string; payload: Record<string, unknown> }): Promise<ProviderWebhookResult> {
  // Pre-tenant lookup: the connector id is what tells us the workspace.
  const config = await queryOneAsSystem<{ id: string; tenantId: string; channel: Channel; isActive: boolean; webhookToken: string | null }>(
    `select id, "tenantId", channel, "isActive", "webhookToken" from "CommunicationProviderConfig" where id = $1 limit 1`,
    [String(input.providerConfigId ?? "")],
  );
  if (!config) return { ok: false, reason: "NOT_FOUND" };
  if (!config.webhookToken || !tokensMatch(config.webhookToken, String(input.token ?? ""))) return { ok: false, reason: "INVALID_TOKEN" };
  if (!config.isActive) return { ok: false, reason: "INACTIVE" };

  const body = input.payload ?? {};
  const rawMessageId = body.providerMessageId ?? body.messageId ?? body.message_id ?? body.MessageSid ?? null;
  const providerMessageId = rawMessageId == null || rawMessageId === "" ? null : String(rawMessageId).slice(0, 200);
  const eventType = normalizeWebhookEventType(body.eventType ?? body.status ?? body.event ?? body.MessageStatus);

  return runWithTenantContext({ tenantId: config.tenantId, userId: null, roleId: null }, async () => {
    if (providerMessageId) {
      const seen = await queryOneAsSystem<{ id: string }>(
        `select id from "CommunicationDeliveryEvent" where "tenantId" = $1 and "providerMessageId" = $2 and "eventType" = $3 limit 1`,
        [config.tenantId, providerMessageId, eventType],
      );
      if (seen) return { ok: true as const, eventId: seen.id, duplicate: true };
    }
    const outbox = providerMessageId
      ? await queryOneAsSystem<{ id: string; entityType: string | null; entityId: string | null }>(
          `select id, "entityType", "entityId" from "CommunicationOutbox" where "tenantId" = $1 and "providerMessageId" = $2 limit 1`,
          [config.tenantId, providerMessageId],
        )
      : null;
    const event = await recordDeliveryEvent(
      config.tenantId,
      outbox?.id ?? null,
      config.channel,
      eventType,
      { ...body, providerMessageId },
      outbox?.entityType ?? null,
      outbox?.entityId ?? null,
    );
    return { ok: true as const, eventId: event?.id ?? null, duplicate: false };
  });
}

export async function rotateCommunicationProviderWebhookTokenForTenant(user: TenantUser, providerId: string) {
  const tenantId = requireTenantId(user);
  const row = await queryOne<any>(
    `update "CommunicationProviderConfig"
     set "webhookToken" = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
         "updatedBy" = $3, "updatedAt" = now()
     where "tenantId" = $1 and id = $2
     returning id, "tenantId", channel, "providerType", name, config, "secretConfig", "isActive", "webhookToken", "createdAt", "updatedAt"`,
    [tenantId, providerId, user.id],
  );
  if (!row) throw new Error("COMMUNICATION_PROVIDER_NOT_FOUND");
  await createAuditLog(user as any, "UPDATE", "COMMUNICATION_PROVIDER", row.id, null, null, { webhookTokenRotated: true }).catch(() => undefined);
  return toAdminProvider(row);
}
```
Check the `TenantContext` type in `src/lib/db/tenant-context.ts`. If its fields differ from `{ tenantId, userId, roleId }`, pass exactly what `api-keys-postgres.ts:319` passes to `enterTenantContext`.

Leave the old `recordProviderWebhookEvent` export alone in this task. A4-6 deletes it together with the old route.

- [ ] **Step 5: run and see them pass, then Verify.**
  - `npx vitest run tests/communications-provider-webhook.test.ts tests/communications-outbox-lease.test.ts tests/communications.test.ts` → all pass.
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors.
  - `psql "$DATABASE_URL" -c '\d "CommunicationOutbox"' | /usr/bin/grep providerMessageId` → one line (`providerMessageId | text`).
  - What workspaces notice: nothing yet. The settings API now also returns `webhookUrl`, which A4-6 displays.

---

### Task A4-6: New provider webhook route, retire the global secret, show the URL in settings  (fixes: SEC-7 — the HTTP and UI side)

**Why:** This wires A4-5 to a public URL, makes the old global-secret URL refuse everything, and lets admins copy (and replace) each connector's own webhook URL.

**Files:**
- Create: `src/app/api/communications/webhooks/provider/[configId]/[token]/route.ts` (covered by the existing CSRF exemption `"/api/communications/webhooks"` in `src/proxy.ts:21`, no change needed there)
- Create: `src/app/api/communications/providers/[id]/webhook-token/route.ts`
- Modify: `src/app/api/communications/webhooks/[channel]/route.ts` (read `:1-29`): it now answers 410
- Modify: `src/lib/server/communications.ts` — delete `recordProviderWebhookEvent` (`:1469-1483`)
- Modify: `src/app/dashboard/settings/integrations/integrations-shared.tsx` (`:149-160`, add `webhookUrl?: string | null`)
- Modify: `src/app/dashboard/settings/integrations/section-messaging.tsx` (`:134-162`, provider list)
- Modify: `scripts/api-regression-smoke.js` (`:248-251` and `:298-307`)
- Modify: `deploy/vps/.env.example` (`:94`), `docs/VPS_DEPLOYMENT.md` (`:356`)
- Test (create): `tests/communications-provider-webhook-route.test.ts`

**Interfaces:**
- `POST /api/communications/webhooks/provider/<configId>/<token>` takes a JSON or `application/x-www-form-urlencoded` body (max 64 KB). Responses: 200 `{ ok: true, duplicate }`, 404 `{ message: "Not found" }` for any refusal (unknown, wrong token or turned off: the response doesn't say which), 413 if the body is too large, 400 for a bad JSON body.
- `POST /api/communications/webhooks/<channel>` (old) → 410 `{ message }`.
- `POST /api/communications/providers/<id>/webhook-token` (tenant admin) → 200 with the provider (with its new `webhookUrl`), 404 for an unknown id.
- Consumes: `recordProviderWebhookForConfig` and `rotateCommunicationProviderWebhookTokenForTenant` (A4-5).

- [ ] **Step 1: failing test.** Create `tests/communications-provider-webhook-route.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const recordProviderWebhookForConfig = vi.fn();
vi.mock("@/lib/server/communications", () => ({ recordProviderWebhookForConfig }));

const params = (configId = "provider-1", token = "t".repeat(64)) => ({ params: Promise.resolve({ configId, token }) });

describe("POST /api/communications/webhooks/provider/[configId]/[token]", () => {
  beforeEach(() => recordProviderWebhookForConfig.mockReset().mockResolvedValue({ ok: true, eventId: "event-1", duplicate: false }));

  it("passes the JSON body, connector id and token through and answers 200 without echoing the event", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    const response = await POST(new Request("https://crm.example.com/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "delivered", messageId: "m1" }) }), params());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, duplicate: false });
    expect(recordProviderWebhookForConfig).toHaveBeenCalledWith({ providerConfigId: "provider-1", token: "t".repeat(64), payload: { status: "delivered", messageId: "m1" } });
  });

  it("accepts form-encoded callbacks (Twilio-style)", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    await POST(new Request("https://crm.example.com/x", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "MessageSid=SM1&MessageStatus=delivered" }), params());
    expect(recordProviderWebhookForConfig.mock.calls[0][0].payload).toEqual({ MessageSid: "SM1", MessageStatus: "delivered" });
  });

  it.each(["NOT_FOUND", "INVALID_TOKEN", "INACTIVE"])("answers a plain 404 for %s", async (reason) => {
    recordProviderWebhookForConfig.mockResolvedValueOnce({ ok: false, reason });
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    const response = await POST(new Request("https://crm.example.com/x", { method: "POST", body: "{}" }), params());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "Not found" });
  });

  it("refuses a body over 64 KB and bad JSON before touching the database", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/provider/[configId]/[token]/route");
    expect((await POST(new Request("https://crm.example.com/x", { method: "POST", body: "x".repeat(70_000) }), params())).status).toBe(413);
    expect((await POST(new Request("https://crm.example.com/x", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" }), params())).status).toBe(400);
    expect(recordProviderWebhookForConfig).not.toHaveBeenCalled();
  });
});

describe("the retired global-secret webhook", () => {
  it("answers 410 Gone whatever secret is sent", async () => {
    const { POST } = await import("@/app/api/communications/webhooks/[channel]/route");
    const response = await POST(
      new Request("https://crm.example.com/api/communications/webhooks/email?tenantId=t1&secret=s", { method: "POST", body: "{}" }),
      { params: Promise.resolve({ channel: "email" }) },
    );
    expect(response.status).toBe(410);
  });
});
```

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/communications-provider-webhook-route.test.ts`
  Expected: the new-route tests fail (module not found). The 410 test fails: with the mocked module the old route calls `recordProviderWebhookEvent` (undefined) and answers 403 or 500.

- [ ] **Step 3: implementation.**

(a) Create `src/app/api/communications/webhooks/provider/[configId]/[token]/route.ts`:

```ts
import { NextResponse } from "next/server";
import { recordProviderWebhookForConfig } from "@/lib/server/communications";
import { badRequest, serverError } from "@/lib/server/http";

// SEC-7: a provider's delivery/reply callbacks for ONE connector. The token in the path is that
// connector's own secret (most SMS/WhatsApp providers can't add headers); the workspace and the
// record are worked out from the connector and our outbox row, never from the request. Every
// refusal is the same 404, so the endpoint doesn't confirm which connector ids exist.
const MAX_BODY_BYTES = 64 * 1024;

function parseBody(raw: string, contentType: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  if (contentType.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(raw));
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ configId: string; token: string }> }) {
  try {
    const { configId, token } = await params;
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return NextResponse.json({ message: "Payload too large" }, { status: 413 });
    const payload = parseBody(raw, request.headers.get("content-type") ?? "");
    if (!payload) return badRequest("Body must be a JSON object or a form");
    const result = await recordProviderWebhookForConfig({ providerConfigId: configId, token, payload });
    if (!result.ok) return NextResponse.json({ message: "Not found" }, { status: 404 });
    return NextResponse.json({ ok: true, duplicate: result.duplicate });
  } catch (error) {
    return serverError("Failed to record communication webhook", error);
  }
}
```

(b) Replace the body of `src/app/api/communications/webhooks/[channel]/route.ts` with:

```ts
import { NextResponse } from "next/server";

// SEC-7: this address used one server-wide secret (also accepted as ?secret=) and took the
// workspace from ?tenantId=, so anyone holding it could write events into any workspace. Each
// connector now has its own webhook URL (Settings > Integrations > Email, SMS & WhatsApp).
export async function POST() {
  return NextResponse.json(
    { message: "This webhook address is no longer used. Copy the connector's delivery webhook URL from Settings > Integrations > Email, SMS & WhatsApp." },
    { status: 410 },
  );
}
```
Delete `recordProviderWebhookEvent` from `src/lib/server/communications.ts`. Run `/usr/bin/grep -rn "recordProviderWebhookEvent" src tests scripts` and expect no output.

(c) Create `src/app/api/communications/providers/[id]/webhook-token/route.ts`:

```ts
import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { rotateCommunicationProviderWebhookTokenForTenant } from "@/lib/server/communications";
import { forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

// A new webhook URL for one connector (the old one stops working at once), e.g. after it leaked.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return NextResponse.json(await rotateCommunicationProviderWebhookTokenForTenant(user, id));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_NOT_FOUND") return notFound("Connector not found");
    return serverError("Failed to replace the webhook URL", error);
  }
}
```
Check that `notFound` is exported from `src/lib/server/http.ts` (`/usr/bin/grep -n "export function notFound" src/lib/server/http.ts`). If it isn't, return `NextResponse.json({ message: "Connector not found" }, { status: 404 })` instead.

(d) UI. In `integrations-shared.tsx`, add `webhookUrl?: string | null;` to `CommunicationProvider`. In `section-messaging.tsx`, add `setCommunicationProviders` to the destructured `s`, add `import { apiFetch } from "@/lib/api";`, and replace the provider `map` callback's returned `<button …>…</button>` with this wrapper. The button itself stays unchanged inside it.

```tsx
<div key={provider.id ?? `${provider.channel}-${provider.name}`} className="min-w-0 rounded-md border">
    {/* the existing <button> element, unchanged except: remove its `key` and change its
        className from "… rounded-md border p-3 …" to "… rounded-t-md p-3 …" */}
    {provider.webhookUrl && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
            <span className="shrink-0">Delivery webhook</span>
            <code className="min-w-0 flex-1 truncate" title={provider.webhookUrl}>{provider.webhookUrl}</code>
            <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => navigator.clipboard.writeText(provider.webhookUrl ?? "").then(() => toast.success("Webhook URL copied"), () => toast.error("Couldn't copy"))}
            >
                Copy
            </Button>
            <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={async () => {
                    if (!window.confirm("Make a new webhook URL? The current one stops working, so update it in your provider's dashboard.")) return;
                    try {
                        const updated = await apiFetch<any>(`/communications/providers/${provider.id}/webhook-token`, { method: "POST" });
                        setCommunicationProviders((current) => current.map((item) => (item.id === updated.id ? { ...item, webhookUrl: updated.webhookUrl } : item)));
                        toast.success("New webhook URL ready. Paste it into your provider.");
                    } catch {
                        toast.error("Couldn't make a new webhook URL");
                    }
                }}
            >
                New URL
            </Button>
        </div>
    )}
</div>
```
Under the card's `CardDescription` ("Active connectors are used by …"), add one sentence: `Paste a connector's delivery webhook into your provider so delivery, read and reply updates reach the right messages.` If the project uses a shared confirm dialog component instead of `window.confirm`, check with `/usr/bin/grep -rn "ConfirmDialog\|useConfirm" src/components | head`, and use it if it exists.

(e) `scripts/api-regression-smoke.js`: replace the bad-secret check at `:248-251` with

```js
  await publicApi("POST", `/api/communications/webhooks/email?tenantId=${user.tenantId}`, {
    eventType: "DELIVERED",
    providerMessageId: `${runId}-invalid-message`,
  }, { "x-communications-webhook-secret": "wrong-secret" }, [410], "the retired global-secret communications webhook is gone");
  await publicApi("POST", `/api/communications/webhooks/provider/not-a-connector/${"0".repeat(64)}`, {
    eventType: "DELIVERED",
  }, {}, [404], "a provider webhook with an unknown connector/token is refused");
```
and delete the `if (process.env.COMMUNICATIONS_WEBHOOK_SECRET) { … } else { … }` block at `:298-307`.

(f) `deploy/vps/.env.example:94`: delete the `COMMUNICATIONS_WEBHOOK_SECRET=…` line. `docs/VPS_DEPLOYMENT.md:356`: remove `COMMUNICATIONS_WEBHOOK_SECRET` from the list and add one sentence there: "Provider delivery webhooks use a per-connector URL shown in Settings › Integrations; there is no shared webhook secret."

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/communications-provider-webhook-route.test.ts tests/communications-provider-webhook.test.ts`
  Expected: all pass.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors. `npm run test` → all pass.
  - Local end-to-end (dev server running, after `npm run db:migrate:local`): in Settings › Integrations, a connector row shows "Delivery webhook https://…/api/communications/webhooks/provider/<id>/<64 hex>". Then:
    `curl -s -X POST -H 'content-type: application/json' -d '{"status":"delivered","messageId":"none"}' <copied URL>` → `{"ok":true,"duplicate":false}`. Repeat it → `{"ok":true,"duplicate":true}`.
    The same URL with the last character changed → `404 {"message":"Not found"}`.
    "New URL" → the old URL now answers 404.
  - `curl -s -o /dev/null -w '%{http_code}' -X POST 'http://localhost:3000/api/communications/webhooks/email?tenantId=x&secret=y'` → `410`.
  - **Tell the owner:** any workspace that already put `/api/communications/webhooks/<channel>?tenantId=…&secret=…` into a provider dashboard must replace it with the connector's new URL. Until then, delivery/read/reply updates from that provider are not recorded (sending is unaffected). On the VPS, `COMMUNICATIONS_WEBHOOK_SECRET` can be removed from `.env` after deploy.

---

### Task A4-7: Migration 0159 + one transaction per campaign recipient  (fixes: BE-10)

**Why:** Each recipient and step currently takes three separate commits: outbox insert (due now), delay update, recipient insert. A restart between them queues the person again (they get the campaign twice), and drip steps 2/3 can go out immediately before the delay update lands. Recipient rows then go in one transaction with the final send time, and a unique key on (campaign, record, step) makes a second insert impossible.

**Files:**
- Create: `migrations/0159_campaign_recipient_unique_step.sql`
- Modify: `src/lib/server/marketing-communications.ts` — the imports (`:1-10`), the inner loop of `continueCampaignLaunch` (read `:470-570`; replace `:494-540`)
- Test (create): `scripts/campaign-launch-atomic-smoke.ts` (real DB; the launch path is DB-heavy and is already tested this way in `scripts/audience-batches-smoke.ts`)

**Interfaces:**
- DB: `MarketingCampaignRecipient."stepOrder" integer not null default 1` and the unique index `MarketingCampaignRecipient_campaign_entity_step_key` on `("campaignId", "entityType", "entityId", "stepOrder")`.
- Consumes: `withTransaction(userContext, fn)` (`@/lib/db/transaction`), `queueCommunicationForTenant(user, input, client)` (already transaction-aware; `scheduledAt` sets `nextAttemptAt`).
- Produces: no new exports. `launchMarketingCampaignForTenant` and `processDueCampaignLaunches` keep their signatures and return shapes.

- [ ] **Step 1: check the live data first (run on the VPS before deploying, read-only):**
  ```sql
  select count(*) as duplicate_rows
  from (
    select row_number() over (partition by "campaignId", "entityType", "entityId",
             case when metadata->>'stepOrder' ~ '^[0-9]+$' then (metadata->>'stepOrder')::int else 1 end
             order by "createdAt", id) as rn
    from "MarketingCampaignRecipient"
  ) ranked where rn > 1;
  ```
  Write the number down. The migration removes these rows and stops any of their messages that haven't been sent yet. If the number is not 0, tell the owner how many people were queued twice.

- [ ] **Step 2: migration.** Create `migrations/0159_campaign_recipient_unique_step.sql`:

```sql
-- BE-10 (2026-12): a campaign recipient row per (campaign, record, step), enforced, so a launch
-- that is retried or continued after a restart can never queue the same person/step twice. The
-- step used to live only in metadata.stepOrder.
alter table "MarketingCampaignRecipient" add column if not exists "stepOrder" integer;
update "MarketingCampaignRecipient"
   set "stepOrder" = case when metadata->>'stepOrder' ~ '^[0-9]+$' then (metadata->>'stepOrder')::int else 1 end
 where "stepOrder" is null;
alter table "MarketingCampaignRecipient" alter column "stepOrder" set default 1;
alter table "MarketingCampaignRecipient" alter column "stepOrder" set not null;

-- Duplicates left by interrupted launches: keep the earliest row for each (campaign, record,
-- step). A duplicate's message that is still waiting to go out is stopped (SUPPRESSED with a
-- reason) so the person doesn't get it twice; messages already sent stay in the history.
with ranked as (
  select id, "outboxId",
         row_number() over (partition by "campaignId", "entityType", "entityId", "stepOrder" order by "createdAt" asc, id asc) as rn
  from "MarketingCampaignRecipient"
), dupes as (
  select id, "outboxId" from ranked where rn > 1
), stopped as (
  update "CommunicationOutbox" o
     set status = 'SUPPRESSED', error = 'DUPLICATE_CAMPAIGN_RECIPIENT', "updatedAt" = now()
    from dupes d
   where o.id = d."outboxId" and o.status = 'QUEUED'
  returning o.id
)
delete from "MarketingCampaignRecipient" r using dupes d where r.id = d.id;

create unique index if not exists "MarketingCampaignRecipient_campaign_entity_step_key"
  on "MarketingCampaignRecipient" ("campaignId", "entityType", "entityId", "stepOrder");
```
(Postgres runs a data-modifying CTE such as `stopped` even when nothing references it.)
Run `npm run db:migrate:local`. Expected: applied with no error. `psql "$DATABASE_URL" -c '\d "MarketingCampaignRecipient"'` lists `stepOrder | integer | not null | 1` and the unique index.

- [ ] **Step 3: failing smoke test.** Create `scripts/campaign-launch-atomic-smoke.ts`:

```ts
/**
 * Local-only real-database check for BE-10 (campaign launch can double-send / send drip steps
 * early):
 *   - a 2-step drip launch writes one recipient row per lead per step, and step 2's message is
 *     scheduled for its delay from the start (never due "now");
 *   - a launch run again from the start (as after a restart) queues nobody twice;
 *   - the database itself refuses a second recipient row for the same campaign/lead/step.
 * Temporary tenant, removed afterwards.
 * Run: npx tsx scripts/campaign-launch-atomic-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { launchMarketingCampaignForTenant, processDueCampaignLaunches } from "../src/lib/server/marketing-communications";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Campaign atomic smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', '{"recordAccess":"ALL","modules":{"admin":"full"}}', now())`, [roleId, tenantId]);
    const adminId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Smoke admin', 'x', $4, 'ACTIVE', now())`, [adminId, tenantId, `atomic.${adminId.slice(0, 8)}@smoke.invalid`, roleId]);
    const admin: any = await getCurrentUserById(adminId);
    const objectId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    const leadIds = Array.from({ length: 30 }, () => randomUUID());
    await q(
      `insert into "Lead" (id, "tenantId", "objectId", name, email, source, "ownerId", "createdBy", "updatedAt", tags)
       select id, $2, $3, 'Atomic lead ' || n, 'atomic.' || n || '@smoke.invalid', 'Atomic smoke', $4, $4, now(), '{}'
       from unnest($1::text[]) with ordinality as t(id, n)`,
      [leadIds, tenantId, objectId, adminId],
    );
    const listId = randomUUID();
    await q(`insert into "LeadList" (id, "tenantId", name, type, filters, "isActive", "createdBy", "updatedAt") values ($1, $2, 'Atomic audience', 'SMART', $3, true, $4, now())`, [listId, tenantId, JSON.stringify([{ logic: "AND", conditions: [{ field: "source", operator: "equals", value: "Atomic smoke" }] }]), adminId]);

    const campaignId = randomUUID();
    await q(
      `insert into "MarketingCampaign" (id, "tenantId", name, channel, "campaignType", status, "audienceType", "audienceConfig", body, "createdBy", "approvedBy", "approvedAt")
       values ($1, $2, 'Atomic drip', 'EMAIL', 'DRIP', 'APPROVED', 'LEAD_LIST', $3, 'Hello {{name}}', $4, $4, now())`,
      [campaignId, tenantId, { leadListId: listId }, adminId],
    );
    await q(
      `insert into "MarketingCampaignStep" (id, "tenantId", "campaignId", "stepOrder", "delayMinutes", channel, body)
       values ($1, $3, $4, 1, 0, 'EMAIL', 'Step one {{name}}'), ($2, $3, $4, 2, 60, 'EMAIL', 'Step two {{name}}')`,
      [randomUUID(), randomUUID(), tenantId, campaignId],
    );

    const launchedAt = Date.now();
    await launchMarketingCampaignForTenant(admin, campaignId);
    const counts = async () => (await q(
      `select count(*)::int as rows, count(distinct ("entityId", "stepOrder"))::int as distinct_steps,
              (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2) as messages
       from "MarketingCampaignRecipient" where "campaignId" = $2`, [tenantId, campaignId])).rows[0];
    const first = await counts();
    check(first.rows === 60 && first.distinct_steps === 60 && first.messages === 60, `30 leads x 2 steps = 60 recipient rows and 60 messages: ${JSON.stringify(first)}`);

    const step2 = (await q(
      `select min(o."nextAttemptAt") as earliest from "MarketingCampaignRecipient" r join "CommunicationOutbox" o on o.id = r."outboxId"
       where r."campaignId" = $1 and r."stepOrder" = 2`, [campaignId])).rows[0];
    check(new Date(step2.earliest).getTime() >= launchedAt + 59 * 60_000, `step 2 is scheduled ~60 min out, never due now: ${step2.earliest}`);
    const unlinked = (await q(`select count(*)::int n from "MarketingCampaignRecipient" where "campaignId" = $1 and ("outboxId" is null or status = 'PENDING')`, [campaignId])).rows[0].n;
    check(unlinked === 0, "every recipient row is linked to its message");

    // A restart that re-runs the launch from the beginning (state reset, campaign still running).
    await q(`update "MarketingCampaign" set status = 'RUNNING', "launchState" = $2 where id = $1`, [campaignId, { startedBy: adminId, startedAt: new Date().toISOString(), total: 30, queued: 0, afterId: null, done: false, leaseUntil: null }]);
    await processDueCampaignLaunches(50, 30_000);
    const second = await counts();
    check(second.rows === 60 && second.messages === 60, `re-running the launch queues nobody twice: ${JSON.stringify(second)}`);

    const duplicate = await q(
      `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "stepOrder")
       values ($1, $2, $3, 'LEAD', $4, 'dup@smoke.invalid', 'PENDING', 1)`, [randomUUID(), tenantId, campaignId, leadIds[0]],
    ).then(() => null, (error) => error);
    check(duplicate?.code === "23505", `the database refuses a second row for the same campaign/lead/step (got ${duplicate?.code})`);

    console.log(`campaign-launch-atomic-smoke: ${checks} checks passed`);
  } finally {
    await q(`delete from "MarketingCampaignRecipient" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "CommunicationOutbox" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```
If `MarketingCampaignStep` or `MarketingCampaign` need more not-null columns than the insert gives, copy the column list from `scripts/campaign-drafts-smoke.ts` (`/usr/bin/grep -n "MarketingCampaignStep" scripts/*.ts`).

- [ ] **Step 4: run it and see it fail.** Run it after the migration, before the code change: `npx tsx scripts/campaign-launch-atomic-smoke.ts`.
  Expected: exit 1 with `duplicate key value violates unique constraint "MarketingCampaignRecipient_campaign_entity_step_key"`. The old code doesn't set `"stepOrder"`, so steps 1 and 2 both get the default 1 and the second insert is refused. That refusal is itself the guard working; the code change makes the launch write the right step.

- [ ] **Step 5: implementation** in `src/lib/server/marketing-communications.ts`.

Add `import { withTransaction } from "@/lib/db/transaction";`. In `continueCampaignLaunch`, replace the `for (const item of batch.items) { … }` loop (from `for (const item of batch.items) {` through the closing brace after `queued += 1; } }`) with:

```ts
      for (const item of batch.items) {
        if (already.has(String(item.entityId))) continue;
        const tokens = leadTokens(item.record, campaign.tokens ?? {});
        const steps = campaign.campaignType === "DRIP" && campaign.steps?.length
          ? campaign.steps
          : [{ stepOrder: 1, delayMinutes: 0, channel: campaign.channel, templateId: campaign.templateId, subject: null, body: null }];
        // BE-10: one transaction per recipient. Their recipient rows and messages are written
        // together, with each message's final send time, so a restart can't leave a message
        // without its recipient row (which queued the person again) or leave a later drip step
        // due "now". The unique (campaign, record, step) key turns a repeat into a no-op.
        queued += await withTransaction({ id: user.id, tenantId }, async (tx) => {
          let queuedForRecipient = 0;
          for (const step of steps) {
            const stepOrder = Math.max(1, Number(step.stepOrder ?? 1));
            const delayMinutes = Math.max(0, Number(step.delayMinutes ?? 0));
            const slot = await queryOne<{ id: string }>(
              `insert into "MarketingCampaignRecipient"
                (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "stepOrder", metadata, "createdAt", "updatedAt")
               values ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8, $9, $9)
               on conflict ("campaignId", "entityType", "entityId", "stepOrder") do nothing
               returning id`,
              [
                randomUUID(), tenantId, campaign.id, item.entityType, item.entityId, item.recipient, stepOrder,
                { queuedAt: now.toISOString(), stepOrder, delayMinutes }, now.toISOString(),
              ],
              tx,
            );
            if (!slot) continue; // queued by an earlier run
            const stepChannel = normalizeChannel(step.channel || campaign.channel);
            const outbox = await queueCommunicationForTenant(user, {
              channel: stepChannel,
              recipient: item.recipient,
              subject: renderTemplate(stepText.get(step)?.subject ?? campaignSubject, tokens),
              body: renderTemplate(stepText.get(step)?.body || campaignBody, tokens),
              templateId: step.templateId || campaign.templateId,
              providerConfigId: campaign.providerConfigId,
              senderIdentityId: campaign.senderIdentityId,
              sourceType: "MARKETING_CAMPAIGN",
              sourceId: campaign.id,
              entityType: item.entityType,
              entityId: item.entityId,
              payload: { campaignId: campaign.id, stepOrder, utmDefaults: campaign.utmDefaults ?? {} },
              scheduledAt: new Date(now.getTime() + delayMinutes * 60_000).toISOString(),
            }, tx);
            await query(
              `update "MarketingCampaignRecipient" set status = $1, "outboxId" = $2, "updatedAt" = $3 where id = $4`,
              [outbox.status === "SUPPRESSED" ? "SUPPRESSED" : "QUEUED", outbox.id, now.toISOString(), slot.id],
              tx,
            );
            queuedForRecipient += 1;
          }
          return queuedForRecipient;
        });
      }
```
`query` and `queryOne` accept a client as the third argument (`@/lib/db/query`), so no new import is needed for them. Nothing else in the function changes: `already` stays as a cheap pre-filter, and the `try/catch` that records `lastError` still wraps the loop.

- [ ] **Step 6: run and see it pass.**
  `npx tsx scripts/campaign-launch-atomic-smoke.ts` → `campaign-launch-atomic-smoke: 5 checks passed`, exit 0.
  Also run `npx tsx scripts/audience-batches-smoke.ts` → passes. It is the existing launch check (600 queued, nobody twice).

- [ ] **Step 7: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors.
  - `npx vitest run tests/marketing*.test.ts` → all pass.
  - What workspaces notice: nothing visible, except that duplicate rows from earlier interrupted launches disappear from campaign stats (Step 1 gives the count). Launches touch the database about as often as before, in one transaction per person.

---

### Task A4-8: Calling quiet hours, agent working hours and the reminder text in the workspace time zone  (fixes: BE-11, LEGAL-3)

**Why:** The container runs in UTC, so the default 21:00–09:00 quiet window blocks calls from 02:30 to 14:30 IST and allows them from 21:00 to 02:30 IST, the opposite of Indian calling-hour rules. The same check guards click-to-call, call campaigns and voice-bot dials. Agents marked "09:00–18:00" show as outside hours until 14:30 IST. Task reminder notifications print the due time in UTC.

**Files:**
- Modify: `src/lib/server/telephony-webhook.ts` (read `:1-82`): `isWithinQuietHours`, `checkTelephonyComplianceForCall`
- Modify: `src/lib/server/agent-availability.ts` (read `:1-42`, `:85-140`): `isWithinWorkingHours`, `listAgentAvailabilityForTenant`
- Modify: `src/lib/repositories/tasks-postgres.ts` (read `:944-978`): `processDueTaskReminders`
- Modify: `src/app/dashboard/settings/integrations/use-integrations-settings.tsx` (`:122`, `:202`) and `section-phone-system.tsx` (`:389`, `:404`, `:411`): quiet hours default to on (Decision D3)
- Test: `tests/telephony-webhook.test.ts` (`:69-115`), `tests/agent-availability.test.ts`, `tests/tasks-postgres.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // telephony-webhook.ts
  export const DEFAULT_CALLING_QUIET_HOURS_ENABLED = true;
  export function isWithinQuietHours(now: Date, quietHours: { enabled?: boolean; start?: string; end?: string } | undefined, timeZone: string): boolean;
  export async function checkTelephonyComplianceForCall(tenantId: string, phoneNumber: string, context?: { entityType?: "LEAD" | "OPPORTUNITY"; entityId?: string | null }, now?: Date): Promise<TelephonyComplianceResult>;
  // agent-availability.ts
  export function isWithinWorkingHours(now: Date, workingHours: { enabled?: boolean; start?: string; end?: string } | undefined, timeZone: string): boolean;
  ```
  The three existing callers of `checkTelephonyComplianceForCall` (`crm.ts:2351`, `call-campaigns.ts:361`, `voice-bot-calls.ts:279`) don't change; `now` defaults to `new Date()`.
- Consumes: `getTenantTimeZone`, `zonedWallClockParts`, `formatTenantDateTime` from `@/lib/server/date-format`.

- [ ] **Step 1: failing tests.**

In `tests/telephony-webhook.test.ts`, add `isWithinQuietHours` to the import list from `@/lib/server/telephony-webhook`. Change the first compliance test so it doesn't depend on the real clock:

```ts
    it("allows the call when nothing blocks it", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "setting-1", config: {}, isActive: true });
      // 11:30 IST: outside the default 21:00-09:00 quiet hours.
      const result = await checkTelephonyComplianceForCall(TENANT_ID, "+919999999999", {}, new Date("2026-12-03T06:00:00.000Z"));
      expect(result).toEqual({ allowed: true });
    });
```
Add inside `describe("checkTelephonyComplianceForCall", …)`:

```ts
    const IST_CONFIG = { featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } };
    const quietSetting = { id: "setting-1", config: { callingQuietHours: { enabled: true, start: "21:00", end: "09:00" } }, isActive: true };

    it("allows a 09:30 IST call that the old UTC check blocked (04:00 UTC)", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(quietSetting).mockResolvedValueOnce(IST_CONFIG);
      const result = await checkTelephonyComplianceForCall(TENANT_ID, "+919999999999", {}, new Date("2026-12-03T04:00:00.000Z"));
      expect(result).toEqual({ allowed: true });
    });

    it("blocks a 21:30 IST call that the old UTC check allowed (16:00 UTC)", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(quietSetting).mockResolvedValueOnce(IST_CONFIG);
      const result = await checkTelephonyComplianceForCall(TENANT_ID, "+919999999999", {}, new Date("2026-12-03T16:00:00.000Z"));
      expect(result).toEqual({ allowed: false, reason: "QUIET_HOURS" });
    });

    it("applies 21:00-09:00 quiet hours when the workspace never set them (default on)", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "setting-1", config: {}, isActive: true }).mockResolvedValueOnce(IST_CONFIG);
      const result = await checkTelephonyComplianceForCall(TENANT_ID, "+919999999999", {}, new Date("2026-12-03T17:30:00.000Z")); // 23:00 IST
      expect(result).toEqual({ allowed: false, reason: "QUIET_HOURS" });
    });

    it("isWithinQuietHours is pure and zone-aware", () => {
      const window = { enabled: true, start: "21:00", end: "09:00" };
      expect(isWithinQuietHours(new Date("2026-12-03T03:29:00.000Z"), window, "Asia/Kolkata")).toBe(true); // 08:59 IST
      expect(isWithinQuietHours(new Date("2026-12-03T03:30:00.000Z"), window, "Asia/Kolkata")).toBe(false); // 09:00 IST
      expect(isWithinQuietHours(new Date("2026-12-03T15:30:00.000Z"), window, "Asia/Kolkata")).toBe(true); // 21:00 IST
      expect(isWithinQuietHours(new Date("2026-12-03T15:30:00.000Z"), { ...window, enabled: false }, "Asia/Kolkata")).toBe(false);
    });
```

In `tests/agent-availability.test.ts`, add `isWithinWorkingHours` to the import and add:

```ts
  describe("isWithinWorkingHours", () => {
    const hours = { enabled: true, start: "09:00", end: "18:00" };
    it("uses the workspace time zone (IST), not the server clock", () => {
      expect(isWithinWorkingHours(new Date("2026-12-03T04:00:00.000Z"), hours, "Asia/Kolkata")).toBe(true); // 09:30 IST
      expect(isWithinWorkingHours(new Date("2026-12-03T13:00:00.000Z"), hours, "Asia/Kolkata")).toBe(false); // 18:30 IST
      expect(isWithinWorkingHours(new Date("2026-12-03T10:00:00.000Z"), hours, "Asia/Kolkata")).toBe(true); // 15:30 IST
    });
    it("treats no configured hours as always available", () => {
      expect(isWithinWorkingHours(new Date(), undefined, "Asia/Kolkata")).toBe(true);
      expect(isWithinWorkingHours(new Date(), { enabled: false }, "Asia/Kolkata")).toBe(true);
    });
  });
```

In `tests/tasks-postgres.test.ts`, add near the other mocks at the top:

```ts
const createUserNotificationMock = vi.fn(async () => undefined);
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: createUserNotificationMock }));
```
and a test:

```ts
  it("writes the reminder's due time in the workspace time zone, not the server's", async () => {
    queryMock.mockResolvedValueOnce([{ id: "task-1", tenantId: "tenant-1", ownerId: "user-1", title: "Call parent", dueAt: "2026-07-18T09:30:00.000Z", metadata: {} }]);
    queryOneMock.mockImplementation(async (sql: string) =>
      String(sql).includes('"TenantConfig"') ? { featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } } : null,
    );
    const { processDueTaskReminders } = await import("@/lib/repositories/tasks-postgres");
    await processDueTaskReminders(new Date("2026-07-18T09:00:00.000Z"));
    expect(createUserNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Reminder: "Call parent" is due 18/07/2026, 03:00 PM.',
    }));
  });
```

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/telephony-webhook.test.ts tests/agent-availability.test.ts tests/tasks-postgres.test.ts`
  Expected: `isWithinQuietHours` and `isWithinWorkingHours` are not exported (TypeError). The 09:30 IST test is blocked and the 21:30 IST test is allowed (server-clock logic). The default-on test is allowed. The reminder message contains a server-locale string.

- [ ] **Step 3: implementation.**

`src/lib/server/telephony-webhook.ts`: add `import { getTenantTimeZone, zonedWallClockParts } from "@/lib/server/date-format";`. Replace the comment and function `isWithinQuietHours` (`:37-50`) and `checkTelephonyComplianceForCall` (`:71-82`) with:

```ts
// BE-11 / LEGAL-3: quiet hours are the WORKSPACE's local hours (India: 21:00-09:00 IST), not the
// server's clock (UTC in the container), the same way marketing quiet hours already work
// (communications.ts nextQuietHoursExit). Used before every click-to-call, call-campaign and
// voice-bot dial. A workspace that never set them gets 21:00-09:00 (Indian telemarketing hours).
export const DEFAULT_CALLING_QUIET_HOURS_ENABLED = true;

export function isWithinQuietHours(now: Date, quietHours: { enabled?: boolean; start?: string; end?: string } | undefined, timeZone: string) {
  if (!(quietHours?.enabled ?? DEFAULT_CALLING_QUIET_HOURS_ENABLED)) return false;
  const start = parseTimeOfDay(quietHours?.start, "21:00");
  const end = parseTimeOfDay(quietHours?.end, "09:00");
  const parts = zonedWallClockParts(now, timeZone);
  const minutesNow = parts.hour * 60 + parts.minute;
  const startMinutes = start.hours * 60 + start.minutes;
  const endMinutes = end.hours * 60 + end.minutes;
  const crossesMidnight = startMinutes > endMinutes;
  return crossesMidnight ? minutesNow >= startMinutes || minutesNow < endMinutes : minutesNow >= startMinutes && minutesNow < endMinutes;
}
```

```ts
export async function checkTelephonyComplianceForCall(
  tenantId: string,
  phoneNumber: string,
  context: { entityType?: "LEAD" | "OPPORTUNITY"; entityId?: string | null } = {},
  now: Date = new Date(),
): Promise<TelephonyComplianceResult> {
  if (await isPhoneSuppressed(tenantId, phoneNumber)) return { allowed: false, reason: "SUPPRESSED" };
  if (await isPhoneOptedOut(tenantId, context.entityType, context.entityId)) return { allowed: false, reason: "OPTED_OUT" };
  const setting = await getTelephonySetting(tenantId);
  const quietHours = setting?.config?.callingQuietHours;
  if ((quietHours?.enabled ?? DEFAULT_CALLING_QUIET_HOURS_ENABLED) && isWithinQuietHours(now, quietHours, await getTenantTimeZone(tenantId))) {
    return { allowed: false, reason: "QUIET_HOURS" };
  }
  return { allowed: true };
}
```
(The time-zone lookup only runs when quiet hours are on, so the existing "does not block on quiet hours when disabled" test keeps its single `queryOne` mock.)

`src/lib/server/agent-availability.ts`: change the import to `import { getTenantTimeZone, getTenantTodayRange, zonedWallClockParts } from "@/lib/server/date-format";`. Replace the comment above `parseTimeOfDay` and the function `isWithinWorkingHours` with:

```ts
// BE-11: working hours are the workspace's local hours (the container's clock is UTC).
function parseTimeOfDay(value: unknown, fallback: string) {
  const [hoursRaw, minutesRaw] = String(value || fallback).split(":");
  return { hours: Math.max(0, Math.min(23, Number(hoursRaw || 0))), minutes: Math.max(0, Math.min(59, Number(minutesRaw || 0))) };
}

export function isWithinWorkingHours(now: Date, workingHours: { enabled?: boolean; start?: string; end?: string } | undefined, timeZone: string) {
  if (!workingHours?.enabled) return true; // no configured hours -- treat as always available
  const start = parseTimeOfDay(workingHours.start, "09:00");
  const end = parseTimeOfDay(workingHours.end, "18:00");
  const parts = zonedWallClockParts(now, timeZone);
  const minutesNow = parts.hour * 60 + parts.minute;
  const startMinutes = start.hours * 60 + start.minutes;
  const endMinutes = end.hours * 60 + end.minutes;
  const crossesMidnight = startMinutes > endMinutes;
  return crossesMidnight ? minutesNow >= startMinutes || minutesNow < endMinutes : minutesNow >= startMinutes && minutesNow < endMinutes;
}
```
In `listAgentAvailabilityForTenant`, after `const startOfToday = …`, add `const timeZone = await getTenantTimeZone(tenantId);`, and change `isWithinWorkingHours(now, availabilityRow.workingHours)` to `isWithinWorkingHours(now, availabilityRow.workingHours, timeZone)`.

`src/lib/repositories/tasks-postgres.ts`: change the import on line 10 to `import { formatTenantDateTime, getTenantTimeZone, getTenantTodayRange } from "@/lib/server/date-format";`. In `processDueTaskReminders`, before the `for` loop, add `const zones = new Map<string, string>();`. Replace the `message:` line with:

```ts
        message: `Reminder: "${task.title}"${task.dueAt ? ` is due ${formatTenantDateTime(task.dueAt, await zoneFor(task.tenantId))}` : ""}.`,
```
and define, right after `const zones = …`:

```ts
  // The due time in the owner's workspace zone (the worker runs in UTC); one lookup per workspace per run.
  const zoneFor = async (tenantId: string) => {
    if (!zones.has(tenantId)) zones.set(tenantId, await getTenantTimeZone(tenantId));
    return zones.get(tenantId)!;
  };
```

UI defaults (Decision D3): in `use-integrations-settings.tsx`, change `callingQuietHours: { enabled: false, start: '21:00', end: '09:00' }` to `enabled: true` at both `:122` and `:202`. In `section-phone-system.tsx`, change `telephony.callingQuietHours?.enabled ?? false` to `?? true` at `:389`, and `{ enabled: false, … }` to `{ enabled: true, … }` in the two fallbacks at `:404` and `:411`. Under the switch, add helper text if none exists: "Calls are blocked in these hours, in your workspace's time zone (Settings › General)."

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/telephony-webhook.test.ts tests/agent-availability.test.ts tests/tasks-postgres.test.ts tests/telephony*.test.ts`
  Expected: all pass.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors.
  - `TZ=UTC npx vitest run tests/telephony-webhook.test.ts tests/agent-availability.test.ts` and `TZ=America/New_York npx vitest run tests/telephony-webhook.test.ts tests/agent-availability.test.ts` → the same results (the process time zone no longer matters).
  - `/usr/bin/grep -n "getHours()\|toLocaleString()" src/lib/server/telephony-webhook.ts src/lib/server/agent-availability.ts src/lib/repositories/tasks-postgres.ts` → no output.
  - What workspaces notice: click-to-call, call campaigns and voice-bot dials follow quiet hours in IST (or the workspace's own zone). Counsellors can call from 09:00 IST and are blocked from 21:00 IST. Workspaces that never saved quiet hours now get 21:00–09:00. Agent capacity badges are correct. Reminder notifications show the due time in the workspace's local time.

---

### Task A4-9: AI confirm-and-send — the user must be able to open the record, and the recipient must be the record's own address  (fixes: AI-2, part 1)

**Why:** `/api/ai/draft-communication/confirm` lets any signed-in user send any text to any address from the workspace's sender identity, and the audit trail calls it an "AI draft". It now refuses records the user can't open, and recipients that aren't the record's own email or phone. For an opportunity, that is the linked lead's (the UI already pre-fills these, `src/app/dashboard/opportunities/[id]/page.tsx:237`).

**Files:**
- Create: `src/lib/server/record-contacts.ts`
- Modify: `src/lib/server/ai-assistant.ts` — imports (`:1-12`), `confirmAndSendAiDraft` (`:765-788`)
- Modify: `src/app/api/ai/draft-communication/confirm/route.ts` (`:26-31`, error mapping)
- Test (create): `tests/record-contacts.test.ts`
- Test (modify): `tests/ai-assistant.test.ts` (add a mock and two tests in `describe("generative draft workflow and approval-gated sends")` at `:523`)

**Interfaces:**
- Produces (`@/lib/server/record-contacts`):
  ```ts
  export type RecordContactAddresses = { emails: string[]; phones: string[] };
  export async function getRecordContactAddresses(user: { id: string; tenantId: string | null } & Record<string, unknown>, entityType: string, entityId: string): Promise<RecordContactAddresses>;
  //   throws "RECORD_NOT_FOUND" when the user can't open the record; "RECORD_TYPE_NOT_SENDABLE" for anything but LEAD/OPPORTUNITY
  export function recipientMatchesRecord(channel: "EMAIL" | "WHATSAPP" | "SMS", recipient: string, contacts: RecordContactAddresses): boolean;
  ```
- Consumes: `getLeadForTenant` (`@/lib/repositories/leads-postgres:622`, scoped and masked like the lead page) and `getOpportunityForTenant` (`@/lib/repositories/opportunities-postgres:525`).
- `confirmAndSendAiDraft` throws `RECORD_NOT_FOUND` (route → 404) or `AiProviderError("AI_RECIPIENT_NOT_ON_RECORD")` (route → 400).

- [ ] **Step 1: failing tests.**

Create `tests/record-contacts.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const leads = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));
const opportunities = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const db = vi.hoisted(() => ({ queryOne: vi.fn() }));
vi.mock("@/lib/repositories/leads-postgres", () => leads);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunities);
vi.mock("@/lib/db/query", () => db);

import { getRecordContactAddresses, recipientMatchesRecord } from "@/lib/server/record-contacts";

const user = { id: "user-1", tenantId: "tenant-1" };

describe("record contact addresses (AI-2)", () => {
  beforeEach(() => {
    leads.getLeadForTenant.mockReset();
    opportunities.getOpportunityForTenant.mockReset();
    db.queryOne.mockReset();
  });

  it("returns a visible lead's email and phone", async () => {
    leads.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", email: " Parent@Example.com ", phone: "+91 98765 43210" });
    await expect(getRecordContactAddresses(user, "lead", "lead-1")).resolves.toEqual({ emails: ["parent@example.com"], phones: ["+91 98765 43210"] });
  });

  it("refuses a lead the user can't open (the scoped read returns nothing)", async () => {
    leads.getLeadForTenant.mockResolvedValueOnce(null);
    await expect(getRecordContactAddresses(user, "LEAD", "lead-9")).rejects.toThrow("RECORD_NOT_FOUND");
  });

  it("uses the linked lead's addresses for an opportunity the user can open", async () => {
    opportunities.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1", leadId: "lead-1" });
    db.queryOne.mockResolvedValueOnce({ email: "parent@example.com", phone: "9876543210" });
    await expect(getRecordContactAddresses(user, "OPPORTUNITY", "opp-1")).resolves.toEqual({ emails: ["parent@example.com"], phones: ["9876543210"] });
    expect(db.queryOne.mock.calls[0][1]).toEqual(["tenant-1", "lead-1"]);
  });

  it("refuses other record types", async () => {
    await expect(getRecordContactAddresses(user, "CASE", "case-1")).rejects.toThrow("RECORD_TYPE_NOT_SENDABLE");
  });

  it("matches email case-insensitively and phones by their last 10 digits", () => {
    const contacts = { emails: ["parent@example.com"], phones: ["+91 98765 43210"] };
    expect(recipientMatchesRecord("EMAIL", "PARENT@example.com ", contacts)).toBe(true);
    expect(recipientMatchesRecord("EMAIL", "someone@else.com", contacts)).toBe(false);
    expect(recipientMatchesRecord("SMS", "09876543210", contacts)).toBe(true);
    expect(recipientMatchesRecord("WHATSAPP", "+919876543210", contacts)).toBe(true);
    expect(recipientMatchesRecord("SMS", "+919999999999", contacts)).toBe(false);
    expect(recipientMatchesRecord("SMS", "43210", contacts)).toBe(false);
  });
});
```

In `tests/ai-assistant.test.ts`, add next to the other `vi.mock` calls:

```ts
const getRecordContactAddressesMock = vi.fn(async () => ({ emails: ["alice@example.com"], phones: ["+919876543210"] }));
vi.mock("@/lib/server/record-contacts", () => ({
  getRecordContactAddresses: getRecordContactAddressesMock,
  recipientMatchesRecord: (_channel: string, recipient: string, contacts: { emails: string[]; phones: string[] }) =>
    contacts.emails.includes(recipient.trim().toLowerCase()) || contacts.phones.includes(recipient),
}));
```
and inside `describe("generative draft workflow and approval-gated sends", …)`:

```ts
    it("refuses to send about a record the user can't open, before any approval request or send", async () => {
      enableProvider({ approvalRequiredForExternalSends: true });
      getRecordContactAddressesMock.mockRejectedValueOnce(new Error("RECORD_NOT_FOUND"));
      const { confirmAndSendAiDraft } = await import("@/lib/server/ai-assistant");
      await expect(confirmAndSendAiDraft(TENANT_USER, { entityType: "LEAD", entityId: "lead-9", channel: "EMAIL", recipient: "alice@example.com", body: "Hi" }))
        .rejects.toThrow("RECORD_NOT_FOUND");
      expect(createPrivilegedActionRequestMock).not.toHaveBeenCalled();
      expect(queueCommunicationForTenantMock).not.toHaveBeenCalled();
    });

    it("refuses a recipient that isn't the record's own email or phone", async () => {
      enableProvider({ approvalRequiredForExternalSends: false });
      const { confirmAndSendAiDraft } = await import("@/lib/server/ai-assistant");
      await expect(confirmAndSendAiDraft(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL", recipient: "stranger@example.com", body: "Hi" }))
        .rejects.toMatchObject({ code: "AI_RECIPIENT_NOT_ON_RECORD" });
      expect(queueCommunicationForTenantMock).not.toHaveBeenCalled();
    });
```

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/record-contacts.test.ts tests/ai-assistant.test.ts`
  Expected: `record-contacts.test.ts` fails (module not found). In `ai-assistant.test.ts` the two new tests fail: the first creates an approval request, and the second queues the message.

- [ ] **Step 3: implementation.**

Create `src/lib/server/record-contacts.ts`:

```ts
import { queryOne } from "@/lib/db/query";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";

// AI-2: who a one-off message about a record may go to -- the record's own email/phone (for an
// opportunity, its lead's), read through the same scoped, field-masked readers the record page
// uses, so a user who can't open the record (or can't see the field) can't message it.
export type RecordContactAddresses = { emails: string[]; phones: string[] };

type ContactUser = { id: string; tenantId: string | null } & Record<string, unknown>;

function collect(rows: Array<{ email?: unknown; phone?: unknown } | null | undefined>): RecordContactAddresses {
  const emails = new Set<string>();
  const phones = new Set<string>();
  for (const row of rows) {
    const email = typeof row?.email === "string" ? row.email.trim().toLowerCase() : "";
    const phone = typeof row?.phone === "string" ? row.phone.trim() : "";
    if (email.includes("@")) emails.add(email);
    if (phone) phones.add(phone);
  }
  return { emails: [...emails], phones: [...phones] };
}

export async function getRecordContactAddresses(user: ContactUser, entityType: string, entityId: string): Promise<RecordContactAddresses> {
  const type = String(entityType ?? "").toUpperCase();
  if (type === "LEAD") {
    const lead = await getLeadForTenant(user as any, entityId);
    if (!lead) throw new Error("RECORD_NOT_FOUND");
    return collect([lead as any]);
  }
  if (type === "OPPORTUNITY") {
    const opportunity = await getOpportunityForTenant(user as any, entityId);
    if (!opportunity) throw new Error("RECORD_NOT_FOUND");
    const leadId = (opportunity as { leadId?: string | null }).leadId;
    const lead = leadId
      ? await queryOne<{ email: string | null; phone: string | null }>(`select email, phone from "Lead" where "tenantId" = $1 and id = $2 limit 1`, [user.tenantId, leadId])
      : null;
    return collect([lead]);
  }
  throw new Error("RECORD_TYPE_NOT_SENDABLE");
}

function digits(value: string) {
  return String(value ?? "").replace(/\D/g, "");
}

export function recipientMatchesRecord(channel: "EMAIL" | "WHATSAPP" | "SMS", recipient: string, contacts: RecordContactAddresses): boolean {
  if (channel === "EMAIL") return contacts.emails.includes(String(recipient ?? "").trim().toLowerCase());
  const wanted = digits(recipient);
  if (wanted.length < 10) return false;
  // Indian numbers are stored as 98765 43210, 098765 43210 or +91 98765 43210: compare the subscriber number.
  return contacts.phones.some((phone) => {
    const known = digits(phone);
    return known.length >= 10 && known.slice(-10) === wanted.slice(-10);
  });
}
```

`src/lib/server/ai-assistant.ts`: add `import { getRecordContactAddresses, recipientMatchesRecord } from "@/lib/server/record-contacts";`. In `confirmAndSendAiDraft`, insert right after `const settings = await getRawAiProviderSettings(tenantId);`:

```ts
  // AI-2: only about a record this user can open, and only to that record's own address. The
  // approval request (below) then carries an already-checked recipient.
  const contacts = await getRecordContactAddresses(user as any, input.entityType, input.entityId);
  if (!recipientMatchesRecord(input.channel, input.recipient, contacts)) {
    throw new AiProviderError("AI_RECIPIENT_NOT_ON_RECORD", "You can only send this to the record's own email address or phone number.");
  }
```
`executeAiDraftSend` doesn't change: the approver runs it later as the requester, after this check has passed.

`src/app/api/ai/draft-communication/confirm/route.ts`: import `AiProviderError` alongside `confirmAndSendAiDraft`, and add before the final `return serverError(…)`:

```ts
    if (error instanceof Error && (error.message === "RECORD_NOT_FOUND" || error.message === "RECORD_TYPE_NOT_SENDABLE")) {
      return NextResponse.json({ message: "Record not found" }, { status: 404 });
    }
    if (error instanceof AiProviderError) return badRequest(error.message);
```

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/record-contacts.test.ts tests/ai-assistant.test.ts` → all pass, including the two existing confirm tests, whose recipient `alice@example.com` is in the mocked contacts.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors.
  - Manual: on a lead page, open the AI panel and draft an email. Changing the recipient to another address and pressing send shows "You can only send this to the record's own email address or phone number." The pre-filled address sends as before.
  - What workspaces notice: AI-drafted sends can't be redirected to other addresses. A user who can't see a lead's email (field hidden by their permission template) can't email that lead from the AI panel.

---

### Task A4-10: Lock down `POST /api/communications/outbox` and apply the approval policy to typed one-off messages  (fixes: AI-2, part 2)

**Why:** The outbox POST needs only a signed-in user, takes any recipient, and spreads the whole request body into the queue. A caller can set `sourceType`, `providerConfigId`, `scheduledAt`, `fallback` and `deliveryControls`. It also bypasses "Require a second admin's approval" (`approvalRequiredForExternalSends`): text pasted from the AI panel goes out unreviewed. Its only UI caller is the list-view "Send message" row action, which emails the record's own address with `entityType`/`entityId` (`src/components/views/view-row-actions.tsx:416-440`). The route is narrowed to exactly that: a message about a lead/opportunity the user can open, to that record's own address. When approval is on, a non-admin's message goes to the same approval queue as AI drafts.

**Files:**
- Create: `src/lib/server/manual-messages.ts`
- Modify: `src/app/api/communications/outbox/route.ts` (`:20-34`, POST only; GET is unchanged and admin-only)
- Modify: `src/lib/server/ai-assistant.ts` — `executeAiDraftSend` (`:790-811`): a `source: "MANUAL"` payload sends with `sourceType "MANUAL"`
- Modify: `src/components/views/view-row-actions.tsx` (`:428-441`): handles the 202 "sent for approval" answer
- Modify: `src/app/dashboard/settings/security/approvals/page.tsx` (`:29`) and `src/app/dashboard/settings/messaging/ai-assistant/page.tsx` (`:230-231`): wording
- Test (create): `tests/manual-messages.test.ts`

**Interfaces:**
- Produces (`@/lib/server/manual-messages`):
  ```ts
  export async function isExternalSendApprovalRequired(tenantId: string): Promise<boolean>;
  export async function sendManualRecordMessage(
    user: { id: string; tenantId: string | null; isTenantAdmin?: boolean } & Record<string, unknown>,
    body: Record<string, unknown>,
  ): Promise<{ pendingApproval: true; requestId: string } | Record<string, unknown>>;
  // throws: INVALID_COMMUNICATION_CHANNEL, MESSAGE_RECORD_REQUIRED, COMMUNICATION_BODY_REQUIRED,
  //         RECORD_NOT_FOUND, RECIPIENT_NOT_ON_RECORD
  ```
- Consumes: `getRecordContactAddresses`, `recipientMatchesRecord` (A4-9). `queueCommunicationForTenant`. `createPrivilegedActionRequest` (reuses action type `AI_EXTERNAL_SEND`, so no migration is needed: its DB check constraint, `migrations/0084:232`, already allows it, and its executor already queues the message).
- API: `POST /api/communications/outbox` → 200 with the outbox row, or 202 `{ pendingApproval: true, requestId }`. 400 for a missing record or body, a bad channel, or a recipient not on the record. 404 for a record the user can't open.

- [ ] **Step 1: failing test.** Create `tests/manual-messages.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
const contacts = vi.hoisted(() => ({
  getRecordContactAddresses: vi.fn(),
  recipientMatchesRecord: (_c: string, recipient: string, known: { emails: string[] }) => known.emails.includes(recipient.trim().toLowerCase()),
}));
vi.mock("@/lib/server/record-contacts", () => contacts);
const queueCommunicationForTenant = vi.fn(async () => ({ id: "outbox-1", status: "QUEUED" }));
vi.mock("@/lib/server/communications", () => ({ queueCommunicationForTenant }));
const createPrivilegedActionRequest = vi.fn(async () => ({ id: "request-1" }));
vi.mock("@/lib/server/privileged-actions", () => ({ createPrivilegedActionRequest }));

import { sendManualRecordMessage } from "@/lib/server/manual-messages";

const rep = { id: "rep-1", tenantId: "tenant-1" };
const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
const body = { channel: "EMAIL", recipient: "parent@example.com", body: "Hello", entityType: "LEAD", entityId: "lead-1" };

describe("one-off record messages (AI-2)", () => {
  beforeEach(() => {
    db.queryOne.mockReset().mockResolvedValue(null); // no AI settings row -> approval off
    contacts.getRecordContactAddresses.mockReset().mockResolvedValue({ emails: ["parent@example.com"], phones: [] });
    queueCommunicationForTenant.mockClear();
    createPrivilegedActionRequest.mockClear();
  });

  it("queues only the allowed fields, as a MANUAL send about the record", async () => {
    await sendManualRecordMessage(rep, {
      ...body,
      sourceType: "MARKETING_CAMPAIGN", providerConfigId: "other", scheduledAt: "2030-01-01", fallback: { channel: "SMS" }, deliveryControls: {},
    });
    expect(queueCommunicationForTenant).toHaveBeenCalledWith(rep, {
      channel: "EMAIL", recipient: "parent@example.com", subject: null, body: "Hello",
      sourceType: "MANUAL", sourceId: "lead-1", entityType: "LEAD", entityId: "lead-1", expandSnippets: true,
    });
  });

  it("requires a lead or opportunity", async () => {
    await expect(sendManualRecordMessage(rep, { ...body, entityType: undefined })).rejects.toThrow("MESSAGE_RECORD_REQUIRED");
    await expect(sendManualRecordMessage(rep, { ...body, entityType: "CASE" })).rejects.toThrow("MESSAGE_RECORD_REQUIRED");
    expect(queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("refuses a record the user can't open and a recipient that isn't on the record", async () => {
    contacts.getRecordContactAddresses.mockRejectedValueOnce(new Error("RECORD_NOT_FOUND"));
    await expect(sendManualRecordMessage(rep, body)).rejects.toThrow("RECORD_NOT_FOUND");
    await expect(sendManualRecordMessage(rep, { ...body, recipient: "stranger@example.com" })).rejects.toThrow("RECIPIENT_NOT_ON_RECORD");
    expect(queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("sends a non-admin's message for approval when the workspace requires it", async () => {
    db.queryOne.mockResolvedValue({ approvalRequiredForExternalSends: true });
    const outcome = await sendManualRecordMessage(rep, body);
    expect(outcome).toEqual({ pendingApproval: true, requestId: "request-1" });
    expect(createPrivilegedActionRequest).toHaveBeenCalledWith(rep, expect.objectContaining({
      tenantId: "tenant-1", actionType: "AI_EXTERNAL_SEND", targetType: "LEAD", targetId: "lead-1",
      payload: expect.objectContaining({ source: "MANUAL", recipient: "parent@example.com", body: "Hello" }),
    }));
    expect(queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("lets a workspace admin (an approver) send directly", async () => {
    db.queryOne.mockResolvedValue({ approvalRequiredForExternalSends: true });
    await sendManualRecordMessage(admin, body);
    expect(createPrivilegedActionRequest).not.toHaveBeenCalled();
    expect(queueCommunicationForTenant).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/manual-messages.test.ts` → fails: `Cannot find module '@/lib/server/manual-messages'`.

- [ ] **Step 3: implementation.**

Create `src/lib/server/manual-messages.ts`:

```ts
import { queryOne } from "@/lib/db/query";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { getRecordContactAddresses, recipientMatchesRecord } from "@/lib/server/record-contacts";
import { requireTenantId } from "@/lib/server/tenant-guard";

// AI-2: a message a person types about one lead/opportunity (the list view's "Send message").
// Only the fields that make sense for that are accepted (the route used to pass the whole request
// body through, so a caller could set sourceType, provider, schedule, fallback...); only to the
// record's own address; and, when the workspace requires a second admin's approval for one-off
// sends, a non-admin's message waits for approval exactly like an AI-drafted one.
type Channel = "EMAIL" | "WHATSAPP" | "SMS";
type ManualUser = { id: string; tenantId: string | null; isTenantAdmin?: boolean } & Record<string, unknown>;

export async function isExternalSendApprovalRequired(tenantId: string) {
  const row = await queryOne<{ approvalRequiredForExternalSends: boolean | null }>(
    `select "approvalRequiredForExternalSends" from "AiProviderSettings" where "tenantId" = $1 limit 1`,
    [tenantId],
  );
  return row?.approvalRequiredForExternalSends === true;
}

export async function sendManualRecordMessage(user: ManualUser, body: Record<string, unknown>) {
  const tenantId = requireTenantId(user);
  const channel = String(body.channel ?? "").toUpperCase() as Channel;
  if (channel !== "EMAIL" && channel !== "WHATSAPP" && channel !== "SMS") throw new Error("INVALID_COMMUNICATION_CHANNEL");
  const entityType = String(body.entityType ?? "").toUpperCase();
  const entityId = String(body.entityId ?? "").trim();
  if ((entityType !== "LEAD" && entityType !== "OPPORTUNITY") || !entityId) throw new Error("MESSAGE_RECORD_REQUIRED");
  const text = String(body.body ?? "");
  if (!text.trim()) throw new Error("COMMUNICATION_BODY_REQUIRED");
  const recipient = String(body.recipient ?? "").trim();
  const subject = body.subject ? String(body.subject) : null;

  const contacts = await getRecordContactAddresses(user, entityType, entityId);
  if (!recipientMatchesRecord(channel, recipient, contacts)) throw new Error("RECIPIENT_NOT_ON_RECORD");

  if (!user.isTenantAdmin && (await isExternalSendApprovalRequired(tenantId))) {
    const { createPrivilegedActionRequest } = await import("@/lib/server/privileged-actions");
    const { id: requestId } = await createPrivilegedActionRequest(user as any, {
      tenantId,
      actionType: "AI_EXTERNAL_SEND",
      targetType: entityType,
      targetId: entityId,
      payload: { entityType, entityId, channel, recipient, subject: subject ?? undefined, body: text, source: "MANUAL" },
      reason: "One-off message (workspace requires approval)",
    });
    return { pendingApproval: true as const, requestId };
  }

  return queueCommunicationForTenant(user as any, {
    channel,
    recipient,
    subject,
    body: text,
    sourceType: "MANUAL",
    sourceId: entityId,
    entityType,
    entityId,
    // The person wrote this text, so {{snippet:key}} in it expands (as before).
    expandSnippets: true,
  });
}
```

Replace `POST` in `src/app/api/communications/outbox/route.ts`. Keep `GET` and its imports, change the communications import to `listCommunicationOutboxForTenant` only, and add `import { sendManualRecordMessage } from "@/lib/server/manual-messages";`:

```ts
const MANUAL_MESSAGE_ERRORS: Record<string, string> = {
  INVALID_COMMUNICATION_CHANNEL: "channel must be EMAIL, WHATSAPP or SMS",
  MESSAGE_RECORD_REQUIRED: "A message must be about a lead or opportunity (entityType and entityId)",
  COMMUNICATION_BODY_REQUIRED: "The message is empty",
  RECORD_TYPE_NOT_SENDABLE: "A message must be about a lead or opportunity",
  RECIPIENT_NOT_ON_RECORD: "You can only send to the record's own email address or phone number",
};

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);
    if (!body?.channel || !body?.recipient) return badRequest("channel and recipient are required");
    const outcome = await sendManualRecordMessage(user as any, body);
    if (outcome && "pendingApproval" in outcome && outcome.pendingApproval) return NextResponse.json(outcome, { status: 202 });
    return NextResponse.json(outcome);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return NextResponse.json({ message: "Record not found" }, { status: 404 });
    if (error instanceof Error && MANUAL_MESSAGE_ERRORS[error.message]) return badRequest(MANUAL_MESSAGE_ERRORS[error.message]);
    return serverError("Failed to queue communication", error);
  }
}
```
The template error mappings in the old POST are dropped on purpose: this endpoint no longer takes `templateId`.

`src/lib/server/ai-assistant.ts`, `executeAiDraftSend`: widen the input type with `source?: "MANUAL" | "AI"` and change the queued fields to

```ts
    sourceType: input.source === "MANUAL" ? "MANUAL" : "AI_ASSISTANT",
    ...(input.source === "MANUAL" ? { expandSnippets: true } : {}),
```
and the audit entity from `"AI_DRAFT_COMMUNICATION"` to `input.source === "MANUAL" ? "MANUAL_COMMUNICATION" : "AI_DRAFT_COMMUNICATION"`. In `src/lib/server/privileged-actions.ts:126`, add `source?: "MANUAL" | "AI"` to the `payload` type cast.

`src/components/views/view-row-actions.tsx:429-441`: change to

```tsx
                                const outcome = await apiFetch<any>("/communications/outbox", {
                                    method: "POST",
                                    body: JSON.stringify({ /* unchanged fields */ }),
                                });
                                toast.success(outcome?.pendingApproval ? "Sent to an admin for approval" : "Message queued");
```
Check that `apiFetch` returns the parsed body for a 202 (`/usr/bin/grep -n "status" src/lib/api.ts`). If it treats only 200 as success, the AI panel's 202 handling (`src/components/ai/ai-assistant-panel.tsx:166-175`) shows how a 202 is read today; copy that.

Wording: `approvals/page.tsx:29` → `AI_EXTERNAL_SEND: "Send one-off message (AI-drafted or typed)",`. In `ai-assistant/page.tsx:230`, change the title to "Require a second admin's approval for one-off messages", and the description at `:231` to "Applies to AI-drafted sends and to messages typed with "Send message" on a lead or opportunity. Workspace admins' own messages aren't held. Campaigns and automations are unaffected."

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/manual-messages.test.ts tests/ai-assistant.test.ts tests/admin-only-routes.test.ts`
  Expected: all pass (`admin-only-routes` still lists only `GET` for `communications/outbox`).

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors. `npm run test` → all pass.
  - Manual: as a non-admin with approval on, use "Send message" on a lead in the list view → toast "Sent to an admin for approval". The request appears in Settings › Security › Approvals as "Send one-off message (AI-drafted or typed)", and approving it queues the email.
  - `curl` as a signed-in non-admin: `POST /api/communications/outbox` with `{"channel":"EMAIL","recipient":"x@evil.example","body":"hi"}` → 400 "A message must be about a lead or opportunity…".
  - What workspaces notice: nothing changes for ordinary use of "Send message". Any script or integration that POSTed arbitrary messages to this endpoint (it isn't a documented API; `/api/v1` is) now gets 400. With approval on, non-admins' typed messages wait for approval.

---

### Task A4-11: AI spend caps that work — current price table, conservative fallback, per-user request limits, token/timeout clamps  (fixes: AI-1)

**Why:** Cost is priced only for `gpt-4o`, `gpt-4o-mini` and `gpt-3.5-turbo`, and every other model counts as $0. The model is a free-text field pointing at any OpenAI-compatible endpoint (Claude, Groq, Gemini, self-hosted), so daily and monthly caps never trigger. There is no per-user limit, and admins can set any `maxTokensPerRequest` / `timeoutMs`.

**Files:**
- Modify: `src/lib/server/ai-assistant.ts` — the cost section (`:261-276`), `enforceAiRequestPolicy` (`:626-647`), `upsertAiProviderSettingsForTenant` (`:105-140`, the two numeric params), `callChatCompletion` (`:166-196`, `timeoutMs` / `max_tokens`), `getAiUsageDashboard` (`:311-360`, return value)
- Test: `tests/ai-assistant.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function estimateAiCostUsd(model: string | null, tokensIn: number, tokensOut: number): { costUsd: number; estimated: boolean };
  export const AI_MAX_TOKENS_PER_REQUEST = 4096;
  export const AI_MAX_TIMEOUT_MS = 60_000;
  export const AI_REQUESTS_PER_USER_PER_MINUTE = 20;
  export const AI_REQUESTS_PER_USER_PER_DAY = 200;
  ```
  `getAiUsageDashboard(...).budget` gains `costIsEstimate: boolean` (true when the configured model isn't in the price table). A blocked request throws `AiProviderError("AI_RATE_LIMITED")` and logs `BLOCKED_GUARDRAIL` (already allowed by `migrations/0083:79`).
- Consumes: `checkRateLimit({ key, limit, windowSeconds })` from `@/lib/server/rate-limit`. With `REDIS_URL` unset (local dev) it allows everything. If Redis is down it falls back to per-process counting.

**Prices** (USD per 1M tokens, input/output). Anthropic first-party rates come from the `claude-api` skill's model table (cached 2026-10-06): Opus 5.5 $4/$20, Opus 5 / 4.8 / 4.7 / 4.6 $5/$25, Sonnet 5.5 / 5 $2/$10, Sonnet 4.6 $3/$15, Haiku 5.5 $0.10/$0.50, Haiku 4.5 $1/$5, Fable 5 / 5.1 $10/$50. The OpenAI rows keep the existing values. Any other model (Groq Llama/GPT-OSS, Gemini, self-hosted) uses a **conservative** $5/$25 and is flagged as an estimate. That overestimates cheap models, so caps trigger early rather than never (Decision D5).

- [ ] **Step 1: failing tests.** In `tests/ai-assistant.test.ts`, add next to the other mocks:

```ts
const checkRateLimitMock = vi.fn(async () => ({ allowed: true, remaining: 10, resetSeconds: 60 }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: checkRateLimitMock }));
```
In the outer `beforeEach`, after `vi.clearAllMocks()`, add `checkRateLimitMock.mockResolvedValue({ allowed: true, remaining: 10, resetSeconds: 60 });`. Then add:

```ts
  describe("spend estimation and request limits (AI-1)", () => {
    it("prices current Claude models from the table", async () => {
      const { estimateAiCostUsd } = await import("@/lib/server/ai-assistant");
      expect(estimateAiCostUsd("claude-sonnet-5-5", 1_000_000, 1_000_000)).toEqual({ costUsd: 12, estimated: false });
      expect(estimateAiCostUsd("claude-haiku-5-5", 1_000_000, 1_000_000).costUsd).toBeCloseTo(0.6, 10);
      expect(estimateAiCostUsd("claude-opus-5-5", 1_000_000, 0).costUsd).toBe(4);
      expect(estimateAiCostUsd("claude-opus-5", 1_000_000, 0).costUsd).toBe(5);
      expect(estimateAiCostUsd("anthropic/claude-sonnet-5-5", 1_000_000, 0)).toEqual({ costUsd: 2, estimated: false });
      expect(estimateAiCostUsd("gpt-4o-mini", 1000, 1000).costUsd).toBeCloseTo(0.00075, 10);
    });

    it("never prices an unknown model at $0: it uses a conservative rate and says so", async () => {
      const { estimateAiCostUsd } = await import("@/lib/server/ai-assistant");
      expect(estimateAiCostUsd("llama-3.3-70b-versatile", 1_000_000, 1_000_000)).toEqual({ costUsd: 30, estimated: true });
      expect(estimateAiCostUsd(null, 1000, 0).costUsd).toBeGreaterThan(0);
    });

    it("logs a non-zero cost for a Claude call, so the daily cap can trigger", async () => {
      enableProvider({ model: "claude-sonnet-5-5" });
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Summary" } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } } });
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await summarizeRecord(TENANT_USER, "LEAD", "lead-1");
      const success = state.usageLogs.find((log) => log.status === "SUCCESS");
      expect(success.estimatedCostUsd).toBeCloseTo(0.007, 10);
    });

    it("stops a user over the per-user request limit before calling the provider", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      checkRateLimitMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 42 });
      global.fetch = vi.fn();
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toMatchObject({ code: "AI_RATE_LIMITED" });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(state.usageLogs.some((log) => log.status === "BLOCKED_GUARDRAIL")).toBe(true);
      expect(checkRateLimitMock).toHaveBeenCalledWith({ key: "ai:user:user-1:minute", limit: 20, windowSeconds: 60 });
    });

    it("checks the daily per-user limit too", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      checkRateLimitMock
        .mockResolvedValueOnce({ allowed: true, remaining: 19, resetSeconds: 60 })
        .mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 3600 });
      global.fetch = vi.fn();
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toMatchObject({ code: "AI_RATE_LIMITED" });
      expect(checkRateLimitMock).toHaveBeenLastCalledWith({ key: "ai:user:user-1:day", limit: 200, windowSeconds: 86_400 });
    });

    it("clamps admin-entered max tokens and timeout", async () => {
      const { upsertAiProviderSettingsForTenant } = await import("@/lib/server/ai-assistant");
      await upsertAiProviderSettingsForTenant(TENANT_USER, { enabled: true, providerMode: "EXTERNAL_API", endpointUrl: "https://ai.example.com/v1", maxTokensPerRequest: 100000, timeoutMs: 600000 });
      expect(state.settings.maxTokensPerRequest).toBe(4096);
      expect(state.settings.timeoutMs).toBe(60000);
    });
  });
```

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/ai-assistant.test.ts`
  Expected: the new tests fail (`estimateAiCostUsd is not a function`, logged cost 0, no rate-limit call, settings stored unclamped). The existing tests pass.

- [ ] **Step 3: implementation** in `src/lib/server/ai-assistant.ts`.

Add `import { checkRateLimit } from "@/lib/server/rate-limit";`. Replace the cost section (`DEFAULT_RATE_PER_1K_TOKENS_USD` and `estimateCostUsd`, together with the comment above them) with:

```ts
// ------------------------------------------------------------------------------------------
// Cost estimation (AI-1). USD per 1M tokens, matched on the longest model-name prefix, so dated
// or suffixed ids ("claude-sonnet-5-5", "anthropic/claude-sonnet-5-5") resolve. Anthropic rates
// are first-party list prices; the OpenAI rows are the earlier table's. A model not listed here
// (Groq, Gemini, self-hosted...) is priced at a deliberately HIGH rate and flagged as an estimate
// -- it used to count as $0, so the workspace's spend caps never triggered. Used only for the
// spend caps and the usage dashboard, never billed.
// ------------------------------------------------------------------------------------------

const MODEL_PRICES_PER_MILLION_USD: Record<string, { in: number; out: number }> = {
  "claude-fable-5": { in: 10, out: 50 },
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-opus-5": { in: 5, out: 25 },
  "claude-opus-4": { in: 5, out: 25 },
  "claude-sonnet-5": { in: 2, out: 10 },
  "claude-sonnet-4-6": { in: 3, out: 15 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-haiku-4-5": { in: 1, out: 5 },
  "gpt-4o-mini": { in: 0.15, out: 0.6 },
  "gpt-4o": { in: 5, out: 15 },
  "gpt-3.5-turbo": { in: 0.5, out: 1.5 },
};
const UNKNOWN_MODEL_PRICE_PER_MILLION_USD = { in: 5, out: 25 };
const PRICE_PREFIXES = Object.keys(MODEL_PRICES_PER_MILLION_USD).sort((a, b) => b.length - a.length);

function priceForModel(model: string | null) {
  const name = String(model ?? "").trim().toLowerCase().replace(/^.*\//, "").replace(/^(?:[a-z]{2}\.)?anthropic\./, "");
  const prefix = name ? PRICE_PREFIXES.find((candidate) => name.startsWith(candidate)) : undefined;
  return prefix ? { price: MODEL_PRICES_PER_MILLION_USD[prefix], estimated: false } : { price: UNKNOWN_MODEL_PRICE_PER_MILLION_USD, estimated: true };
}

export function estimateAiCostUsd(model: string | null, tokensIn: number, tokensOut: number) {
  const { price, estimated } = priceForModel(model);
  return { costUsd: (Math.max(0, tokensIn) / 1_000_000) * price.in + (Math.max(0, tokensOut) / 1_000_000) * price.out, estimated };
}

function estimateCostUsd(model: string | null, tokensIn: number, tokensOut: number) {
  return estimateAiCostUsd(model, tokensIn, tokensOut).costUsd;
}

export const AI_MAX_TOKENS_PER_REQUEST = 4096;
export const AI_MAX_TIMEOUT_MS = 60_000;
export const AI_REQUESTS_PER_USER_PER_MINUTE = 20;
export const AI_REQUESTS_PER_USER_PER_DAY = 200;
```
The three existing `estimateCostUsd(...)` call sites keep working unchanged. Move the four `AI_*` constants above `upsertAiProviderSettingsForTenant` if `tsc` or lint complains about use before definition. `const` declarations are hoisted but not initialised before the line runs, which only matters at module load, and nothing calls them then.

In `upsertAiProviderSettingsForTenant`, change the two numeric params to:

```ts
      Number(input.maxTokensPerRequest) > 0 ? Math.min(AI_MAX_TOKENS_PER_REQUEST, Math.floor(Number(input.maxTokensPerRequest))) : 1024,
      Number(input.timeoutMs) > 0 ? Math.min(AI_MAX_TIMEOUT_MS, Math.floor(Number(input.timeoutMs))) : 30000,
```
In `callChatCompletion`, clamp values already stored: `setTimeout(() => controller.abort(), Math.min(AI_MAX_TIMEOUT_MS, settings.timeoutMs || 30000))` and `max_tokens: Math.min(AI_MAX_TOKENS_PER_REQUEST, settings.maxTokensPerRequest || 1024)`.

In `enforceAiRequestPolicy`, insert right after the `allowedModules` check:

```ts
  // AI-1: a per-user ceiling (a rep scripting the endpoint could otherwise run up the
  // workspace's provider bill). Checked before the spend caps so a blocked call costs nothing.
  const perMinute = await checkRateLimit({ key: `ai:user:${user.id}:minute`, limit: AI_REQUESTS_PER_USER_PER_MINUTE, windowSeconds: 60 });
  const perDay = perMinute.allowed
    ? await checkRateLimit({ key: `ai:user:${user.id}:day`, limit: AI_REQUESTS_PER_USER_PER_DAY, windowSeconds: 86_400 })
    : perMinute;
  if (!perMinute.allowed || !perDay.allowed) {
    await logUsage({ tenantId, userId: user.id, module, entityType: normalizedEntityType, entityId, status: "BLOCKED_GUARDRAIL", errorMessage: "AI_RATE_LIMITED" });
    const minutes = Math.max(1, Math.ceil((perMinute.allowed ? perDay : perMinute).resetSeconds / 60));
    throw new AiProviderError("AI_RATE_LIMITED", `You've reached your AI request limit. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`);
  }
```
In `getAiUsageDashboard`, add `costIsEstimate: priceForModel(settings.model ?? null).estimated,` inside the returned `budget` object.

Optional UI (≤15 min): on the AI usage page, find where `budget.spendToday` is shown (`/usr/bin/grep -rn "spendToday" src/app src/components`). When `budget.costIsEstimate` is true, show the small note "Estimated: this model isn't in the price list, so a high rate is assumed."

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/ai-assistant.test.ts` → all pass.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors.
  - What workspaces notice: AI usage now shows real (or deliberately high, estimated) spend, so daily and monthly caps trigger. Each user can make 20 AI requests a minute and 200 per rolling 24 hours, and a draft of 3 variants counts as 3. Settings above 4,096 tokens or 60 s are lowered on the next save and clamped at call time.

---

### Task A4-12: Suspended workspaces — API keys and SCIM are refused  (fixes: BE-18, part 1)

**Why:** Signing in already refuses suspended workspaces (`src/lib/server/auth.ts:136-139`), but `authenticateApiKeyRequest` never reads `Tenant.status`. A workspace suspended for non-payment or spam keeps writing leads through `/api/v1/*` and provisioning users through SCIM (`scim-http.ts:42` uses the same function). One check fixes both.

**Files:**
- Modify: `src/lib/repositories/api-keys-postgres.ts` — `ApiKeyAuthError` (`:195-206`), `ApiKeyRow` type (find with `/usr/bin/grep -n "type ApiKeyRow" src/lib/repositories/api-keys-postgres.ts`), the key lookup in `authenticateApiKeyRequest` (`:279-284`)
- Modify: `src/lib/server/http.ts` (`:66-87`): message and status for the new reason
- Modify: `src/lib/server/scim-http.ts` (read `:30-60`): check how `ApiKeyAuthenticationError` reasons become SCIM error responses, and map the new reason to 403 the same way as `FEATURE_DISABLED`
- Test: `tests/api-keys.test.ts` (`:37-58` fixture, `:174-240` auth tests), `tests/scim.test.ts` (one test, if its mocks reach `authenticateApiKeyRequest`; otherwise the api-keys test covers SCIM)

**Interfaces:**
- `ApiKeyAuthError` gains `"WORKSPACE_SUSPENDED"`. `apiKeyAuthErrorResponse("WORKSPACE_SUSPENDED")` → 403 "This workspace is suspended".
- The key lookup returns an extra `tenantStatus` field. It is only read here and never returned to callers (`toPublicApiKey` strips it).

- [ ] **Step 1: failing test.** In `tests/api-keys.test.ts`, add `tenantStatus: "ACTIVE",` to the `apiKeyRow` fixture defaults (`:37-58`). Add to `describe("authenticateApiKeyRequest")`:

```ts
  it("refuses every key of a suspended workspace (also covers SCIM, which authenticates the same way)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ tenantStatus: "SUSPENDED" }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "WORKSPACE_SUSPENDED" });
    expect(rateLimitMocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it("reads the workspace status in the same lookup as the key", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await authenticateApiKeyRequest(request, ctx);
    expect(String(dbMocks.queryOne.mock.calls[0][0])).toContain('"tenantStatus"');
  });

  it("does not leak tenantStatus in the authenticated key", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    const result = await authenticateApiKeyRequest(request, ctx);
    expect(result.apiKey).not.toHaveProperty("tenantStatus");
  });
```
Also add a `tests/http.test.ts` case if that file exists (`ls tests/http*.test.ts`); otherwise put it in `api-keys.test.ts`:

```ts
import { apiKeyAuthErrorResponse } from "@/lib/server/http";
it("answers 403 for a suspended workspace's key", async () => {
  const response = apiKeyAuthErrorResponse("WORKSPACE_SUSPENDED");
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ message: "This workspace is suspended" });
});
```
(Check the JSON key `forbidden()` uses in `http.ts`, e.g. `message` or `error`, and match it.)

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/api-keys.test.ts` → the suspended key authenticates, the SQL has no `"tenantStatus"`, and the 403 test gets 401.

- [ ] **Step 3: implementation.**

`api-keys-postgres.ts`:
- Add `| "WORKSPACE_SUSPENDED"` to `ApiKeyAuthError`.
- Add `tenantStatus?: string | null;` to `ApiKeyRow`.
- Change the lookup (`:279`) to

```ts
  // BE-18: the workspace's status comes with the key, so a suspended workspace's keys (and SCIM,
  // which authenticates through here) stop working at once, like interactive sign-in does.
  const row = await queryOneAsSystem<ApiKeyRow>(
    `select ${COLUMNS}, (select t.status from "Tenant" t where t.id = "ApiKey"."tenantId") as "tenantStatus"
     from "ApiKey" where id = $1 limit 1`,
    [keyId],
  );
  if (!row) throw new ApiKeyAuthenticationError("API_KEY_NOT_FOUND");
  if (!row.isActive) throw new ApiKeyAuthenticationError("API_KEY_REVOKED");
  if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) throw new ApiKeyAuthenticationError("API_KEY_EXPIRED");
  if (row.tenantStatus !== "ACTIVE") throw new ApiKeyAuthenticationError("WORKSPACE_SUSPENDED");
```
(A key whose workspace row is missing also fails, closed.)
- In `toPublicApiKey`, also drop it: `const { secret: _secret, previousSecret: _previousSecret, tenantStatus: _tenantStatus, ...rest } = row;`.

`src/lib/server/http.ts`: add `WORKSPACE_SUSPENDED: "This workspace is suspended",` to `API_KEY_AUTH_ERROR_MESSAGES`, and add `|| reason === "WORKSPACE_SUSPENDED"` to the `forbidden(...)` condition in `apiKeyAuthErrorResponse`.

`src/lib/server/scim-http.ts`: if SCIM maps reasons itself (look for `FEATURE_DISABLED` / `API_KEY_REVOKED` in that file), add `WORKSPACE_SUSPENDED` next to `FEATURE_DISABLED` with status 403 and the SCIM error body it already uses. If it uses `apiKeyAuthErrorResponse`, nothing to do.

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/api-keys.test.ts tests/scim.test.ts` → all pass.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors.
  - Local manual: create an API key, call `curl -H "Authorization: Bearer <id>.<secret>" http://localhost:3000/api/v1/leads` → 200. Set `update "Tenant" set status='SUSPENDED' where id='<tenant>'` → the same call answers 403 `This workspace is suspended`. Set it back to `ACTIVE` → 200.
  - What workspaces notice: nothing while active. When suspended, their integrations and IdP get 403 until reactivated.

---

### Task A4-13: Suspended workspaces — background sweeps skip them, campaigns pause on suspend, reactivation cuts off what is more than 7 days overdue  (fixes: BE-18, part 2)

> **Amended after owner decision 22:** messages are held while suspended; on reactivation, QUEUED messages whose send time (`nextAttemptAt`) is more than 7 days in the past are cancelled (status `CANCELLED`, reason "held over 7 days while suspended") and campaigns paused by the suspension resume.

> **Amended after owner decision 22b:** suspensions of more than 7 days are cut off too: on reactivation the paused campaigns stay PAUSED (audit entry and on-screen note say why; an admin resumes each), and delayed automation steps (`AutomationQueue`) and webhook deliveries (`WebhookOutbox`) more than 7 days overdue are CANCELLED with the reason in run history; needs `Tenant."suspendedAt"` (migration 0160).

**Why:** A suspended workspace's 50K campaign keeps sending on its provider account, and its webhooks and automations keep running, because none of the cross-tenant sweeps look at `Tenant.status`. Each sweep's due-row query now joins `Tenant ... status = 'ACTIVE'`. Suspending also pauses the workspace's running and scheduled campaigns and records the status each had.

On reactivation (owner decision 22, 2026-12-03): the held queue goes out, except messages that would now arrive more than 7 days late, which are cancelled with the reason "held over 7 days while suspended"; and the campaigns the suspension paused go back to `RUNNING` or `SCHEDULED`. Campaigns an admin had paused before the suspension stay paused.

**Suspensions of more than 7 days (owner decision 22b, "cut off after 7 days too").** If the workspace was suspended for more than 7 days, reactivation (1) keeps the campaigns the suspension paused in `PAUSED`, marks them (`launchState.keptPausedAfterSuspension`, `suspendedDays`) so the campaign screen says why, writes an audit entry on each campaign, and leaves the Resume to an admin; and (2) cancels delayed automation steps (`AutomationQueue`, `PENDING`, `runAt` more than 7 days ago) and webhook deliveries (`WebhookOutbox`, `PENDING`, next retry or creation more than 7 days ago) with the reason "held over 7 days while suspended". Each cancelled step also gets a `CANCELLED` row in `AutomationExecution`, which is the automation's run history (`builder-sidebar.tsx:282-305`; A3-6 adds the error line there). `WebhookOutbox` also carries A3-10b's background webhook steps, so they are covered; if A3's overflow queue (decision 16) uses a table of its own, the same rule applies to it (PENDING rows due before the cutoff → `CANCELLED`, same reason). Suspensions of 7 days or less behave as decision 22 says. The length comes from the new `Tenant."suspendedAt"`, set by `changeTenantStatus` on suspend (kept if suspended again) and cleared on reactivation. Rows stay null at deploy; a workspace already suspended then has no start time and is treated as a long suspension when reactivated (the safe side). Run `select id, name from "Tenant" where status = 'SUSPENDED'` before deploying to know which.

There was no way to resume a paused campaign in the screen (the Launch button refuses `PAUSED`), so the Marketing page gains a Resume button; resuming clears the suspension markers.
**How "held over 7 days" is measured: from the message's own `nextAttemptAt`, not from the suspension time.** `nextAttemptAt` is when the message was due to go out, so `now - nextAttemptAt` is exactly how late it would arrive, which is the harm the owner wants to avoid. It also handles a message that only became due part-way through the suspension (a scheduled campaign step, a drip delay): measured from the suspension it would be cancelled for being "held" while it wasn't yet due. It needs no audit-log lookup. (`suspendedAt`, added for decision 22b, only decides whether the suspension was long; it doesn't move the message cutoff.) For a message queued just before the suspension the two measures agree. Retries and fatigue deferrals move `nextAttemptAt` later by minutes to hours, which errs towards sending.

The hook is `setTenantStatusForPlatformAdmin` (`src/lib/server/admin.ts:245-265`). Every reactivation goes through it: `POST /api/platform-admin/tenants/[id]/unsuspend` (`route.ts:29`), and the privileged-action approval for `TENANT_UNSUSPEND` (`src/lib/server/privileged-actions.ts:137-148`). It runs the release **before** `changeTenantStatus`, while the workspace is still `SUSPENDED`, so no sweep can send a stale message in between.

`CommunicationOutbox.status` and `MarketingCampaignRecipient.status` have CHECK constraints without `CANCELLED` (`migrations/0016_communication_connectors.sql:87`, `migrations/0021_marketing_communications.sql:61-62`), so migration 0160 adds it. `AutomationQueue` and `WebhookOutbox` have no status CHECK (`db-bootstrap/base-schema.sql:440-456`, `:2195-2209`; no later migration adds one), and `AutomationQueue` already uses `CANCELLED` (`automations-postgres.ts:1691`, `:1697`); the migration still extends any status CHECK it finds on them. **Migration number:** 0155 is now taken by A3-10b (`a3-automations.md`, the A3-10 amendment) and 0152 by A1-16, so A4-13 uses **0160**; 0156 is left for A3's overflow work if it needs one. `src/lib/display/status.ts:72` already labels `CANCELLED` "Cancelled" for messages.

**Files:**
- Modify: `src/lib/server/communications.ts` — the due-row select in `processCommunicationOutbox` (`:1254-1263`), `queuePendingReportEmailDeliveries` (`:1436-1443`)
- Modify: `src/lib/server/webhook-outbox.ts` — `processWebhookOutbox` (`:212-220`)
- Modify: `src/lib/repositories/automations-postgres.ts` — `processDueAutomationJobsInternal` (`:1662-1676`). **Coordinate:** other Phase A sections may also edit this file; change only this select.
- Modify: `src/lib/server/marketing-communications.ts` — `processDueCampaignLaunches` (`:573-582`)
- Create: `src/lib/server/tenant-suspension.ts` — `pauseCampaignsForSuspension`, `releaseWorkspaceAfterSuspension`
- Create: `migrations/0160_suspension_cutoffs.sql`
- Modify: `src/lib/repositories/auth-admin-postgres.ts` — `changeTenantStatus` (`:741-744`)
- Modify: `src/lib/server/marketing-communications.ts` — `updateMarketingCampaignStatusForTenant` (`:327-354`)
- Modify: `src/components/marketing/campaign-shared.ts` — `Campaign` type (`:7-25`)
- Modify: `src/app/dashboard/marketing/page.tsx` — `updateStatus` (`:154-166`), after `launchCampaign` (`:170`), the campaign actions card (`:396-418`)
- Modify: `src/lib/server/admin.ts` — imports (`:1-7`), `setTenantStatusForPlatformAdmin` (`:245-265`)
- Test (create): `tests/tenant-suspension-sweeps.test.ts`, `tests/tenant-suspension.test.ts`
- Test (modify): `tests/admin-audit-logging.test.ts` (mocks at `:3-30`, imports at `:32-38`, four tests)
- Smoke (modify): `scripts/tenant-suspend-audit-smoke.ts` (header `:1-10`, new checks after `:52`)
- Read, unchanged: `src/app/api/platform-admin/tenants/[id]/unsuspend/route.ts:7-37`, `src/lib/server/privileged-actions.ts:137-148`, `src/lib/server/marketing-communications.ts:21` (`CampaignStatus`), `:316-325` (transitions), `:573-582` (launch sweep), `:113-133` (`campaignStats`), `:137-151` (list returns `launchState`); `db-bootstrap/base-schema.sql:420-456` (`AutomationExecution`, `AutomationQueue`), `:2195-2209` (`WebhookOutbox`); `src/app/dashboard/automations-v2/[id]/builder-sidebar.tsx:282-305` (run history); `src/lib/repositories/automations-postgres.ts:1684-1697` (queue rows already cancelled with `CANCELLED`).

**Interfaces:**
- Sweeps return the same shapes and simply never see rows of a non-ACTIVE workspace. Those rows stay as they are (QUEUED/PENDING) until reactivation (Decision D6).
- New, `src/lib/server/tenant-suspension.ts`:
  - `pauseCampaignsForSuspension(tenantId): Promise<string[]>` — sets that workspace's `RUNNING` / `SCHEDULED` campaigns to `PAUSED`, writing `launchState.pausedBySuspension = true` and `launchState.statusBeforeSuspension` (`launchState` starts as `{}` when it was null); returns their ids.
  - `releaseWorkspaceAfterSuspension(tenantId, { suspendedAt, now? }): Promise<SuspensionRelease>` where `SuspensionRelease = { suspendedDays: number | null; longSuspension: boolean; cancelledMessageCount: number; resumedCampaignIds: string[]; keptPausedCampaignIds: string[]; cancelledAutomationStepCount: number; cancelledWebhookCount: number }`. Always cancels `QUEUED` outbox rows with `nextAttemptAt < now - 7 days` (`status = 'CANCELLED'`, `error = 'held over 7 days while suspended'`) and their `QUEUED` campaign-recipient rows. Suspended 7 days or less: puts campaigns with `pausedBySuspension` back to their earlier status and removes the markers. Longer (or `suspendedAt` null): keeps them `PAUSED` and adds `keptPausedAfterSuspension` + `suspendedDays`; cancels `AutomationQueue` `PENDING` rows with `runAt` before the cutoff (`lastError` = the reason) and records one `CANCELLED` `AutomationExecution` per step (`error` = the reason, `context.queueId`); cancels `WebhookOutbox` `PENDING` rows with `coalesce("nextRetryAt", "createdAt")` before the cutoff (`error` = the reason).
  - `SUSPENSION_HOLD_LIMIT_DAYS = 7`, `HELD_TOO_LONG_REASON = "held over 7 days while suspended"`.
- `setTenantStatusForPlatformAdmin(actor, tenantId, "SUSPENDED", …)` calls `pauseCampaignsForSuspension` after the status change and records `pausedCampaignIds` in the audit metadata. `setTenantStatusForPlatformAdmin(actor, tenantId, "ACTIVE", …)` on a workspace that is currently `SUSPENDED` reads `suspendedAt`, calls `releaseWorkspaceAfterSuspension` **before** the status change, writes one `UPDATE` / `MARKETING_CAMPAIGN` audit entry per campaign kept paused ("Kept paused: the workspace was suspended for N days (more than 7). An admin resumes it."), and records the whole `SuspensionRelease` on the `TENANT_REACTIVATED` entry. On a workspace that is already `ACTIVE` it releases nothing.
- `changeTenantStatus` sets `Tenant."suspendedAt"` on suspend (keeping an earlier start) and clears it on reactivation.
- `updateMarketingCampaignStatusForTenant(…, "RUNNING")` on a `PAUSED` campaign removes the suspension markers from `launchState`. The Marketing page shows a Resume button for any `PAUSED` campaign, and a note on one kept paused after a long suspension.
- Schema (migration 0160): `Tenant."suspendedAt" timestamptz` (null for existing rows); `CommunicationOutbox.status` and `MarketingCampaignRecipient.status` gain `CANCELLED`; any status CHECK on `AutomationQueue` / `WebhookOutbox` gains it too (none today).

- [ ] **Step 1: failing tests.** Create `tests/tenant-suspension-sweeps.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const query = vi.fn(async () => []);
  const queryOne = vi.fn(async () => null);
  const execute = vi.fn(async () => 0);
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (v: unknown) => JSON.stringify(v) };
});
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));

const ACTIVE_JOIN = /join "Tenant" t on t\.id = \w+\."tenantId" and t\.status = 'ACTIVE'/;
const sqlOf = () => db.query.mock.calls.map(([sql]) => String(sql));

describe("cross-tenant sweeps skip suspended workspaces (BE-18)", () => {
  beforeEach(() => db.query.mockClear());

  it("communication outbox and pending report emails", async () => {
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());
    const sweeps = sqlOf().filter((sql) => sql.includes('from "CommunicationOutbox"') || sql.includes('from "ReportEmailDelivery"'));
    expect(sweeps).toHaveLength(2);
    for (const sql of sweeps) expect(sql).toMatch(ACTIVE_JOIN);
  });

  it("webhook outbox", async () => {
    const { processWebhookOutbox } = await import("@/lib/server/webhook-outbox");
    await processWebhookOutbox(10);
    expect(sqlOf().find((sql) => sql.includes('from "WebhookOutbox"'))).toMatch(ACTIVE_JOIN);
  });

  it("campaign launch continuation", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    await processDueCampaignLaunches(5, 1000);
    expect(sqlOf().find((sql) => sql.includes('from "MarketingCampaign"'))).toMatch(ACTIVE_JOIN);
  });
});
```
The automation queue sweep is covered by the grep in Step 5. Importing `automations-postgres` in a unit test pulls in most of the app.

Create `tests/tenant-suspension.test.ts` (owner decisions 22 and 22b):

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);

import { HELD_TOO_LONG_REASON, pauseCampaignsForSuspension, releaseWorkspaceAfterSuspension } from "@/lib/server/tenant-suspension";

const NOW = new Date("2026-12-20T10:00:00.000Z");
const CUTOFF = "2026-12-13T10:00:00.000Z"; // NOW - 7 days
const daysBefore = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const sqlAt = (index: number) => String(db.queryAsSystem.mock.calls[index][0]);
const paramsAt = (index: number) => db.queryAsSystem.mock.calls[index][1];
const allSql = () => db.queryAsSystem.mock.calls.map(([sql]) => String(sql)).join("\n");

describe("a suspended workspace's queue (BE-18, owner decisions 22 and 22b)", () => {
  beforeEach(() => {
    db.queryAsSystem.mockReset();
    db.executeAsSystem.mockReset();
  });

  it("suspending pauses running and scheduled campaigns and remembers each one's status", async () => {
    db.queryAsSystem.mockResolvedValueOnce([{ id: "campaign-1" }, { id: "campaign-2" }]);
    await expect(pauseCampaignsForSuspension("tenant-a")).resolves.toEqual(["campaign-1", "campaign-2"]);
    expect(sqlAt(0)).toContain(`status = 'PAUSED'`);
    expect(sqlAt(0)).toContain(`status in ('RUNNING', 'SCHEDULED')`);
    expect(sqlAt(0)).toContain(`'pausedBySuspension', true, 'statusBeforeSuspension', status`);
    expect(paramsAt(0)).toEqual(["tenant-a"]);
  });

  describe("suspended for 7 days or less", () => {
    it("cancels only messages more than 7 days past their send time, resumes campaigns, and leaves automations and webhooks alone", async () => {
      db.queryAsSystem
        .mockResolvedValueOnce([{ id: "message-1" }, { id: "message-2" }]) // outbox rows cancelled
        .mockResolvedValueOnce([]) // their campaign recipient rows
        .mockResolvedValueOnce([{ id: "campaign-1" }]); // campaigns resumed

      await expect(releaseWorkspaceAfterSuspension("tenant-a", { suspendedAt: daysBefore(3), now: NOW })).resolves.toEqual({
        suspendedDays: 3, longSuspension: false, cancelledMessageCount: 2, resumedCampaignIds: ["campaign-1"],
        keptPausedCampaignIds: [], cancelledAutomationStepCount: 0, cancelledWebhookCount: 0,
      });

      expect(HELD_TOO_LONG_REASON).toBe("held over 7 days while suspended");
      expect(sqlAt(0)).toContain(`set status = 'CANCELLED'`);
      expect(sqlAt(0)).toContain(`status = 'QUEUED' and "nextAttemptAt" < $2`);
      expect(paramsAt(0)).toEqual(["tenant-a", CUTOFF, "held over 7 days while suspended", NOW.toISOString()]);
      expect(sqlAt(1)).toContain(`update "MarketingCampaignRecipient" set status = 'CANCELLED'`);
      expect(paramsAt(1)).toEqual(["tenant-a", ["message-1", "message-2"], NOW.toISOString()]);
      expect(sqlAt(2)).toContain(`("launchState"->>'pausedBySuspension') = 'true'`);
      expect(sqlAt(2)).toContain(`'statusBeforeSuspension' = 'SCHEDULED' then 'SCHEDULED' else 'RUNNING'`);
      expect(allSql()).not.toContain(`"AutomationQueue"`);
      expect(allSql()).not.toContain(`"WebhookOutbox"`);
    });

    it("leaves recipient rows alone when no message was held too long", async () => {
      db.queryAsSystem.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      await releaseWorkspaceAfterSuspension("tenant-a", { suspendedAt: daysBefore(7), now: NOW }); // exactly 7 days is not "more than 7"
      expect(db.queryAsSystem).toHaveBeenCalledTimes(2);
      expect(allSql()).not.toContain('"MarketingCampaignRecipient"');
    });
  });

  describe("suspended for more than 7 days (decision 22b)", () => {
    const longRelease = async (suspendedAt: string | null) => {
      db.queryAsSystem
        .mockResolvedValueOnce([{ id: "message-1" }]) // outbox rows cancelled
        .mockResolvedValueOnce([]) // their campaign recipient rows
        .mockResolvedValueOnce([{ id: "campaign-1" }]) // campaigns kept paused
        .mockResolvedValueOnce([{ id: "queue-1", automationId: "automation-1", entityType: "LEAD", entityId: "lead-1" }]) // delayed steps cancelled
        .mockResolvedValueOnce([]) // run-history rows
        .mockResolvedValueOnce([{ id: "hook-1" }, { id: "hook-2" }]); // webhook deliveries cancelled
      return releaseWorkspaceAfterSuspension("tenant-a", { suspendedAt, now: NOW });
    };

    it("keeps campaigns paused with a note, and cancels long-overdue delayed steps and webhook deliveries with the reason", async () => {
      await expect(longRelease(daysBefore(10))).resolves.toEqual({
        suspendedDays: 10, longSuspension: true, cancelledMessageCount: 1, resumedCampaignIds: [],
        keptPausedCampaignIds: ["campaign-1"], cancelledAutomationStepCount: 1, cancelledWebhookCount: 2,
      });

      // Campaigns: still PAUSED (no status change), marked so the campaign screen can say why.
      expect(sqlAt(2)).not.toMatch(/set status|status =\s*case/);
      expect(sqlAt(2)).toContain(`'keptPausedAfterSuspension', true, 'suspendedDays', $2::int`);
      expect(paramsAt(2)).toEqual(["tenant-a", 10]);

      // Delayed automation steps: PENDING and due more than 7 days ago.
      expect(sqlAt(3)).toContain(`update "AutomationQueue" set status = 'CANCELLED', "lastError" = $3`);
      expect(sqlAt(3)).toContain(`status = 'PENDING' and "runAt" < $2`);
      expect(paramsAt(3)).toEqual(["tenant-a", CUTOFF, "held over 7 days while suspended", NOW.toISOString()]);
      // ...and each shows in the automation's run history as CANCELLED with the reason.
      expect(sqlAt(4)).toContain(`insert into "AutomationExecution"`);
      expect(sqlAt(4)).toContain(`'CANCELLED'`);
      const historyParams = paramsAt(4);
      expect(historyParams[0]).toBe("tenant-a");
      expect(historyParams[2]).toEqual(["automation-1"]);
      expect(historyParams[5]).toEqual(["queue-1"]);
      expect(historyParams[7]).toBe("held over 7 days while suspended");

      // Webhook deliveries: PENDING and due (next retry, or creation if never tried) more than 7 days ago.
      expect(sqlAt(5)).toContain(`update "WebhookOutbox" set status = 'CANCELLED', error = $3`);
      expect(sqlAt(5)).toContain(`status = 'PENDING' and coalesce("nextRetryAt", "createdAt") < $2`);
      expect(paramsAt(5)).toEqual(["tenant-a", CUTOFF, "held over 7 days while suspended", NOW.toISOString()]);
    });

    it("treats an unknown suspension start (suspended before suspendedAt existed) as long", async () => {
      await expect(longRelease(null)).resolves.toMatchObject({ longSuspension: true, suspendedDays: null, keptPausedCampaignIds: ["campaign-1"] });
    });
  });
});
```

In `tests/admin-audit-logging.test.ts`:
- add `changeTenantStatus: vi.fn(),` to `pgAdminMocks` (lines 3-11);
- after the `dbMocks` block (line 26) add
  ```ts
  const RELEASE_NOTHING = {
    suspendedDays: 0, longSuspension: false, cancelledMessageCount: 0, resumedCampaignIds: [] as string[],
    keptPausedCampaignIds: [] as string[], cancelledAutomationStepCount: 0, cancelledWebhookCount: 0,
  };
  const suspensionMocks = vi.hoisted(() => ({
    pauseCampaignsForSuspension: vi.fn(async (): Promise<string[]> => []),
    releaseWorkspaceAfterSuspension: vi.fn(),
  }));
  ```
  and after the three `vi.mock` lines (28-30) add `vi.mock("@/lib/server/tenant-suspension", () => suspensionMocks);`
- add `setTenantStatusForPlatformAdmin` to the import from `@/lib/server/admin` (lines 32-38);
- add, inside the top-level `describe`:

```ts
  describe("suspend and reactivate (BE-18, owner decisions 22 and 22b)", () => {
    beforeEach(() => {
      Object.values(suspensionMocks).forEach((mock) => mock.mockReset());
      suspensionMocks.pauseCampaignsForSuspension.mockResolvedValue([]);
      suspensionMocks.releaseWorkspaceAfterSuspension.mockResolvedValue(RELEASE_NOTHING);
      dbMocks.queryOne.mockReset();
      dbMocks.queryOne.mockResolvedValue(null);
    });

    it("pauses the workspace's running and scheduled campaigns when it is suspended, and records which", async () => {
      suspensionMocks.pauseCampaignsForSuspension.mockResolvedValueOnce(["campaign-1", "campaign-2"]);
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "SUSPENDED", { reason: "Non-payment" });
      expect(suspensionMocks.pauseCampaignsForSuspension).toHaveBeenCalledWith("tenant-a");
      expect(suspensionMocks.releaseWorkspaceAfterSuspension).not.toHaveBeenCalled();
      expect(crmMocks.createAuditLog).toHaveBeenCalledWith(
        { id: "platform-1", tenantId: "tenant-a" }, "TENANT_SUSPENDED", "TENANT", "tenant-a", null, { status: "SUSPENDED" },
        expect.objectContaining({ pausedCampaignIds: ["campaign-1", "campaign-2"] }),
      );
    });

    it("reactivating a suspended workspace releases its queue first, with the suspension start, then turns it on", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ status: "SUSPENDED", suspendedAt: "2026-12-01T00:00:00.000Z" });
      suspensionMocks.releaseWorkspaceAfterSuspension.mockResolvedValueOnce({ ...RELEASE_NOTHING, suspendedDays: 2, cancelledMessageCount: 3, resumedCampaignIds: ["campaign-1"] });
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "ACTIVE");
      expect(suspensionMocks.releaseWorkspaceAfterSuspension).toHaveBeenCalledWith("tenant-a", { suspendedAt: "2026-12-01T00:00:00.000Z" });
      expect(suspensionMocks.releaseWorkspaceAfterSuspension.mock.invocationCallOrder[0])
        .toBeLessThan(pgAdminMocks.changeTenantStatus.mock.invocationCallOrder[0]);
      expect(suspensionMocks.pauseCampaignsForSuspension).not.toHaveBeenCalled();
      expect(crmMocks.createAuditLog).toHaveBeenCalledWith(
        { id: "platform-1", tenantId: "tenant-a" }, "TENANT_REACTIVATED", "TENANT", "tenant-a", null, { status: "ACTIVE" },
        expect.objectContaining({ cancelledMessageCount: 3, resumedCampaignIds: ["campaign-1"], longSuspension: false }),
      );
    });

    it("after a suspension of more than 7 days, each campaign kept paused gets its own audit entry saying why", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ status: "SUSPENDED", suspendedAt: "2026-11-01T00:00:00.000Z" });
      suspensionMocks.releaseWorkspaceAfterSuspension.mockResolvedValueOnce({
        ...RELEASE_NOTHING, suspendedDays: 12, longSuspension: true, keptPausedCampaignIds: ["campaign-7"], cancelledAutomationStepCount: 4, cancelledWebhookCount: 1,
      });
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "ACTIVE");
      expect(crmMocks.createAuditLog).toHaveBeenCalledWith(
        { id: "platform-1", tenantId: "tenant-a" }, "UPDATE", "MARKETING_CAMPAIGN", "campaign-7", null, null,
        { reason: "Kept paused: the workspace was suspended for 12 days (more than 7). An admin resumes it.", suspendedDays: 12 },
      );
      expect(crmMocks.createAuditLog).toHaveBeenCalledWith(
        { id: "platform-1", tenantId: "tenant-a" }, "TENANT_REACTIVATED", "TENANT", "tenant-a", null, { status: "ACTIVE" },
        expect.objectContaining({ longSuspension: true, keptPausedCampaignIds: ["campaign-7"], cancelledAutomationStepCount: 4, cancelledWebhookCount: 1 }),
      );
    });

    it("setting an already active workspace active releases nothing", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ status: "ACTIVE", suspendedAt: null });
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "ACTIVE");
      expect(suspensionMocks.releaseWorkspaceAfterSuspension).not.toHaveBeenCalled();
      expect(pgAdminMocks.changeTenantStatus).toHaveBeenCalledWith("tenant-a", "ACTIVE");
    });
  });
```
(`dbMocks.queryOneAsSystem` is the same mock as `dbMocks.queryOne`, so `mockResolvedValueOnce` on it answers `admin.ts`'s status read.)

- [ ] **Step 2: run and see the failures.**
  `npx vitest run tests/tenant-suspension-sweeps.test.ts tests/tenant-suspension.test.ts tests/admin-audit-logging.test.ts`
  Expected: every sweep test fails the `ACTIVE_JOIN` match; `tenant-suspension.test.ts` and `admin-audit-logging.test.ts` fail to import `@/lib/server/tenant-suspension` (module not found). (After creating an empty module to check the admin tests alone: the pause and release mocks are never called, and no `MARKETING_CAMPAIGN` audit entry is written.)

- [ ] **Step 3: implementation.**

`communications.ts`, `processCommunicationOutbox` due-row select:

```ts
  // BE-18: a suspended workspace's messages stay queued (not sent, not dropped) until it is
  // reactivated.
  const messages = await queryAsSystem<any>(
    `select o.id, o."tenantId", o.channel, o."providerConfigId", o."senderIdentityId", o.recipient, o.subject, o.body, o.payload,
            o.attempts, o."entityType", o."entityId", o."sourceType", o."sourceId"
     from "CommunicationOutbox" o
     join "Tenant" t on t.id = o."tenantId" and t.status = 'ACTIVE'
     where (o.status = 'QUEUED' and o."nextAttemptAt" <= $1)
        or (o.status = 'SENDING' and o."leaseExpiresAt" is not null and o."leaseExpiresAt" <= $1)
     order by o."nextAttemptAt" asc
     limit $2`,
    [now.toISOString(), limit],
  );
```
`queuePendingReportEmailDeliveries`:

```ts
  const deliveries = await query<any>(
    `select d.id, d."tenantId", d."scheduleId", d."reportKey", d.recipients, d.subject, d.body, d.format
     from "ReportEmailDelivery" d
     join "Tenant" t on t.id = d."tenantId" and t.status = 'ACTIVE'
     where d.status = 'PENDING'
     order by d."createdAt" asc
     limit 50`,
  );
```

`webhook-outbox.ts`, `processWebhookOutbox`:

```ts
  const due = await queryAsSystem<{ id: string }>(
    `select w.id from "WebhookOutbox" w
     join "Tenant" t on t.id = w."tenantId" and t.status = 'ACTIVE'
     where (w.status = 'PENDING' and (w."nextRetryAt" is null or w."nextRetryAt" <= $1))
        or (w.status = 'SENDING' and w."leaseExpiresAt" is not null and w."leaseExpiresAt" <= $1)
     order by w."createdAt" asc limit $2`,
    [now, limit],
  );
```

`automations-postgres.ts`, `processDueAutomationJobsInternal`:

```ts
  const tenantClause = input.tenantId ? ' and q."tenantId" = $3' : "";
  if (input.tenantId) values.push(input.tenantId);
  const jobs = await (input.tenantId ? query : queryAsSystem)<any>(
    `select q.id, q."tenantId", q."userId", q."automationId", q."entityType", q."entityId", q.record, q."resumeNodeIds", q.attempts
     from "AutomationQueue" q
     join "Tenant" t on t.id = q."tenantId" and t.status = 'ACTIVE'
     where q.status = 'PENDING' and q."runAt" <= $1${tenantClause}
     order by q."runAt" asc
     limit $2`,
    values,
  );
```
(In the per-tenant branch, `query` runs under RLS. `Tenant` is readable there because `requireCurrentUser`/auth already reads it under the same context. If a local run with `ENFORCE_TENANT_RLS=true` shows the per-tenant branch returning nothing, keep the join only in the `queryAsSystem` branch.)

`marketing-communications.ts`, `processDueCampaignLaunches`:

```ts
  const due = await queryAsSystem<{ id: string; tenantId: string; startedBy: string }>(
    `select c.id, c."tenantId", c."launchState"->>'startedBy' as "startedBy"
     from "MarketingCampaign" c
     join "Tenant" t on t.id = c."tenantId" and t.status = 'ACTIVE'
     where c.status = 'RUNNING' and (c."launchState"->>'done') = 'false'
       and (coalesce(c."launchState"->>'leaseUntil', '') = '' or (c."launchState"->>'leaseUntil')::timestamptz < now())
     order by c."updatedAt" asc
     limit $1`,
    [limit],
  );
```

Create `migrations/0160_suspension_cutoffs.sql`:

```sql
-- A4-13 (owner decisions 22 and 22b, 2026-12-03): when a suspended workspace is reactivated,
--   * queued messages more than 7 days past their send time are cancelled instead of sent late;
--   * after a suspension of more than 7 days, delayed automation steps and webhook deliveries more
--     than 7 days overdue are cancelled too, and paused campaigns stay paused.
-- 1. When the current suspension started (set on suspend, cleared on reactivation). Existing rows
--    stay null; a workspace already suspended at deploy is treated as "suspended for longer than
--    7 days" when it is reactivated (the safe side).
alter table "Tenant" add column if not exists "suspendedAt" timestamptz;

-- 2. CANCELLED must be an allowed status wherever these rows are cancelled. CommunicationOutbox and
--    MarketingCampaignRecipient have inline CHECKs without it (migrations 0016, 0021);
--    AutomationQueue and WebhookOutbox have none today (db-bootstrap/base-schema.sql), but any check
--    a later migration adds is extended the same way. Each status CHECK keeps its values and gains
--    CANCELLED; constraint names are looked up, not assumed.
do $$
declare
  target text;
  c record;
  allowed text[];
begin
  foreach target in array array['CommunicationOutbox', 'MarketingCampaignRecipient', 'AutomationQueue', 'WebhookOutbox'] loop
    for c in
      select con.conname, pg_get_constraintdef(con.oid) as def
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
      join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'public' and rel.relname = target and con.contype = 'c'
        and pg_get_constraintdef(con.oid) like 'CHECK ((status = ANY%'
    loop
      allowed := array(select (regexp_matches(c.def, '''([^'']+)''', 'g'))[1]);
      continue when 'CANCELLED' = any(allowed);
      execute format('alter table public.%I drop constraint %I', target, c.conname);
      execute format('alter table public.%I add constraint %I check (status = any (%L::text[]))', target, c.conname, allowed || 'CANCELLED'::text);
    end loop;
  end loop;
end $$;
```
Run `npm run db:migrate:local` → `Applied 0160_suspension_cutoffs.sql`. Check: `psql "$DIRECT_DATABASE_URL" -c "select conrelid::regclass, pg_get_constraintdef(oid) from pg_constraint where conrelid in ('\"CommunicationOutbox\"'::regclass, '\"MarketingCampaignRecipient\"'::regclass, '\"AutomationQueue\"'::regclass, '\"WebhookOutbox\"'::regclass) and contype = 'c'"` → the outbox and recipient status checks list their old values plus `CANCELLED`; the other two tables have no status check. `\d "Tenant"` shows `suspendedAt | timestamp with time zone`.

`src/lib/repositories/auth-admin-postgres.ts`, `changeTenantStatus` (lines 741-744):
```ts
export async function changeTenantStatus(tenantId: string, status: "ACTIVE" | "SUSPENDED") {
  // "suspendedAt" (owner decision 22b): when the current suspension started. Suspending an already
  // suspended workspace keeps the original start; reactivating clears it.
  const updated = await executeAsSystem(
    `update "Tenant"
     set status = $1::text,
         "suspendedAt" = case when $1::text = 'SUSPENDED' then coalesce("suspendedAt", now()) else null end
     where id = $2`,
    [status, tenantId],
  );
  if (!updated) throw new Error("TENANT_NOT_FOUND");
}
```

Create `src/lib/server/tenant-suspension.ts`:

```ts
import { randomUUID } from "crypto";
import { queryAsSystem } from "@/lib/db/query";

// Owner decisions 22 and 22b (2026-12-03), BE-18. A suspended workspace's queued work is held.
// On reactivation:
//  - always: queued messages more than 7 days past their send time are cancelled instead of
//    going out late (measured from each message's nextAttemptAt, so "how late it would arrive"
//    decides);
//  - suspended 7 days or less: the campaigns the suspension paused resume by themselves;
//  - suspended more than 7 days (or since before suspendedAt was recorded): those campaigns stay
//    PAUSED until an admin resumes each one, and delayed automation steps (AutomationQueue) and
//    webhook deliveries (WebhookOutbox, which also carries A3-10b's background webhook steps)
//    more than 7 days overdue are cancelled, each delayed step with a CANCELLED entry in its
//    automation's run history.
export const SUSPENSION_HOLD_LIMIT_DAYS = 7;
export const HELD_TOO_LONG_REASON = "held over 7 days while suspended";
const DAY_MS = 86_400_000;

export type SuspensionRelease = {
  suspendedDays: number | null;
  longSuspension: boolean;
  cancelledMessageCount: number;
  resumedCampaignIds: string[];
  keptPausedCampaignIds: string[];
  cancelledAutomationStepCount: number;
  cancelledWebhookCount: number;
};

// Suspending stops running and scheduled campaigns and remembers which status each had, so
// reactivation can put it back. Campaigns an admin had already paused aren't touched. In an UPDATE
// every expression reads the old row, so `status` in jsonb_build_object is the status before it.
export async function pauseCampaignsForSuspension(tenantId: string): Promise<string[]> {
  const rows = await queryAsSystem<{ id: string }>(
    `update "MarketingCampaign"
     set "launchState" = coalesce("launchState", '{}'::jsonb) || jsonb_build_object('pausedBySuspension', true, 'statusBeforeSuspension', status),
         status = 'PAUSED',
         "updatedAt" = now()
     where "tenantId" = $1 and status in ('RUNNING', 'SCHEDULED')
     returning id`,
    [tenantId],
  );
  return rows.map((row) => row.id);
}

// Runs while the workspace is still SUSPENDED (setTenantStatusForPlatformAdmin calls it before the
// status change), so no sweep can pick anything up in between.
export async function releaseWorkspaceAfterSuspension(
  tenantId: string,
  input: { suspendedAt: Date | string | null; now?: Date },
): Promise<SuspensionRelease> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const started = input.suspendedAt ? new Date(input.suspendedAt) : null;
  const suspendedDays = started ? Math.floor((now.getTime() - started.getTime()) / DAY_MS) : null;
  const longSuspension = !started || now.getTime() - started.getTime() > SUSPENSION_HOLD_LIMIT_DAYS * DAY_MS;
  const cutoff = new Date(now.getTime() - SUSPENSION_HOLD_LIMIT_DAYS * DAY_MS).toISOString();

  // 1. Messages (always).
  const cancelled = await queryAsSystem<{ id: string }>(
    `update "CommunicationOutbox"
     set status = 'CANCELLED', error = $3, "leaseExpiresAt" = null, "updatedAt" = $4
     where "tenantId" = $1 and status = 'QUEUED' and "nextAttemptAt" < $2
     returning id`,
    [tenantId, cutoff, HELD_TOO_LONG_REASON, nowIso],
  );
  const cancelledIds = cancelled.map((row) => row.id);
  if (cancelledIds.length) {
    await queryAsSystem(
      `update "MarketingCampaignRecipient" set status = 'CANCELLED', "updatedAt" = $3
       where "tenantId" = $1 and "outboxId" = any($2::text[]) and status = 'QUEUED'`,
      [tenantId, cancelledIds, nowIso],
    );
  }

  const release: SuspensionRelease = {
    suspendedDays, longSuspension, cancelledMessageCount: cancelledIds.length, resumedCampaignIds: [],
    keptPausedCampaignIds: [], cancelledAutomationStepCount: 0, cancelledWebhookCount: 0,
  };

  if (!longSuspension) {
    // 2a. Short suspension: campaigns the suspension paused go back to what they were; a running
    // launch carries on (processDueCampaignLaunches picks it up once the workspace is ACTIVE).
    const resumed = await queryAsSystem<{ id: string }>(
      `update "MarketingCampaign"
       set status = case when "launchState"->>'statusBeforeSuspension' = 'SCHEDULED' then 'SCHEDULED' else 'RUNNING' end,
           "launchState" = nullif("launchState" - 'pausedBySuspension' - 'statusBeforeSuspension', '{}'::jsonb),
           "updatedAt" = now()
       where "tenantId" = $1 and status = 'PAUSED' and ("launchState"->>'pausedBySuspension') = 'true'
       returning id`,
      [tenantId],
    );
    release.resumedCampaignIds = resumed.map((row) => row.id);
    return release;
  }

  // 2b. Long suspension: campaigns stay PAUSED; the marker lets the campaign screen say why, and
  // Resume (updateMarketingCampaignStatusForTenant) removes it.
  const kept = await queryAsSystem<{ id: string }>(
    `update "MarketingCampaign"
     set "launchState" = "launchState" || jsonb_build_object('keptPausedAfterSuspension', true, 'suspendedDays', $2::int),
         "updatedAt" = now()
     where "tenantId" = $1 and status = 'PAUSED' and ("launchState"->>'pausedBySuspension') = 'true'
     returning id`,
    [tenantId, suspendedDays],
  );
  release.keptPausedCampaignIds = kept.map((row) => row.id);

  // 3. Delayed automation steps more than 7 days overdue. (If A3's overflow queue, decision 16,
  // stores its rows in AutomationQueue as PENDING, this covers them; a separate table gets the
  // same rule: PENDING rows due before the cutoff become CANCELLED with HELD_TOO_LONG_REASON.)
  const steps = await queryAsSystem<{ id: string; automationId: string; entityType: string; entityId: string }>(
    `update "AutomationQueue" set status = 'CANCELLED', "lastError" = $3, "updatedAt" = $4
     where "tenantId" = $1 and status = 'PENDING' and "runAt" < $2
     returning id, "automationId", "entityType", "entityId"`,
    [tenantId, cutoff, HELD_TOO_LONG_REASON, nowIso],
  );
  release.cancelledAutomationStepCount = steps.length;
  if (steps.length) {
    // One CANCELLED run per step, so the automation's run history says what happened and why (the
    // error line comes from A3-6's describeAutomationRunError, which shows plain text as is).
    await queryAsSystem(
      `insert into "AutomationExecution"
         (id, "tenantId", "automationId", status, "entityType", "entityId", context, "startedAt", "completedAt", error)
       select v.id, $1, v."automationId", 'CANCELLED', v."entityType", v."entityId",
              jsonb_build_object('queueId', v."queueId", 'reason', 'TENANT_SUSPENDED_OVER_7_DAYS'), $7::timestamptz, $7::timestamptz, $8
       from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) as v(id, "automationId", "entityType", "entityId", "queueId")`,
      [
        tenantId,
        steps.map(() => randomUUID()),
        steps.map((step) => step.automationId),
        steps.map((step) => step.entityType),
        steps.map((step) => step.entityId),
        steps.map((step) => step.id),
        nowIso,
        HELD_TOO_LONG_REASON,
      ],
    );
  }

  // 4. Webhook deliveries more than 7 days overdue (due = next retry, or creation if never tried).
  const hooks = await queryAsSystem<{ id: string }>(
    `update "WebhookOutbox" set status = 'CANCELLED', error = $3, "updatedAt" = $4
     where "tenantId" = $1 and status = 'PENDING' and coalesce("nextRetryAt", "createdAt") < $2
     returning id`,
    [tenantId, cutoff, HELD_TOO_LONG_REASON, nowIso],
  );
  release.cancelledWebhookCount = hooks.length;
  return release;
}
```
The test's parameter indexes for the run-history insert follow this array: `[0]` tenant, `[2]` automation ids, `[5]` queue ids, `[7]` reason.

`admin.ts`:
- imports (lines 1-7): add `import { pauseCampaignsForSuspension, releaseWorkspaceAfterSuspension, type SuspensionRelease } from "@/lib/server/tenant-suspension";` (`queryOneAsSystem` is already imported at line 6).
- `setTenantStatusForPlatformAdmin` (lines 245-265) becomes:

```ts
export async function setTenantStatusForPlatformAdmin(
  actor: { id: string },
  tenantId: string,
  status: "ACTIVE" | "SUSPENDED",
  input: { reason?: string | null; requestId?: string; approvedBy?: string | null } = {},
) {
  const reason = String(input.reason ?? "").trim().slice(0, 1000);
  if (status === "SUSPENDED" && !reason) throw new Error("SUSPEND_REASON_REQUIRED");
  // Owner decisions 22/22b: reactivating a suspended workspace first releases its held queue
  // (cancels what is more than 7 days overdue; resumes or keeps paused its campaigns depending on
  // how long it was suspended) -- while it is still suspended, so no sweep sends anything in
  // between -- and only then turns it back on.
  let released: SuspensionRelease | null = null;
  if (status === "ACTIVE") {
    const current = await queryOneAsSystem<{ status: string; suspendedAt: string | Date | null }>(
      'select status, "suspendedAt" from "Tenant" where id = $1',
      [tenantId],
    );
    if (current?.status === "SUSPENDED") released = await releaseWorkspaceAfterSuspension(tenantId, { suspendedAt: current.suspendedAt ?? null });
  }
  await pgAdmin.changeTenantStatus(tenantId, status);
  // BE-18: suspending stops the workspace's campaigns too (the outbox sweep already skips it).
  const pausedCampaignIds = status === "SUSPENDED" ? await pauseCampaignsForSuspension(tenantId) : [];
  const auditActor = { id: actor.id, tenantId };
  // Decision 22b: each campaign kept paused says why in its own history.
  for (const campaignId of released?.keptPausedCampaignIds ?? []) {
    const days = released?.suspendedDays;
    await createAuditLog(auditActor, "UPDATE", "MARKETING_CAMPAIGN", campaignId, null, null, {
      reason: `Kept paused: the workspace was suspended for ${days === null || days === undefined ? "an unknown time" : `${days} days`} (more than 7). An admin resumes it.`,
      suspendedDays: days ?? null,
    });
  }
  // Attributed to the workspace (not the platform admin's own, usually-null tenant) so it shows
  // in that workspace's audit log, as impersonation does.
  await createAuditLog(
    auditActor,
    status === "SUSPENDED" ? "TENANT_SUSPENDED" : "TENANT_REACTIVATED",
    "TENANT",
    tenantId,
    null,
    { status },
    {
      platformAdminUserId: actor.id,
      reason: reason || null,
      ...(input.requestId ? { requestId: input.requestId, approvedBy: input.approvedBy ?? null } : {}),
      ...(pausedCampaignIds.length ? { pausedCampaignIds } : {}),
      ...(released ?? {}),
    },
  );
}
```
An unknown workspace reads `null`, releases nothing, and `changeTenantStatus` still throws `TENANT_NOT_FOUND`, as `tenant-suspend-audit-smoke.ts:54` expects.

`src/lib/server/marketing-communications.ts`, `updateMarketingCampaignStatusForTenant` (lines 327-354): after the `if (status === "APPROVED") { … }` block, add
```ts
  // Resuming (PAUSED -> RUNNING) clears the suspension markers (decision 22b), so the campaign
  // screen stops showing "kept paused" and a later suspension starts clean.
  if (before.status === "PAUSED" && status === "RUNNING") {
    updates.push(`"launchState" = nullif(coalesce("launchState", '{}'::jsonb) - 'pausedBySuspension' - 'statusBeforeSuspension' - 'keptPausedAfterSuspension' - 'suspendedDays', '{}'::jsonb)`);
  }
```
`PAUSED → RUNNING` is already an allowed transition (`:322`). A campaign that was `SCHEDULED` and never started has no `launchState.startedAt` after this; the screen below launches it after resuming.

`src/components/marketing/campaign-shared.ts`, `Campaign` (lines 7-25): add
```ts
    launchState?: { startedAt?: string; done?: boolean; keptPausedAfterSuspension?: boolean; suspendedDays?: number | null } | null;
```
(the list API already returns `launchState`: `CAMPAIGN_COLUMNS`, `marketing-communications.ts:57-60`, `listMarketingCampaignsForTenant` `:137-151`).

`src/app/dashboard/marketing/page.tsx`:
- `updateStatus` (lines 154-166): return whether it worked — `return true;` after `fetchAll();`, and `return false;` after the error toast; signature `async (status: string): Promise<boolean>`.
- after `launchCampaign` add
  ```tsx
      // A paused campaign carries on from where it stopped; one that was scheduled and never
      // started is launched (with the usual audience-count confirmation).
      const resumeCampaign = async () => {
          if (!selected) return;
          const neverStarted = !selected.launchState?.startedAt;
          if (!(await updateStatus("RUNNING"))) return;
          if (neverStarted) await launchCampaign();
      };
  ```
- in the "Launch workflow" box (lines 404-418), after the Pause button:
  ```tsx
                                      {selected?.status === "PAUSED" ? (
                                          <Button disabled={loading || loadError} variant="outline" onClick={resumeCampaign}>
                                              <Play className="size-4" />
                                              Resume
                                          </Button>
                                      ) : null}
  ```
- first child of `<CardContent className="grid gap-3 md:grid-cols-2">` (line 396):
  ```tsx
                              {selected?.status === "PAUSED" && selected.launchState?.keptPausedAfterSuspension ? (
                                  <p role="status" className="rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground md:col-span-2">
                                      Paused because this workspace was suspended for {selected.launchState.suspendedDays ? `${selected.launchState.suspendedDays} days` : "more than 7 days"}. Check it's still right to send, then press Resume.
                                  </p>
                              ) : null}
  ```

- [ ] **Step 4: run and see them pass.**
  `npx vitest run tests/tenant-suspension-sweeps.test.ts tests/tenant-suspension.test.ts tests/admin-audit-logging.test.ts tests/communications*.test.ts tests/webhook*.test.ts tests/marketing*.test.ts tests/automation*.test.ts`
  Expected: all pass. If an existing webhook-outbox or automation test asserts the old SQL text exactly, update only that assertion to the aliased form.

- [ ] **Step 5: Verify.**
  - `npx tsc --noEmit -p .` → exit 0. `npm run lint:crm` → no errors. `npm run test` → all pass.
  - `/usr/bin/grep -c "t.status = 'ACTIVE'" src/lib/server/communications.ts src/lib/server/webhook-outbox.ts src/lib/repositories/automations-postgres.ts src/lib/server/marketing-communications.ts` → `2`, `1`, `1`, `1`.
  - `npm run db:migrate:local` → `Applied 0160_suspension_cutoffs.sql`; running it again → `Skipped 0160_suspension_cutoffs.sql`.
  - `/usr/bin/grep -rn "setTenantStatusForPlatformAdmin\|changeTenantStatus(" src` → the suspend and unsuspend routes, `privileged-actions.ts` and `admin.ts` only (`admin.ts`'s exported `changeTenantStatus` wrapper at `:238-240` has no callers; if one appears, it must go through `setTenantStatusForPlatformAdmin`).

- [ ] **Step 6: real-DB check (local).** Extend `scripts/tenant-suspend-audit-smoke.ts`.
  - Header (lines 1-10): add the bullets
    ` *   - owner decision 22: suspending pauses a running campaign and records when it started; reactivating cancels a message held more than 7 days past its send time (with the reason) and its recipient row, keeps a newer one queued, and resumes the campaign;`
    ` *   - owner decision 22b: after a suspension of more than 7 days the campaign stays paused (with an audit entry saying why), delayed automation steps and webhook deliveries more than 7 days overdue are cancelled (the step shows in run history), newer ones stay; Resume clears the markers.`
  - Imports (line 15): add `import { updateMarketingCampaignStatusForTenant } from "../src/lib/server/marketing-communications";`
  - After line 52 (the `TENANT_REACTIVATED` check), before the unknown-workspace check, add:

```ts
    const campaignId = randomUUID();
    await q(
      `insert into "MarketingCampaign" (id, "tenantId", name, channel, status, "launchState", "updatedAt") values ($1, $2, 'Smoke campaign', 'EMAIL', 'RUNNING', $3, now())`,
      [campaignId, tenantId, { startedBy: actorId, startedAt: new Date().toISOString(), total: 10, queued: 2, afterId: null, done: false, leaseUntil: null }],
    );
    const campaign = async () => (await q(`select status, "launchState" from "MarketingCampaign" where id = $1`, [campaignId])).rows[0];
    const suspendedAt = async () => (await q(`select "suspendedAt" from "Tenant" where id = $1`, [tenantId])).rows[0].suspendedAt;

    // Decision 22: a short suspension.
    await setTenantStatusForPlatformAdmin(actor, tenantId, "SUSPENDED", { reason: "Unpaid again" });
    check((await suspendedAt()) !== null, "suspending records when the suspension started");
    const paused = await campaign();
    check(paused.status === "PAUSED" && paused.launchState.statusBeforeSuspension === "RUNNING", "suspending pauses a running campaign and remembers it was running");

    const held = async (daysPastDue: number) => {
      const id = randomUUID();
      await q(
        `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, status, "nextAttemptAt", "createdAt", "updatedAt")
         values ($1, $2, 'EMAIL', 'held@smoke.invalid', 'held', 'QUEUED', now() - make_interval(days => $3::int), now(), now())`,
        [id, tenantId, daysPastDue],
      );
      await q(
        `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "outboxId", "updatedAt")
         values ($1, $2, $3, 'LEAD', $4, 'held@smoke.invalid', 'QUEUED', $5, now())`,
        [randomUUID(), tenantId, campaignId, randomUUID(), id],
      );
      return id;
    };
    const stale = await held(8);
    const recent = await held(2);
    await setTenantStatusForPlatformAdmin(actor, tenantId, "ACTIVE", {});
    check((await suspendedAt()) === null, "reactivating clears the suspension start");
    const outbox = async (id: string) => (await q(`select status, error from "CommunicationOutbox" where id = $1`, [id])).rows[0];
    const recipient = async (id: string) => (await q(`select status from "MarketingCampaignRecipient" where "outboxId" = $1`, [id])).rows[0].status;
    const staleRow = await outbox(stale);
    check(staleRow.status === "CANCELLED" && staleRow.error === "held over 7 days while suspended", "a message 8 days past its send time is cancelled, with the reason");
    check((await recipient(stale)) === "CANCELLED", "and so is its campaign recipient row");
    check((await outbox(recent)).status === "QUEUED" && (await recipient(recent)) === "QUEUED", "a message 2 days past its send time stays queued and goes out");
    const resumed = await campaign();
    check(resumed.status === "RUNNING" && resumed.launchState.pausedBySuspension === undefined && resumed.launchState.done === false, "after a short suspension the campaign carries on where it stopped");
    const lastReactivation = (await audit("TENANT_REACTIVATED")).at(-1);
    check(lastReactivation?.diff?.cancelledMessageCount === 1 && lastReactivation?.diff?.longSuspension === false, "the reactivation's audit entry says what was cancelled");

    // Decision 22b: a suspension of more than 7 days.
    await setTenantStatusForPlatformAdmin(actor, tenantId, "SUSPENDED", { reason: "Long suspension" });
    await q(`update "Tenant" set "suspendedAt" = now() - interval '10 days' where id = $1`, [tenantId]);
    const automationId = randomUUID();
    await q(
      `insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "updatedAt") values ($1, $2, 'Smoke automation', $3, $4, true, 1, now())`,
      [automationId, tenantId, { type: "MANUAL" }, { nodes: [], edges: [] }],
    );
    const delayedStep = async (daysOverdue: number) => {
      const id = randomUUID();
      await q(
        `insert into "AutomationQueue" (id, "tenantId", "automationId", "entityType", "entityId", record, "resumeNodeIds", status, "runAt", "updatedAt")
         values ($1, $2, $3, 'LEAD', $4, '{}', '[]', 'PENDING', now() - make_interval(days => $5::int), now())`,
        [id, tenantId, automationId, randomUUID(), daysOverdue],
      );
      return id;
    };
    const delivery = async (daysOverdue: number) => {
      const id = randomUUID();
      await q(
        `insert into "WebhookOutbox" (id, "tenantId", "eventType", payload, status, "nextRetryAt", "updatedAt")
         values ($1, $2, 'LEAD_CREATED', '{}', 'PENDING', now() - make_interval(days => $3::int), now())`,
        [id, tenantId, daysOverdue],
      );
      return id;
    };
    const oldStep = await delayedStep(9);
    const newStep = await delayedStep(1);
    const oldHook = await delivery(9);
    const newHook = await delivery(1);
    await setTenantStatusForPlatformAdmin(actor, tenantId, "ACTIVE", {});

    const kept = await campaign();
    check(kept.status === "PAUSED" && kept.launchState.keptPausedAfterSuspension === true && kept.launchState.suspendedDays === 10, "after a long suspension the campaign stays paused, marked with why");
    const campaignAudit = (await q(`select diff from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE'`, [tenantId, campaignId])).rows;
    check(campaignAudit.some((row) => String(row.diff?.reason ?? "").startsWith("Kept paused: the workspace was suspended for 10 days")), "and its audit history says so");
    const step = async (id: string) => (await q(`select status, "lastError" from "AutomationQueue" where id = $1`, [id])).rows[0];
    check((await step(oldStep)).status === "CANCELLED" && (await step(oldStep)).lastError === "held over 7 days while suspended", "a delayed step 9 days overdue is cancelled, with the reason");
    check((await step(newStep)).status === "PENDING", "a delayed step 1 day overdue still runs");
    const history = (await q(`select status, error, context from "AutomationExecution" where "tenantId" = $1 and "automationId" = $2`, [tenantId, automationId])).rows;
    check(history.length === 1 && history[0].status === "CANCELLED" && history[0].error === "held over 7 days while suspended" && history[0].context?.queueId === oldStep, "the cancelled step shows in the automation's run history");
    const hook = async (id: string) => (await q(`select status, error from "WebhookOutbox" where id = $1`, [id])).rows[0];
    check((await hook(oldHook)).status === "CANCELLED" && (await hook(oldHook)).error === "held over 7 days while suspended", "a webhook delivery 9 days overdue is cancelled, with the reason");
    check((await hook(newHook)).status === "PENDING", "a webhook delivery 1 day overdue is still sent");

    await updateMarketingCampaignStatusForTenant({ id: actorId, tenantId, isTenantAdmin: true } as any, campaignId, "RUNNING");
    const afterResume = await campaign();
    check(afterResume.status === "RUNNING" && afterResume.launchState.keptPausedAfterSuspension === undefined && afterResume.launchState.done === false, "an admin's Resume carries on and clears the markers");
```
  (The cleanup in `finally` already deletes every `tenantId` table's rows for the temporary workspace. `audit()` has no `order by`; if `.at(-1)` is ever not the latest entry, add `order by "createdAt"` to it. `updateMarketingCampaignStatusForTenant` needs the Marketing module on: a smoke workspace with no entitlement rows has it on; if A5-9's defaults change that, insert an `ENABLED` entitlement row for `MARKETING` first.)

  Run `npx tsx scripts/tenant-suspend-audit-smoke.ts`. Expected before Step 3: it fails at "suspending records when the suspension started" (no `suspendedAt` column). After Step 3 and migration 0160: `tenant-suspend-audit-smoke: 23 checks passed`.

  Manual sweep check (worker stopped), as before: suspend a test workspace, insert one outbox row due a minute ago, run `npx tsx -e "import('./src/lib/server/communications').then(m => m.processCommunicationOutbox(50)).then(r => console.log(JSON.stringify(r)))"` → the row is not processed and stays `QUEUED`. Reactivate through `setTenantStatusForPlatformAdmin` (or the platform-admin screen) and run the tick again → the row is claimed (it fails with `COMMUNICATION_PROVIDER_NOT_CONFIGURED` unless a connector exists; that's fine). Delete the test row afterwards. In the browser, a campaign kept paused after a long suspension shows the yellow note and a Resume button on Marketing › Campaigns.
  - What workspaces notice: none while active. On suspension their sending, webhooks, automations and campaign launches stop, and campaigns show "Paused". On reactivation after 7 days or less, the campaigns carry on by themselves; messages more than 7 days past their send time show "Cancelled" (reason "held over 7 days while suspended") and never go out; the rest go out within a minute. After more than 7 days, campaigns stay paused with a note and need Resume, and delayed automation steps and webhook deliveries more than 7 days overdue are cancelled too (the automation's run history shows each as CANCELLED with the reason).

---

## Decisions needed from the owner

**D1. The old provider webhook URL (SEC-7).** A4-6 makes `/api/communications/webhooks/<channel>?tenantId=…&secret=…` answer 410 immediately.
- A (recommended): retire it now. There are 2–3 launch customers, and the global secret had to be pasted per provider by hand, so it is very likely unused. Before deploying, check the VPS access log for `POST /api/communications/webhooks/` (e.g. `docker compose logs caddy | grep "/api/communications/webhooks/" | tail`). If nothing shows up, nobody is affected.
- B: keep the old URL working for 2 weeks while customers move over. This keeps the cross-workspace injection hole open for those 2 weeks.

**D2. Which emails get the unsubscribe footer and header (LEGAL-4).**
- A (recommended): campaigns (`MARKETING_CAMPAIGN`) and automations/journeys (`AUTOMATION`). This is the same set the fatigue rules already treat as marketing. Downside: an automation that sends a transactional email (e.g. "we received your application") also gets the footer.
- B: campaigns only. Journeys then send nurture mail without an unsubscribe link, which doesn't meet Gmail/Yahoo bulk-sender rules or DPDP s.6(4).
- A later improvement either way: a per-automation-step "transactional" switch (phase B/C).

**D3. Calling quiet hours by default (LEGAL-3).**
- A (recommended): on by default, 21:00–09:00 in the workspace's time zone, for workspaces that never saved the setting (A4-8 does this and turns the switch on in the settings form for new setups). Workspaces that explicitly turned it off stay off.
- B: off by default, as today (only the time-zone fix).

**D4. The list-view "Send message" and the approval setting (AI-2).**
- A (recommended, as planned in A4-10): messages go only to the record's own email/phone, for everyone including admins. When "Require a second admin's approval" is on, non-admins' typed messages go to the approval queue like AI drafts. The setting is renamed "…for one-off messages".
- B: keep the approval setting AI-only, and block typed messages by non-admins entirely while it is on.
- C: let tenant admins message any address from this endpoint.

**D5. AI cost for models not in the price list (AI-1).**
- A (recommended for launch): use a deliberately high $5/$25 per 1M tokens and show "estimated" on the usage page. Caps then trigger early for cheap models (e.g. Groq Llama) rather than never. Also confirm the per-user limits: 20 requests/minute and 200 per 24 hours.
- B (phase B): admins enter input/output prices when they save a model. This needs a migration and a settings UI.

**D6. What happens to a suspended workspace's queued messages (BE-18). Answered 2026-12-03 (owner decision 22).**
> **Amended after owner decision 22:** held, and sent on reactivation; messages held over 7 days are cancelled on reactivation (status `CANCELLED`, reason "held over 7 days while suspended", measured from each message's `nextAttemptAt`); campaigns paused by the suspension resume by themselves. A4-13 implements this.
> **Amended after owner decision 22b:** "cut off after 7 days too": after a suspension of more than 7 days, campaigns stay paused (an admin resumes each; audit entry and on-screen note say why) and delayed automation steps and webhook deliveries more than 7 days overdue are cancelled with the reason in run history. Measured with the new `Tenant."suspendedAt"` (migration 0160).

**D7. SMTP without TLS (SEC-3).** A4-3 always requires TLS (STARTTLS, or implicit TLS on 465) and only ports 25/465/587/2525 on public hosts.
- A (recommended): no exception. Every mainstream provider (Gmail, Office 365, SES, Zoho, Zepto) supports it.
- B: a per-connector "allow unencrypted" switch for a school's own legacy relay. This puts the password back in clear text, so it is not advised.

## Risks / notes for the executor

- **Order and shared code.** A4-1, A4-3, A4-4 and A4-5 all edit `processCommunicationOutbox` / `sendMessage` in `communications.ts`. Do them in order and re-read the function before each one. Several existing tests in `tests/communications.test.ts` depend on the exact order of `queryOne` calls. A4-1 lists the mock edits; if a later task adds a `queryOne` call in the send path, those mocks need the same kind of edit. `automations-postgres.ts` is probably also edited by other Phase A sections (A4-13 touches only the `AutomationQueue` select).
- **Exact lease equality (A4-1).** The guard `"leaseExpiresAt" = $n::timestamptz` works because the lease is written from a JS ISO string (millisecond precision). Don't change the claim to set the lease with SQL `now()` (microseconds) unless the guard changes too (e.g. to a lease token column).
- **RLS in the worker (existing gap, not fixed here).** The per-message outbox updates, the provider lookup and `getTenantTimeZone` use `query`/`queryOne`, which follow ambient tenant context. With `ENFORCE_TENANT_RLS=true` (off in `deploy/vps/.env.example`) the worker would claim nothing, and time-zone lookups would fall back to `Asia/Kolkata`. Leave it off until the WP07 follow-up converts these to `*AsSystem`. The new webhook path (A4-5) runs its writes inside `runWithTenantContext` for the connector's workspace.
- **Path tokens in logs (A4-6).** The webhook token is part of the URL, so it appears in Caddy access logs. Either drop the path for `/api/communications/webhooks/provider/*` in the Caddy log format, or accept it (logs stay on the VPS, and "New URL" rotates a leaked token). Provider-native signatures (Meta `X-Hub-Signature-256`, Twilio `X-Twilio-Signature`) come with the BSP work in phase C.
- **One-click unsubscribe needs a correct `APP_URL`** (public https) and mail that passes DKIM/SPF for the From domain. The second is the workspace's SMTP provider setup, not ours.
- **Migration 0159 deletes duplicate campaign recipient rows** and stops their unsent messages. Run the read-only count in A4-7 Step 1 on production first and tell the owner the number. Campaign stats for affected campaigns drop by that amount (they were double-counted).
- **SMTP pools (A4-3)** live in the worker process: at most 2 connections per connector, rebuilt on connector edit or after 10 minutes. With 2–3 workspaces this is negligible. If many connectors appear, add an idle sweep.
- **nodemailer version.** LEGAL-4 asks for ≥ 10.6.3. A4-3 Step 0 bumps it via `npm run lockfile:update`. Skip it if another section already did.
- **Masked fields (A4-9/A4-10).** The recipient check uses the same field-masked reads as the record page, so a role that can't see a lead's email/phone can't message it from the AI panel or "Send message". Mention this to the owner as intended behaviour.
- **AI limits** depend on Redis (present in production). Without `REDIS_URL` nothing is limited (local dev). If Redis is down, counting falls back to per process. Concurrent requests can still overshoot a spend cap by a few calls (no reservation); the per-user limits bound this.
- **Quiet hours also gate voice-bot dials** (`voice-bot-calls.ts:279`). Voice bots are off at launch, so nothing changes there now, but the default-on choice (D3) applies to them too.
- **Suspension longer than 7 days (A4-13, decisions 22 and 22b).** Covered: queued messages, delayed automation steps (`AutomationQueue`) and webhook deliveries (`WebhookOutbox`, including A3-10b's background steps). A delayed step due 1–7 days ago still runs and may queue a message then; that is within the owner's 7-day rule. Workspaces already suspended on the deploy day have no `suspendedAt` and are treated as long suspensions. If A3's overflow queue (decision 16) ends up in its own table, add the same cut-off to `releaseWorkspaceAfterSuspension` (one `update … set status = 'CANCELLED'` like the two above).
- **Migration 0160 (A4-13)** adds `Tenant."suspendedAt"` and widens the status CHECK constraints by looking them up in `pg_constraint` (their names came from inline column checks and may differ between bootstrapped and migrated databases), keeping every existing value. It only adds a nullable column and widens allowed values, so rollback needs nothing; old code never writes `CANCELLED` or reads `suspendedAt`. The main plan's migration list should record 0160 as A4's (0155 is A3-10b's, 0152 is A1-16's).
- **Out of scope here (phase C):** SMS DLT templates and headers, NCPR/DND scrubbing, WhatsApp BSP specifics, provider-native webhook signatures, HTML email bodies, per-step "transactional" flags for automations.
