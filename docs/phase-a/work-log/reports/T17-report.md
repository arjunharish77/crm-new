# T17 report: telephony docs and settings search

Status: DONE_WITH_CONCERNS

## Files changed (under /Users/arjunh/Documents/crm/crm)
Created:
- docs/TELEPHONY_CUSTOM_CONNECTOR.md (12 sections per the outline, written from the real code)
- tests/settings-pages-keywords.test.ts (3 tests; no existing settings-keyword test, legacy-routes.test.ts only checks routes)
- docs/phase-a/work-log/reports/T17-report.md
Modified:
- docs/PLIVO_CONNECTOR_SETUP.md (pointer to the custom guide, tabs note in section 3, new "Team numbers" section, Test tab line before section 7)
- docs/PHONE_NUMBER_STANDARD.md (E.164 telephony line, callerId token row, custom connector in the settings-locations list)
- src/lib/settings-pages.ts (Phone system keywords replaced; exotel/twilio gone)

## Verification
- npx vitest run tests/settings-pages-keywords.test.ts: 3 pass. eslint clean on settings-pages.ts and the new test. tsc --noEmit clean. No smokes.

## Placeholders left for the coordinator
- T10 outcome push: section 7 of the custom guide (TODO text lists tokens and config keys callDisposition*).
- T11 agent panel: section 8 "Agent panel" paragraph (TODO), plus "coming" markers in troubleshooting rows and the team agentPanelUrl row in section 9.
- T12-T15 UI: the guide describes settings by config key and API (POST /api/integrations/telephony, call-update-token/rotate, webhook-secret/rotate) with a banner that the screen is being redesigned. Section 6 samples say the Call updates tab "will show" them (no telephony sample generator exists in code; the samples were written by hand). Section 10 (Test tab) is a TODO placeholder with interim advice. Screen labels must be reconciled once T12-T15 land.

## Concerns / things the coordinator should check
- Docs describe the code: custom dialling only runs when provider is "custom"; GET requires requestType QUERY; unmapped status keeps the row status and stores metadata.unmappedStatus; team numbers only act when enableTeamAssignment is true; callerId token uses the workspace display format.
- MCube worked example: callback field names (refid/callid/callstatus/...) are explicitly marked as unconfirmed; Option B call-id path left to be confirmed.
- No browser check of the manual items ("exotel" search finds nothing, "dialler" finds Phone system): covered by the unit test only.
- No git writes, no subagents.
