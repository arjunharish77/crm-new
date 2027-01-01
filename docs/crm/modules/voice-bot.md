# Voice bot

**Status: resumed 22 Dec 2026** (owner: "do voice bot, evaluate and make it better. it's not working properly at all"). Deployed to production on 28 Oct 2026; module `VOICE_BOT` off by default for every workspace and not offered at launch (audit decision 9). The 22 Dec reliability fixes and Sarvam speech-to-text are **deployed** (`f99273c`, voice-bot container rebuilt, 22 Dec 2026); owner Sarvam key and phone test pending. The old "Invalid URL" bug is closed (see below).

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
36. (22 Dec 2026) Fix the silences and slow replies (phase 1 below) **and** add Sarvam speech-to-text, with a per-bot choice in the UI of how the bot hears callers: Groq Whisper (free) or Sarvam (paid per minute). The owner enters the Sarvam key in Voice bots › Providers.
37. (22 Dec 2026, the four wave-F choices reviewed) Bot-dialled call campaigns use the bot's retry rules; the campaign form says so ("Uses <bot>'s retry rules", link to the bot's Calling tab) instead of showing its own retry fields.
38. One live bot per enquiry source: going live, or saving a live bot, with a source another live bot already calls (trimmed, case ignored) is refused, naming that bot; a draft shows it in its go-live list.
39. The "Call with voice bot" automation step keeps waiting 1–14 days, default 3, then continues with "no result".
40. Bot-dialled campaigns keep feeding the bot's queue 20 at a time.
41. (27 Dec 2026) The hand-over to a person follows the hours and limits of Agent capacity; if nobody is free the limits are ignored ([telephony.md](telephony.md)).
- Audit decision 9 (3 Dec 2026): voice bot parked; phase A switches the module off by default; phase A decision 24: Voice bots hidden on the Modules page unless the workspace has bots.

## 22 Dec 2026 evaluation (production evidence, read-only)

- **Setup is healthy:** `APP_URL` valid in web, worker and voice-bot; the three share one service secret; the service answers `/health`; the container was built 28 Oct 12:08 UTC and includes the 28 Oct fixes (`7e80237`, `d12a943`). The three "Invalid URL" BLOCKED calls were all on 27 Oct, before `7e80237`; the 28 Oct 12:24 UTC phone test connected and ran 47 s. **"Invalid URL" closed.**
- **The 28 Oct phone call:** the bot greeted "Hello, am I speaking with there?" (the `{{…|there}}` fallback, no lead) in English with the Hindi voice; Whisper misheard the owner ("I think this is a good one", "Tick, tick, tick"); the model saved Interest = "Interested" and Program = "?" before speaking; the first reply came 7.4 s after the owner finished; after the owner talked over it at 13.9 s the bot **never spoke again** (six more utterances, silence, hang-up at 47 s), with no "AI switched" event.
- **Root cause (reproduced locally against a stand-in server):** the free Groq tier allows about 8,000 tokens a minute and each reply sends about 2,400 (≈ 3 replies a minute; the first turn used 3 requests in seconds); Whisper allows 20 requests a minute. When Groq refuses (429), the OpenAI/Groq SDK retries silently twice, honouring Retry-After (up to 2 minutes each), and Pipecat's 4-second limit only applies when `retry_on_timeout` is on (it was off). So no error surfaced, the switch to Claude never happened, and the caller heard nothing. The old setup was still waiting silently after 8 s on a single refused request; the fixed one fails in under 2 s and switches.
- Side findings: field-saving round-trips before speaking (7.4 s), "?" accepted as a text answer, empty-name greeting, an English opening recorded with the Hindi voice. Container logs from October had rotated away, so the evidence is the call record, the usage meters and the library code.

## Done

| Item | Status | Release |
|---|---|---|
| **The bot's call to a new enquiry counts against the daily number of calls after entries that nobody proved,** see [automations](automations.md#done) | locally tested, 1 Jan 2027 (release B of the audit) | not deployed |
| **Incoming calls have limits of their own (SVC-06; owner, 1 Jan 2027):** 600 minutes a day for the workspace, beside the 600 of outgoing calls, and 5 calls an hour and 15 a day for one calling number. Above it the caller hears one sentence and the call ends; it isn't passed on to people. Voice bots > Limits. Somebody who speaks Hindi still has to hear that sentence once in a real call | locally tested, 1 Jan 2027 (release B of the audit) | not deployed |
| **Where bots may call, and how much (SVC-05; owner, 1 Jan 2027: "Own country only"):** a bot dials only numbers of the workspace's phone country (India when none is set); an admin adds countries per bot (`callCountries`); premium-rate, shared-cost, personal and special numbers are always refused, by country and number type, not by calling code (`voice-bot-dial-rule.ts`). Checked when a call is queued and again before dialling, on every path, "Call my phone" too; a hand-over to staff leaves out premium-rate and special numbers only. A number that is also valid in an allowed country counts as that country's (shared ranges). **600 bot minutes a day per workspace** (`botMinutesPerDay`, 10 to 10,000, Voice bots › Limits, Manage level): running calls count with their longest length; incoming calls, test calls and calls an answering machine took count too, unanswered ones don't; at the limit waiting calls go to the next calling day; one alert at 80% and one at the limit, per limit and day; a first call that would begin with a bot goes straight to people. `voice-bot-minutes.ts`, `scripts/voice-bot-limits-smoke.ts`. No migration | deployed 1 Jan 2027 (release A of the audit) | `sha-a0400668` |
| **Works with row security on (27 Dec 2026):** the Plivo callbacks and the bot's calls run inside their workspace (`runInWorkspace` in `src/lib/db/tenant-context.ts`); `voice-bot-calls`, `voice-bot-triggers`, `voice-bot-sessions` and `plivo` smokes pass both ways (`scripts/lib/temporary-tenant-role.ts`) | deployed 28 Dec 2026 | `sha-2a316c8` |
| Waves A–F and G part 1 (migrations 0141–0147), service, knowledge, queue, triggers, dashboard, report "Voice Bot Performance", CI job | deployed | 28 Oct 2026 (`2677b0d`…`d2310e2`); Caddy recreated; Claude tool_choice fix (Claude 5.5 refuses a forced tool: use auto + instruction) |
| B20 knowledge indexing tenant-scoped and serialised | deployed | `c606f5e` |
| Module off by default (A5-9), hidden on Modules page unless bots exist | deployed | `c606f5e` |
| **22 Dec 2026 fixes (decision 36):** providers fail fast (no SDK retries; 3.5 s first-reply limit for Groq and Claude; 6 s per Whisper request); a failed reply is answered again by the other AI, or after a short "one moment", and three failures in one reply end the call politely with a callback (`problem` line); every failure recorded on the call (`ai_error`, `stt_error`, `stt_switched` events); speech that couldn't be transcribed makes the bot ask the caller to repeat (new `repeat` line, at most every 6 s); one Whisper request per utterance (no second "Urdu" pass); speak first, save after (`set_field` doesn't send the AI round again when the reply already has words; the prompt asks for reply + save in one response); placeholder answers ("?", "unknown", "N/A") never saved; a test with no lead greets the tester by name; the call starts in the language the opening line is written in, and each fixed line is recorded in its own language's voice (CRM copy of the service's `detect()`, `src/lib/voice-bot-language.ts`), with a note in the builder; **Sarvam speech-to-text** (`saaras:v4`, codemix, our own turn detection) as a per-bot choice in Basics › Hearing callers, with Whisper as its in-call fallback when a Groq key is saved; Sarvam key in Providers (sealed; Test sends a quarter-second of silence) and its own usage meter `sarvam-stt`; go-live checks and test-call errors per choice (`VOICE_BOT_TEST_NEEDS_SARVAM`, `VOICE_BOT_TEST_NEEDS_AI_KEY`). Service dependency `sarvamai==0.1.28` (no other pin changed) | deployed | `f99273c` (22 Dec 2026) |
| **Compact rework (23–24 Dec 2026):** the bot page uses the full width; Basics, Conversation and Calling put sections side by side (Basics 2.15 → 1.2 screens); AI and speech choices are compact rows; one row per voice; some help text shortened and the "(decision N)" marks removed. Nothing that is saved changed | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status) |
| **Calls follow record access (24 Dec 2026, owner "A"):** the call list, its file, one call and its transcript, cancelling, the dashboard and the Voice Bot Performance report show a person only calls of leads they can open, and the page says so; rule in access-permissions.md, "Things linked to a lead" (`linked-record-scope.ts`) | deployed | 25 Dec 2026 (`b0b244f`) |
| **Hand-over limits and wording (27 Dec 2026):** a call is handed first to people inside their hours and under their limits (up to 4 phones), to everyone as before when nobody is free; the Calling tab says what the bot does; decision numbers, server names and file names are gone from the screens. `scripts/voice-bot-calls-smoke.ts` | deployed 28 Dec 2026 | `sha-2a316c8` |

## Pending

- **22 Dec 2026 phone test (C4) — causes found and fixed (owner: "Build all six"; implemented locally, locally tested):** (1) Claude Haiku's hidden thinking off (`CLAUDE_NO_THINKING`: Haiku `disabled`, Sonnet 5.5 `between_tools`; Pipecat 1.12 left Haiku thinking and sends Sonnet 5.5 a value it refuses); reply ceiling 300 → 500 tokens; (2) a reply without words or a tool call is answered again at once (`empty_reply`), and any answer not heard within 7 s is retried (`no_answer`); (3) Sarvam connects in the background (`BackgroundSarvamSTT`) and speech models load at service start, so the greeting no longer waits; the claim loads everything together; `startupMs` on the `connected` event; (4) unsure-turn wait 1.5 → 0.8 s, nothing-understood wait 5 → 2 s; (5) the fixed closing line is skipped when the bot has just said goodbye (kept after fixed "after" steps); (6) Sarvam key terms: names, courses, field answers (never yes/no). **Release:** CRM `deploy.sh`, then rebuild the voice-bot container; no migration.
- **Recognition, second round (owner, after the release):** run `python -m app.compare_stt` in the voice-bot container on a few recordings of the owner's voice to choose the language setting and whether to tell Sarvam earlier that speech started. Until then the language stays `auto`, because a fixed language could stop the bot following a switch to Hindi.
- **22 Dec test call on `f99273c`:** safety net worked; two configuration errors fixed locally (Sarvam `language_code` `auto`, no `temperature` for Claude) — rebuild the voice-bot container, then test again (LEDGER 22 Dec).
- ~~Release the 22 Dec fixes~~ released in `f99273c` (owner commits): CRM first (`deploy.sh`), then rebuild the voice-bot container (`deploy.sh` doesn't; [OPERATIONS](../../ops/OPERATIONS.md) §6). Then: Sarvam key in Voice bots › Providers → Test; bot › Basics › Hearing callers = Sarvam; **Call my phone** and a browser Test call, in both languages, talking over the bot and leaving a long pause. Look for `ai_error` / `stt_error` events in the call record.
- ~~Prod test call "Invalid URL"~~ closed 22 Dec (all three on 27 Oct, before `7e80237`; `APP_URL` valid everywhere). ~~Public `/voice-bot/health` 404~~ expected: the service serves `/health` internally only; the call paths `/voice-bot/test/…` and `/voice-bot/plivo/…` route correctly.
- Groq's free chat tier is too small for live conversation (≈ 3 replies a minute): keep Claude Haiku as the bots' AI (both production bots are set to it) with Groq as the fallback, or move Groq to its paid tier.
- Wave G part 2: the live test list on the owner's Plivo account (providers Connected; browser test call; Call my phone incl. barge-in, knowledge, silence, "don't call me" from a spare phone; answer times; hand-over to owner and team incl. ring-out; a lead call with mapping; unanswered and voicemail retries; inbound Bot and Owner-then-bot; Results and report) — needs the owner's provider keys entered in the CRM (VOICE_BOT_SETUP §10).
- No screen yet to remove a number from a bot's stop list (VOICE_BOT_SETUP §10).
- The owner made their own edits to `dashboard-panel.tsx`, `voice-bot-stats.ts`, `call-with-voice-bot.tsx` and the dashboard smoke test — read them before resuming (memory, 30 Nov).
- VB-2 compliance: ~~quiet hours computed in UTC~~ (checked 27 Dec 2026: calling hours and quiet hours follow the workspace's time zone), no NCPR/DND scrub, no required AI or recording notice, no minors gate (audit §6); DPDP notice expected from 13 May 2027.
- VB-3 no service-wide call cap (50 workspaces × 2 calls could overload one container); VB-5 knowledge processing runs in the same process as live calls (audit §4.1).
- Real-provider timing measurements in Hindi/English/Hinglish (wave C note).
- ~~Choices made without asking~~ reviewed 22 Dec (decisions 37–40); 37 and 38 built (deployed in `f99273c`: campaign form note; `enquirySourceConflict` in `voice-bots.ts`, triggers smoke +4 checks).
- ~~`voice-bot-knowledge-smoke`'s unknown-site assertion~~ the smoke passed on 22 Dec (throwaway PostgreSQL 16).
- Paid upgrade path: Sarvam speech-to-text **built 22 Dec** (decision 36; price quoted in Oct ≈ ₹0.49/min, check Sarvam's current price before switching bots); still open: Groq paid tier; Sarvam Bulbul V4 Flash voice.
- Good-to-haves: WhatsApp/website chatbot reusing the knowledge base; a number of its own for missed calls (audit §7.3). A first call rule can let a bot call first, also after a missed call (31 Dec 2026, local): [first-contact.md](first-contact.md). Where the bot's own "call new enquiries" is on too, the rule goes first.

## Known issues / risks

- Free-tier ceilings: about 2 calls at a time and 25–40 a day; within one call, the free Groq chat tier allows only about 3 replies a minute (22 Dec evaluation). Groq free limits (checked 26 Oct): chat models 30 RPM, 1K RPD, 8K TPM, 200K TPD per model; Whisper 20 RPM, 2K RPD, 28.8K audio-seconds/day.
- Hindi recognition on 8 kHz phone audio isn't perfect (bot repeats back critical answers).
- `isModuleEnabledForTenant` reads through RLS and says "on" in the worker or Plivo callbacks; use `voiceBotsOnFor` there.

## Where the code is

`voice-bot/` (service; README there), `src/lib/server/voice-bot*.ts`, `voice-providers.ts`, `src/lib/voice-bot-*.ts`, `src/app/dashboard/voice-bots/`, `src/components/voice-bots/`, `src/app/api/voice-bots/`, `src/app/api/internal/voice-bot/`, `src/app/api/public/voice-bot-audio/`, `public/voice-bot-mic-worklet.js`. Migrations 0141–0147. Smokes `scripts/voice-bot*-smoke.ts`. Setup (keys, server): condensed in [../../ops/OPERATIONS.md](../../ops/OPERATIONS.md); full guide archived at `docs-archive/crm-repo/docs/VOICE_BOT_SETUP.md`.

## Older sources

`VOICE_BOT_PLAN.md`, `VOICE_BOT_SETUP.md`, `VOICE_BOT_ONLINE_MANIPAL_MUJ_SMU_KNOWLEDGE.md` and `…_RULES.md` (sample knowledge and rules for an Online Manipal/MUJ/SMU bot), `PLIVO_CONNECTOR_SETUP.md` §8, `product-readiness-audit/06-ml-ai-voice.md`, `communications-phase-0/B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md`.
