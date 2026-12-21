# Voice bot

**Status: on hold since 30 Nov 2026** (owner switched to the website, then Communications). Deployed to production on 28 Oct 2026; module `VOICE_BOT` off by default for every workspace and never offered at launch (audit decision 9). Open production bug: browser **Test call** and **Call my phone** fail with Sentry "TypeError Invalid URL" on `POST /api/voice-bots/[id]/test-call`; calls show BLOCKED NOT_READY.

## What it is

AI voice agents that call leads who enquired and answer inbound calls on Plivo numbers, in Hindi, English and Hinglish, with a knowledge base, live transfer to the owner/team, per-bot activity types with their own fields and field mapping, bulk triggers and a dashboard. The only paid service is Plivo (≈ ₹0.38/min billed per 30 s; a number ≈ ₹200/month, checked 27 Oct 2026); speech and AI run on free tiers with an upgrade switch, plus optional Claude.

## How it works

```
Caller ⇄ Plivo (India) ⇄ <Stream> WebSocket ⇄ voice-bot service (Python, Pipecat 1.12, on the VPS)
   ├─ Silero VAD + Smart Turn v3 (CPU) → Groq Whisper large-v3
   ├─ conversation: Groq gpt-oss-20b or Claude Haiku/Sonnet 5.5 (instant failover both ways)
   ├─ knowledge: multilingual-e5-small int8 ONNX, passages searched in memory
   └─ voice: Google Chirp 3 HD → Azure F0 → Google paid
CRM ⇄ service: signed internal API (`x-voice-bot-signature`, HMAC-SHA256, 1-minute window, `VOICE_BOT_SERVICE_SECRET`)
```

- CRM side: `/dashboard/voice-bots` (Overview, bots with builder tabs: basics, conversation, fields, mapping, calling, Knowledge, Calls, Results; Numbers; Providers). Role level "Voice bots": none / use / manage, plus a "Voice bots: bulk calls" switch.
- Sessions (0143) with single-use tokens; knowledge sources and chunks (0144, `real[]` vectors, hourly `voiceBots.refreshKnowledge`); calls per attempt + stop list (0145); queue `voiceBots.dispatchCalls` every 15 s with priority inbound → new enquiries → retries → bulk, daily limit "x of y used", calling hours per bot (default 10:00–19:00 Mon–Sat, workspace time zone) and a holiday list; automation step `call_with_voice_bot`, bot-dialled call campaigns, instant enquiry calls, inbound modes per number (Bot / Owner / Owner then bot) (0146); usage meters and quality review (0147).
- After a call: transcript, reply times, AI summary + fields (Claude Sonnet, Groq fallback), quality review (1–5 score, issues, "worth a listen"), the bot's system activity, field mapping (fill if empty / always overwrite / never), call log, retries, callback task, call automations. History shows "modified by voice bot".
- Provider keys (Groq, Claude, Google, Azure) are entered in CRM settings, stored sealed; never in the service environment.
- Service settings: `VOICE_BOT_SERVICE_SECRET` (≥ 32 chars; without it `/health` answers 503), `CRM_INTERNAL_URL` (default `http://web:3000`), `APP_URL` or `VOICE_BOT_BROWSER_ORIGINS`, `VOICE_BOT_MODEL_DIR`.

## Owner decisions (26–27 Oct 2026; numbers kept)

1. Start free, upgrade later (≈ 10–20 calls/day, 1–2 at once), provider switch to paid speech later without a rebuild.
2. Outbound only to leads who enquired (transactional/service, normal number series) plus inbound answering; no cold or promotional calling.
3. Live transfer: owner first, then the next available agent of the bot's team; nobody → callback task.
4. Inbound configurable per Plivo number (bot or owner); "owner first, bot if unanswered" confirmed as decision 23.
5. Knowledge sources: documents, written Q&A, CRM catalogue data, website pages (scheduled); local free search.
6. VPS India region, can upgrade (bot service ≈ 2 cores / 2 GB).
7. Voice: Google Chirp 3 HD, fall back to Azure free tier; budget alerts.
8. Opening line editable, no default; no enforced AI/recording notice (DPDP noted once in the plan).
9. System activity types locked against manual creation; outside calls logged under an editable manual type (manual types later deleted by the 16 Dec dispositions decision).
10. Editing system activities: call facts read-only; custom fields and notes editable; only admins delete.
11. Field mapping per mapped field: fill if empty, always overwrite, never copy; every change in history as "set by voice bot".
12. Retries per bot (default 3: after 2 h, then next day) inside calling hours; voicemail = not answered (machine detection).
13. Triggers: manual selection, automations action, instant call on new enquiry, "call all" from a Smart View, bot steps in journeys and call campaigns.
14. Queue order inbound → new enquiries → retries → bulk; per-bot daily limit.
15. Calling hours per bot, default 10:00–19:00 Mon–Sat; plan adds a holiday list.
16. Languages Hindi, English, Hinglish; extensible.
17. What each call saves is configurable (audio optional); transcript and AI summary always kept.
18. New role permission "Voice bots": none / use / manage; plus a "bulk calls" switch.
19. A variation is a bot (own activity type, script, knowledge, numbers, fields); no A/B versions.
20. Bot builder: guided AI by default plus optional fixed steps.
21. "Don't call me" stops bot calls only (not a consent opt-out).
22. A separate free Groq account for the CRM; key stored encrypted in CRM settings.
23. Number modes per Plivo number: Bot, Owner, Owner then bot.
24. Messages log activities (email/WhatsApp/SMS the CRM sends become locked system activities with status).
25. Build lead/opportunity custom fields first.
26. The five unwired automation steps left for later (later found implemented; see [automations.md](automations.md)).
27. Live Claude model per bot (Groq, Claude Haiku 5.5 or Sonnet 5.5; default Haiku).
28. If the chosen AI fails mid-call, switch instantly to the other provider and log it.
29. Hard monthly Claude cap in the CRM (default $160), alerts at 50/80/95 %, Groq after 100 %.
30. Claude also for after-call summary/fields, knowledge building, a bot-builder helper and call quality review.
31. Per-bot "Caller details": only ticked fields go to AI providers and placeholders.
32. Opportunity used on lead-started calls is a bot setting (latest open, latest of a type, or none).
33. When Google and Azure free amounts are used up, keep Google at the paid rate and alert admins (Piper dropped: CC BY-NC-SA Hindi voices; Kokoro Hindi graded C).
34. An unknown inbound caller gets a new lead (source "Voice bot (inbound)", owner by assignment rules).
35. "Owner then bot" uses the bot's calling hours as working hours; outside them the bot answers at once.
- Audit decision 9 (3 Dec 2026): voice bot parked; phase A switches the module off by default; phase A decision 24: Voice bots hidden on the Modules page unless the workspace has bots.

## Done

| Item | Status | Release |
|---|---|---|
| Waves A–F and G part 1 (migrations 0141–0147), service, knowledge, queue, triggers, dashboard, report "Voice Bot Performance", CI job | deployed | 28 Oct 2026 (`2677b0d`…`d2310e2`); Caddy recreated; Claude tool_choice fix (Claude 5.5 refuses a forced tool: use auto + instruction) |
| B20 knowledge indexing tenant-scoped and serialised | deployed | `c606f5e` |
| Module off by default (A5-9), hidden on Modules page unless bots exist | deployed | `c606f5e` |

## Pending

- **Voice bot on hold: prod test call "Invalid URL"** — diagnose `APP_URL` / `voiceBotPublicUrl` / `publicPlivoBaseUrl` on the server (owner removed a duplicate invalid `APP_URL` line in Dec; not re-tested) (memory voice-bot-decisions; audit §10 Q8).
- Production checks before enabling: `APP_URL` valid in web, worker and voice-bot; new code deployed (the voice-bot container was a 5-week-old server build on 3 Dec); service healthy; public `/voice-bot/health` returns 404 (check the Caddy route); no "Invalid URL" in 72 h (audit Q8; phase A §7).
- Wave G part 2: the live test list on the owner's Plivo account (providers Connected; browser test call; Call my phone incl. barge-in, knowledge, silence, "don't call me" from a spare phone; answer times; hand-over to owner and team incl. ring-out; a lead call with mapping; unanswered and voicemail retries; inbound Bot and Owner-then-bot; Results and report) — needs the owner's provider keys entered in the CRM (VOICE_BOT_SETUP §10).
- No screen yet to remove a number from a bot's stop list (VOICE_BOT_SETUP §10).
- The owner made their own edits to `dashboard-panel.tsx`, `voice-bot-stats.ts`, `call-with-voice-bot.tsx` and the dashboard smoke test — read them before resuming (memory, 30 Nov).
- VB-2 compliance: quiet hours computed in UTC, no NCPR/DND scrub, no required AI or recording notice, no minors gate (audit §6); DPDP notice expected from 13 May 2027.
- VB-3 no service-wide call cap (50 workspaces × 2 calls could overload one container); VB-5 knowledge processing runs in the same process as live calls (audit §4.1).
- Real-provider timing measurements in Hindi/English/Hinglish (wave C note).
- Choices made without asking (reported): bot campaigns use the bot's retries; when several bots choose a source the first by name calls; automation wait 1–14 days (default 3); campaigns feed 20 calls at a time — owner 22 Dec: review these four when the voice bot resumes.
- `voice-bot-knowledge-smoke`'s unknown-site assertion never matches the guard's wording (phase A final-gate carry) — fix the mapping or the assertion.
- Paid upgrade path (recommended, not decided): Groq paid tier; Sarvam speech-to-text (₹0.49/min); Sarvam Bulbul V4 Flash voice.
- Good-to-haves: WhatsApp/website chatbot reusing the knowledge base; speed-to-lead autopilot and missed-call number (audit §7.3).

## Known issues / risks

- Free-tier ceilings: about 2 calls at a time and 25–40 a day. Groq free limits (checked 26 Oct): chat models 30 RPM, 1K RPD, 8K TPM, 200K TPD per model; Whisper 20 RPM, 2K RPD, 28.8K audio-seconds/day.
- Hindi recognition on 8 kHz phone audio isn't perfect (bot repeats back critical answers).
- `isModuleEnabledForTenant` reads through RLS and says "on" in the worker or Plivo callbacks; use `voiceBotsOnFor` there.

## Where the code is

`voice-bot/` (service; README there), `src/lib/server/voice-bot*.ts`, `voice-providers.ts`, `src/lib/voice-bot-*.ts`, `src/app/dashboard/voice-bots/`, `src/components/voice-bots/`, `src/app/api/voice-bots/`, `src/app/api/internal/voice-bot/`, `src/app/api/public/voice-bot-audio/`, `public/voice-bot-mic-worklet.js`. Migrations 0141–0147. Smokes `scripts/voice-bot*-smoke.ts`. Setup (keys, server): condensed in [../../ops/OPERATIONS.md](../../ops/OPERATIONS.md); full guide archived at `docs-archive/crm-repo/docs/VOICE_BOT_SETUP.md`.

## Older sources

`VOICE_BOT_PLAN.md`, `VOICE_BOT_SETUP.md`, `VOICE_BOT_ONLINE_MANIPAL_MUJ_SMU_KNOWLEDGE.md` and `…_RULES.md` (sample knowledge and rules for an Online Manipal/MUJ/SMU bot), `PLIVO_CONNECTOR_SETUP.md` §8, `product-readiness-audit/06-ml-ai-voice.md`, `communications-phase-0/B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md`.
