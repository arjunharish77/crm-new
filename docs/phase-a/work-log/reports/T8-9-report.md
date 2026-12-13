# T8 + T9 report

Status: DONE

## Files changed (under /Users/arjunh/Documents/crm/crm)
Created:
- src/lib/server/telephony-routing.ts
- src/lib/telephony-popup.ts
- tests/telephony-routing.test.ts (12), tests/inbound-call-popup-options.test.ts (5)
Modified:
- src/lib/server/telephony-webhook.ts (handleNewInboundCall: resolved recipients, popup options, enableAgentPopup; wrapped in try/catch so queue routing still runs)
- src/providers/inbound-call-popup-provider.tsx (InboundCallPopupActions, popup carried on the queue item, hideClose auto-dismiss polling every 5 s, "Open in <provider>" link)
- src/lib/server/telephony-click-to-call.ts (callerIdForUser; Plivo branch logs team caller ID, metadata.callerId, startPlivoCall gets callerId)
- src/lib/server/plivo.ts (PlivoConfig gains enableTeamAssignment/teamTelephony; plivoDialXml targets (max 10); startPlivoCall fromNumber; inboundPlivoTarget(…, toNumber) returns targets/teamId; syncPlivoEvent stores metadata.routedUserId and teamId)
- src/app/api/integrations/telephony/plivo/[tenantId]/[action]/route.ts (outbound callerId from metadata.callerId; inbound passes To; team ring uses the dialled team number as callerId; fallback re-route passes To)
- src/lib/server/voice-bot-calls.ts (one line: route literal gains targets: [], teamId: null to satisfy the new PlivoInboundRoute)
- tests/telephony-webhook.test.ts, tests/plivo-connector.test.ts, tests/plivo-webhook-route.test.ts, tests/click-to-call-custom.test.ts, tests/click-to-call.test.ts (startPlivoCall now also receives the caller ID)

## Exported names
telephony-routing.ts: teamMemberUserIds, teamForInboundNumber, PopupRecipients, resolveInboundPopupRecipients, externalPopupUrl, providerDisplayName, teamForUser, callerIdForUser.
telephony-popup.ts: InboundPopupOptions, DEFAULT_POPUP_OPTIONS, readPopupOptions, shouldAutoDismiss.
inbound-call-popup-provider.tsx: InboundCallPopupActions (plus the existing provider).
plivo.ts: PlivoInboundRoute now { leadId, agentId, target, targets, teamId }.

## Verification
- tsc clean; eslint clean on changed files; npm run lint:crm clean.
- Full vitest: 345 files, 4128 tests pass.
- Smokes pass: plivo 17, call-queue-access 12, contextual-prefill 13, voice-bot-calls 46.
- Brief verify sets pass (telephony-routing, webhook, popup options, inbound-call-actions, inbound-caller-context, call-queues, click-to-call, click-to-call-custom, plivo-connector, plivo-webhook-route).

## Notes / deviations
- Active-user filter for every recipient lookup: u.status = 'ACTIVE' and u."deletedAt" is null (the columns the rest of the code uses for deactivated users).
- Team-number matching compares the last 10 digits, so national and E.164 forms match.
- providerDisplayName lives in telephony-routing.ts (exported) rather than the webhook file.
- Popup options read client-side via readPopupOptions (https-only external URL, defaults when absent).
- No migrations. Manual browser checks (390 px, light/dark) not run: no browser; the header actions keep the existing classes and only add one outline button.

Commits created: none (owner commits at the end)
