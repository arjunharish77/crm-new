# AI assistant, scoring and the ML service

## What it is

- **AI assistant** (module AI_COPILOT): lead/opportunity actions (summaries, drafts), email/SMS/WhatsApp drafting, natural-language report definitions, through a workspace-configured provider. Since 12 Sep 2026 the owner's workspace uses **Groq** in External API mode (`openai/gpt-oss-20b`, `https://api.groq.com/openai/v1`); the earlier OpenAI connection ran out of credits. Provider secrets are stored sealed (voice-bot wave A fixed the plain-text `AiProviderSettings.secretConfig`).
- **Lead scoring:** **rule-based only** in production. Model scoring (PREDICTIVE_SCORING, `MODEL_SCORING_ENABLED`) is off; the "Change lead score" automation step was removed. Rule scores recompute in batches of 1,000 (`scripts/recompute-rule-scores.ts`).
- **ml-service** (`ml-service/`, Python, internal only): gradient-boosted candidate alongside the Node heuristic and logistic regression (`self-learning-scoring.ts`), plus the next-best-action scorer (`/nba-score-batch`). Authenticated with `ML_SERVICE_SECRET` (`X-Internal-Auth`); falls back silently to the JS candidates when unreachable.
- **Next-best action** (module NEXT_BEST_ACTION): strategies/rules, record recommendations, approvals.

## How it works

- AI caps (phase A A4, decision 21): high fallback price for unknown models; 20 requests/minute and 200/day per user; spend limits per workspace, by day and month.
- **Spend limits are counted strictly** (`src/lib/server/ai-spend.ts`). Each request's usage row is written before the provider is called and holds the amount the request may cost; a lock per workspace keeps requests at the same moment from going over together. Afterwards the row holds the real cost, also when a request failed after using tokens; nothing when the provider was never reached or refused it; and the amount set aside when nobody can know (a time-out, a connection that broke after sending, an answer without usage figures). A request is refused when what is left doesn't cover it, so spend stops just before the limit. Day and month follow the workspace's time zone. Settings › AI assistant › Usage and cost shows the same figure the limit counts, running requests included. A running row is stored as FAILED with the message `AI_REQUEST_IN_PROGRESS` (no schema change).
- **"Test connection"** counts like any other request and is shown as "Connection test"; when a limit refuses it, the page says the connection wasn't tested. Failed tests don't count in the module's health.
- Send from AI drafts goes through the normal send path (approval extended to typed messages, record's own address only — phase A decision 20).
- Model scores off: conditions on model scores match nothing (phase A decision 6); rule-only scores are shown.
- ml-service reads the CRM database (`DIRECT_DATABASE_URL` first) and writes model artifacts to the shared `app-storage` volume (not in the nightly backup, not in S3).

## Owner decisions

- Audit decision 6 / Q4 (3 Dec 2026): **rule-based scores now, fix ML later** (ML-1 to ML-5 after launch), then switch model scoring back on.
- Phase A decisions: 6 model-score conditions match nothing while scores are off, and are listed for customers; 21 AI pricing and limits (20/min, 200/day); 28 no scoring rules → starter rules agreed at onboarding.
- 25 and 26 Dec 2026: spend limits count failed requests that used tokens, use the workspace's own day and month, and set the amount aside before each request ("A", all three); stop just before the limit; a time-out counts the amount set aside; "Test connection" counts too.
- Voice-bot decisions 22, 27–33 cover Groq/Claude for voice bots (see [voice-bot.md](voice-bot.md)).

## Done

| Item | Status | Release |
|---|---|---|
| **Limits of the AI assistant (SVC-13; owner, 1 Jan 2027):** what a person types may be 2,000 characters (a count shows from 1,800). A workspace without a monthly limit has the standard one of 25 US dollars; admins are told at 80% and when it is reached, once each a month. A workspace that has already spent more this month stops until an admin sets a limit | locally tested, 1 Jan 2027 (release B of the audit) | not deployed |
| **The assistant says why it didn't answer (27 Dec 2026):** off, no provider, no credits, too slow, not reachable, out of room (raise Max tokens), empty answer. `src/lib/server/ai-assistant.ts`, `src/app/api/ai` | deployed 28 Dec 2026 | `sha-2a316c8` |
| Predictive scoring models (versioned, promotion/rollback, logistic regression, background recompute), ml-service | deployed | Jul–Aug 2026 |
| AI assistant live with Groq (six lead actions, drafts, NL reports verified 11–12 Sep) | deployed | Sep 2026 |
| AI key encryption | deployed | 28 Oct 2026 |
| Phase A: model scoring off, rule-only scores, AI caps, change-lead-score step removed | deployed | `c606f5e` |
| G5 step 4: `ML_SERVICE_SECRET` reissued (own value); direct ML auth check 200/401 | deployed | 15 Dec 2026 |
| AI assistant settings load-error bug fixed (+ ids, keyboard chips) | deployed | `sha-1a09c6a` |
| **AI spend limits counted strictly (M-6; 25–26 Dec 2026)** and "Test connection" counted: see How it works. `scripts/owner-answers-smoke.ts` (68 checks), `tests/ai-spend.test.ts` | deployed 27 Dec 2026 (`sha-9b80988`) | — |

## Pending

- **ML fix after launch (ML-1…ML-13; owner's ML01–ML21):** target leakage (opportunity label from the current won stage, ML-1/ML01); open records counted as failures and random split (ML-2/ML02); untrustworthy selection/promotion and first recompute with an unpromoted candidate (ML-3/ML04); live scores mixing algorithms with the wrong model version (ML-4/ML05/ML06, B07); explanations and "confidence" not tied to the model (ML-5/ML09); recompute doesn't scale to millions (ML-6); small-tenant overfitting, no calibration (ML-7/ML11); admin settings that do nothing (ML-8, U02, U03); ml-service with more DB and file power than needed and loading another tenant's model by storage key (ML-9/ML14/ML15); temp-file leak, root container, no limits, no tests (ML-10/ML13/ML16/ML21); NBA per-request retrain echoing its own formula (ML-11/ML18); two systems writing `Lead.score` (ML-12/ML20); feature-engineering defects (ML-13/ML19); `ml-service-client` collapsing failures to null and `/health` only "ok" (ML07, B14); feature governance not shared JS/Python (ML08); unconstrained request models (ML17); "duplicate risk" and suggested close date are arithmetic (ML10) (audit §6; parity audit).
- `scoring-models/` is not archived by backups since app files moved to S3 — fix before model scoring is switched on (phase-b ledger 13 Dec).
- AI-1 spend limits don't work for the models people use / no per-user quota (caps since A4; limits counted strictly since 26 Dec 2026, local; the price table for the models in use still to verify); AI-2 "Confirm and send" approval bypass (addressed by decision 20 — verify); AI-3 prompt injection from CRM text; AI-4 PII to US providers with no workspace control (minors); AI-5 opportunity context leaks the linked lead past record scope; AI-6 module allow-list bypass via odd `entityType`; AI-7 reliability/UX gaps (audit §6).
- Phase A messaging minors (unverified): M-2 stored model scores still go into the AI context while scoring is off; M-3 settled 23 Dec 2026 (score bands hidden in reports while scoring is off); M-5 self-learning GET routes return 500 instead of 403 when the module is off; ~~M-6 AI spend accounting gaps~~ (26 Dec 2026, local).
- UI-17 truthful scoring, NBA and AI states (U15 NBA labels vs execution, B04 decision log, B08 quality threshold) (UI review).
- Good-to-haves: AI summaries of human calls; AI-suggested replies; daily counsellor briefing; WhatsApp/website chatbot from the voice-bot knowledge base (audit §6, §7.3).
- WP14 ML validation from the Sep audit plan (not started) — folded into the ML fix.

## Known issues / risks

- With model scoring off, any UI or report that still shows model probability is misleading (see M-2/M-3).
- The release check can't reach a stand-in AI provider (the outbound guard refuses local addresses), so "the provider answered with tokens, then failed" is proven end to end only in unit tests.
- The ML client fails silently to built-in scores: use a direct auth check, not logs, to confirm the service works.

## Where the code is

`src/lib/server/{ai-assistant,ai-spend,self-learning-scoring,ml-service-client,next-best-action,lead-rule-score,calculated-metrics}.ts`, `src/app/dashboard/settings/messaging/ai-assistant/`, `src/components/{ai,scoring,next-best-action}/`, `ml-service/` (README there), `scripts/recompute-rule-scores.ts`. Migrations 0014, 0020, 0035.

## Older sources

`29_AI_ASSISTANT_VERIFICATION.md`, `UI_BACKEND_PARITY_AND_ML_AUDIT.md`, `product-readiness-audit/06-ml-ai-voice.md`, `phase-a/a4-messaging.md` (AI caps), `phase-a/a5-data-settings.md` (rule-only scores), `25_AUDIT_REMEDIATION_PLAN.md` (WP14), `ui-audit-2026-09/ai-*` (kept in place).
