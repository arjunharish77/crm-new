# Telephony current state (2026-12-08, Explore report) — key gaps
Providers: only Plivo (config.provider==="plivo") vs "universal" (anything else, free-text name). No adapter registry.
UI (section-phone-system.tsx): provider choice hidden inside "Plivo native connector" section; universal settings spread over 6+ sections; duplicated number fields; 13-entry section select; phone-output selects shown everywhere.
Dead config (no server reader): clickToCallMode, callDisposition*, agentPanel*, enableTeamAssignment, enableAgentPopup, hideAgentPopupClose, useExternalAgentPopupUrl, callStatusMappings.
Missing editors: clickToCallHeaders, clickToCallRequestType (used server-side).
User-Agent Mapping JSON textarea effectively uneditable; shape differs Plivo {userId,phoneNumber} vs webhook {userId,agentId|extension}.
Test tool: clipboard only, saved config, no live send, no response view, no webhook simulator.
Tokens: lead/agent/owner phone ×7 formats exist; missing agent name/id/extension, caller ID/DID, lead email/status/owner, opportunity fields, non-phone custom fields, CRM callLogId (row written after request), callback URL, tenantId; lead.id empty when started from opportunity; agent phone ignores User-Agent Mapping for universal.
Universal correlation broken: callId manual-<uuid>, provider call id not read from response → webhook creates second row.
Inbound webhook: HMAC(timestamp.rawBody) only, JSON POST only, tenantId in body; no phone→lead matching; statuses not normalised (callStatusMappings unused); popup without mapping → oldest tenant user.
No sample bodies anywhere (telephony webhook, subscriptions, automation step). Subscription default format drift (E164 delivery vs DASHED UI).
Docs: only PLIVO_CONNECTOR_SETUP.md. Settings search keywords mention exotel/twilio.
