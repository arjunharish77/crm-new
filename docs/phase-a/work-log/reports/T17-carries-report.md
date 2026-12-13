# T17 carries report (guide sections 6, 7, 8)

Status: DONE_WITH_CONCERNS (docs only; file edited: docs/TELEPHONY_CUSTOM_CONNECTOR.md)

## What changed
- Section 6 Samples: rewritten from the real output of callUpdateSamples (src/lib/server/telephony-samples.ts), run with the default field map. Added the note that the screen shows live samples with the workspace's own URL and field names (admin only), the dotted-name behaviour (JSON nests it; form/GET samples are left out), and the signed sample.
- Section 7 Outcome push: placeholder replaced (when sent, how to turn on, config keys, default body, extra tokens, headers, retries, failure, where the result shows, sample). Source: src/lib/server/telephony-disposition-push.ts, telephony-settings.ts (save checks), telephony-request.ts (headers).
- Section 8 Agent panel and popup: placeholder replaced. Panel settings, address source, https/safety rules, permissions, provider framing, Caddy redeploy note; popup routing, popup URL tokens, GET agent-popup API with sample. Source: telephony-agent-panel.ts, the agent-panel, frame and agent-popup routes, telephony-routing.ts, T11 report.
- Small knock-ons: removed "Coming" wording in section 1, the Teams table and two troubleshooting rows.

## Where the old text disagreed with the code
- Section 6 numbers: old duration 45, to 9123456780, from/to times 14:30:00-14:30:45, recording URL dialler.example.com; code uses duration 95, to 8045000000, 14:05:00 to 14:06:35, https://recordings.example.com/MC-1001.mp3.
- Section 6 form and GET samples had only 4-6 fields; the generator sends all 11 fields (GET values URL-encoded, spaces as +).
- Signed sample (section 5 and the old "see section 5" in section 6): generator uses `-hex`, `$WEBHOOK_SECRET`, lower-case headers (`content-type`, `x-webhook-timestamp`, `x-webhook-signature`), body {tenantId, callId, direction INBOUND, fromNumber, status ANSWER, duration 95} (no provider or toNumber). Section 6 now shows the generator's version.
- Section 8 old text said the popup was "works now" and that the panel needed a per-team override only as coming; both now described from code. The user's brief said popup goes to "the student's owner, else the queue team"; the code has a 5-step order (agent id, team number, lead owner, queue team, admins). The guide uses the code's order (it already matched section 5).
- Section 8 old text listed `agentPanelPermissions` as free text; code reads a list or text, filters to microphone/autoplay, default both.

## Not changed on purpose / concerns
- Section 5's own signed curl still uses the older form (no `-hex`, `$SECRET`, capitalised headers, provider mcube). It works, but differs from section 6; section 5 was outside the brief.
- Section 10 is not empty (it holds the existing "Coming ... (T15) TODO for the coordinator" text), so it was left alone; that text still contains an internal task reference to clean up when the Test tab lands.
- Not verified: no browser/curl run of the panel (T11 itself did not either); that the Caddy change is deployed; the exact on-screen label for the outcome-push switch ("custom-outcome-push" in custom-request-editor.tsx, label text not read), so section 7 says "switch on the outcome push" and uses config keys; the section 7 sample URL/path is invented; the claim that a GET push must use QUERY relies on assertProviderRequest being shared with click-to-call (not opened); no alert on final failure (T10 report says none was added); the popup API sample response values are illustrative.

Commits created: none (owner commits at the end)
