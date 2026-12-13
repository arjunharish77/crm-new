# T18 report: real-database smoke for the custom phone connector

Status: DONE

## File created (under /Users/arjunh/Documents/crm/crm)
- scripts/telephony-custom-connector-smoke.ts (the only file created; no product code edited)

## What the smoke checks (26 checks)
It sets up a temporary tenant with TELEPHONY on, an admin role/user, a rep on team "Admissions", a lead owner, a "Front desk" queue team with two members, and the leads Asha (+919876543210, owner = owner user) and Ravi (+919123456780, owner = rep). It saves the custom connector through the real `saveTelephonySettingsForTenant`, using the brief's exact values plus `callingQuietHours: { enabled: false }`. It then checks:
1. The call-update token is 64 hex characters.
2. Click-to-call (`buildClickToCallPayloadForTenant` as the rep) succeeds and returns callLogId.
   - The request went through the transport seam, as a form POST to the dialler URL.
   - `refid` is the call log id.
   - `ext=201`, `exenumber=9000000001` and `custnumber=9123456780`.
   - `cli=8045000001` (the team caller ID).
   - `refurl` is the secret call-update URL.
   - The row stores `providerCallId` MC-1, `fromNumber` +918045000001, status `dialing` and Ravi's lead.
3. A JSON update that echoes the CRM call id gets a 200 with the same callLogId. `answer` maps to `completed`, `00:01:35` becomes 95 s, and there is still one outbound row.
4. A second call is matched by the dialler's call id through a form post, and `BUSY` maps to `busy`. There are 2 outbound rows in total, so no extra rows.
5. A GET update with a query string gets a 200. An inbound call from 09876543210 is linked to Asha, `NoAnswer` maps to `no-answer`, and the popup goes only to Asha's owner (routedBy `lead-owner`).
6. An unknown caller is logged with no lead, and the popup goes to both queue team members (`queue-team`). After `defaultCallQueueTeamId` is removed from the config, the popup goes to the admin (`admins`).
7. A call to the Admissions number 8045000002 pops up for the rep (`team-number`).
8. A wrong token gets a 404, and the call log count is unchanged.
9. Asha's call activity has `createdSource.kind = TELEPHONY` and a label containing "Smoke dialler".

Cleanup runs in `finally`:
- It resets the transport, the DNS stub and APP_URL.
- It deletes the tenant's rows using the same multi-pass delete as the template smokes (every table with a `tenantId` column, 8 passes), then deletes the Tenant row.

I checked that cleanup also works when the smoke fails. A forced failure (`ENFORCE_TENANT_RLS=true`, which fails at settings save after setup) left 0 "Custom connector smoke" tenants.

## Runs
```
run 1: telephony-custom-connector-smoke: 26 checks passed
run 2: telephony-custom-connector-smoke: 26 checks passed
leftover tenants after both runs: 0
```

## Gate
- Smokes, one at a time:
  - plivo: 17 checks passed
  - voice-bot-calls: 46 checks passed
  - call-queue-access: 12 checks passed
  - secrets-at-rest: 20 checks passed
- `npx tsc --noEmit -p . --incremental false`: clean.
- `npx eslint scripts/telephony-custom-connector-smoke.ts`: clean.
- `npm run lint:crm`: clean.
- Full `npx vitest run`: 356 files, 4279 tests, all passing. There were no failures, including the phone-system-ui and telephony-draft tests.

## Where the brief differed from the code, and what I decided
1. **Save does a real DNS lookup.** `prepareTelephonySettings` runs `assertSafeOutboundUrl` on the click-to-call host. That host, `dialer.smoke.example`, does not resolve (ENOTFOUND), so the brief's skeleton would fail at save with `TELEPHONY_URL_UNSAFE`. The product is right to check this at save. The smoke therefore swaps `require("node:dns/promises").lookup`, and only for `*.smoke.example`, to return a public address (93.184.215.14). The real SSRF guard still runs, the smoke never needs the internet, and the lookup is restored in `finally`.
2. **Popup recipients query.** The brief used `string_agg`. I read the rows and sort them in JS instead, so the result can't depend on database collation. The check also covers `data->>'routedBy'`, the reason the product records.
3. **Setup details the skeleton left out:**
   - a `TenantModuleEntitlement` TELEPHONY ENABLED row, as in plivo-smoke;
   - a TenantConfig with country IN and timezone Asia/Kolkata;
   - lead, opportunity and activity ObjectDefinitions, which are needed to create activities.

   The admin user is created first, because inbound updates with no mapped agent are attributed to the oldest user.
4. **Cleanup** uses the template smokes' multi-pass delete for every table with a `tenantId` column, instead of the brief's hand-written FK list. It covers every table the pipeline writes to, including AuditLog, queue and automation rows.
5. **Extra assertions beyond the skeleton:**
   - the method, URL and content type of the dialler request;
   - `custnumber`;
   - the lead on the outbound row;
   - the callLogId in the 200 answer;
   - the outbound row count after the form update;
   - the routing reasons;
   - the unknown caller has no lead.

   The GET request uses the real path instead of `/x`; the route reads only the query string either way.

Everything else matched the code:
- export names, the GET/POST handlers and their `params` Promise shape;
- settings keys, the field map and the status mapping;
- column names, including `Activity."createdSource"` from 0162;
- the popup data keys `type`, `callLogId` and `routedBy`;
- `fromNumber` stored in E.164 and status `dialing`.

## Product bugs found
None.

Commits created: none (owner commits at the end)
