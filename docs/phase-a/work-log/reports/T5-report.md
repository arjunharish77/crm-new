# T5 report

Status: DONE

## Files changed (under /Users/arjunh/Documents/crm/crm)
Created:
- src/lib/server/telephony-transport.ts (TelephonyTransport, sendTelephonyRequest, setTelephonyTransportForTests)
- src/lib/server/telephony-agents.ts (ResolvedAgent, resolveAgentForUser, userIdForAgentKey)
- tests/telephony-transport.test.ts (2), tests/click-to-call-custom.test.ts (11)
Modified:
- src/lib/server/telephony-click-to-call.ts (custom branch: log first, transport, provider call id, agent mapping, lead.id from opportunity, masked admin request; Plivo branch unchanged)
- src/lib/server/telephony-webhook.ts (providerCallId insert/update/returning; terminal guard `provider !== "manual"`; custom provider label for activity source)
- tests/click-to-call.test.ts, tests/no-bare-fetch.test.ts

## Behaviour notes
- Custom dial runs only when provider kind is "custom"; callLogId is the row written before the request; if the log fails, nothing is dialled (providerResponse.error CALL_LOG_FAILED, executed true).
- Failure (non-ok, keyword missing, transport error) records a "failed" event on the same callId.
- The "attempt" log (manual-<uuid>) remains only for compliance-blocked calls and for unset/no-URL providers, and for a Plivo failure that happens before its own log.
- Rep response: success/executed/blocked/blockReason/callLogId kept; request null, clickToCallUrl "", providerResponse {status, ok, providerCallId}. Admin request/URL pass through maskSecretTokens with the API key.
- Dry run (non-Plivo, URL set): builds the request with call.id "(assigned when the call is placed)", no log, no dial.
- Compliance entity context now uses the effective lead id (lead from opportunity), else the opportunity.
- Agent phone: mapping phone, else profile phone, else defaultAgentNumber (comes from a User row lookup now).

## Old tests updated
tests/click-to-call.test.ts:
- "proceeds to the provider when compliance allows", "sends the real header value", "a rep gets the outcome only", "refuses an internal address", "calls with redirect manual...": configs now carry provider: "custom" (dialling requires a set-up custom provider; previously any config with a URL dialled).
- "rep outcome" test unchanged otherwise (providerResponse still matches via toMatchObject; now also carries providerCallId).
- Token-rendering tests (2): agent phone/email now come from the User row, so the mock chain gains a second queryOne (profile).
- The "manual-" call-id and not-attempted tests still hold (provider unset path) so were not changed; the universal log-after-request ordering is gone for custom, covered by new tests.
tests/no-bare-fetch.test.ts: SEC-11 list entry telephony-click-to-call.ts -> telephony-transport.ts (path-only; safeOutboundFetch( now lives there).

## Verification
- Brief's vitest set: 6 files, 88 tests pass. tsc clean. eslint clean on changed files. npm run lint:crm clean.
- Full vitest final run: 322 files, 3830 tests pass. Earlier runs showed intermittent failures in export-access / partner-invoices tests (not touched by T5; vary run to run, likely the parallel fix agent); final run clean.
- Smokes: plivo 17, call-queue-access 12, contextual-prefill 13, voice-bot-calls 46 all pass.

## Deviations
- resolveCallEventActor in telephony-webhook.ts not switched to userIdForAgentKey (left for the inbound task; the helper is exported).
- Legacy configs with a URL but no provider no longer dial (follows the brief's `kind === "custom"`).
- Manual check (webhook.site) not run.

Commits created: none (owner commits at the end)
