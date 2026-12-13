# B20: voice-bot knowledge indexing scope

**12 December 2026 — P0 local implementation, P0-32.** This closes the last literal null-context source transaction in the [permission matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md#one-remaining-literal-null-context-source-transaction). Requirements touched: D01/D11 and T01/T25 prerequisites. The voice bot is off for every workspace, and the voice feature was not rewritten. No migration, schema, environment, dependency, production, provider or website change.

## Classification

`processKnowledgeSource(tenantId, sourceId)` in [voice-bot-knowledge.ts](../../src/lib/server/voice-bot-knowledge.ts) has three callers:
- the knowledge routes' `after()` callbacks, with the tenant taken from the signed-in admin's session and the source id from the route;
- `addQa`/`updateQa`;
- the daily worker `refreshDueKnowledge`, which discovers due sources through a system read and passes their saved tenant.

Tenant ownership is proven by the saved row: the source is read by exact tenant and id. The function extracts text (through the voice service or Claude, outside any transaction), then replaces the source's passages.

## Measured gaps (before)

The new native probe, [voice-knowledge-check.ts](../../scripts/lib/voice-knowledge-check.ts), uses a local stand-in voice service and a fixture-only slow trigger. The expanded ID-only audit exited **2 / B20**:
- **Legacy mode (production):** two overlapping runs for one source left **4 passages**, while the source's `chunkCount` said 2. The daily retry of "stuck" sources and a Refresh click can overlap like this. Each run's delete missed the other run's uncommitted inserts, and the per-bot passage limit was counted outside any lock.
- **Restricted mode:** indexing **always ended FAILED**, because the replacement used `withTransaction(null, …)` and a null-context restricted transaction refuses tenant writes.

## Contract now

- **Tenant scope.** Every write happens in `knowledgeTransaction(tenantId, …)`: the exact tenant scope with no user and transaction-local tenant settings (the B10 worker pattern). That covers the passage replacement, the "unchanged" READY update and the FAILED update. No null-context transaction remains.
- **Locking and the passage limit.** Inside the transaction, the run locks the bot row, then the source row, and returns quietly if either is gone. It counts the bot's other passages under the lock, then deletes and inserts the passages and updates the source. Overlapping runs therefore replace each other's passages instead of adding to them, and the per-bot limit is enforced per bot. Text extraction and service calls stay outside the transaction.
- **Worker claim.** The worker's PROCESSING claim now also matches the saved tenant (`where "tenantId" = $1 and id = $2`).

## Verification (Node 24.24.0, disposable PostgreSQL 16.14)

- **Before:** expanded ID-only **2 / B20**, with the observations above.
- **After:**
  - Default focused harness exit **0**, with 24 PASS lines. `checkVoiceKnowledge` now runs by default.
  - Expanded ID-only **0**; historical **2 / B07 only**.
  - Both modes: a single worker-style run gives READY with 2 passages; two overlapping runs give READY with exactly 2 passages; a wrong tenant changes nothing.
- **Unit:** full **360 files / 4,346 tests**. TypeScript, ESLint on changed files and `npm run lint:crm` pass.
- **Probe setup correction:** the first probe run used a fixture secret shorter than the service's 32-character minimum, so the stand-in service was never called. Fixed before measuring.
- **Smoke:** `voice-bot-knowledge-smoke`, run on a separate migrated disposable database with the target asserted first, passed its Q&A checks (indexing and re-indexing after an edit). It then **failed at** "an unknown site is reported as not found". The general outbound guard reports every DNS failure as "This destination is not allowed", so `addWebsite`'s mapping (`includes("resolved")`) can never produce `VOICE_BOT_KNOWLEDGE_URL_NOT_FOUND`.
  - This predates this slice; neither function was changed. It is handed to the phase A final gate.
  - It reproduced inside and outside the sandbox. The rerun outside the sandbox did only a DNS lookup of a `.invalid` name, with web pages stubbed by the smoke.
  - The smoke's website, document and catalogue sections did not run as a result. They share the replacement code covered by the native check, but are not separately verified here.
- **Cleanup:** generated databases/roles **0:0**; the smoke database was dropped; the cluster was stopped and deleted.

## Limits

- Real SQL/domain calls with a stand-in service only. No real voice service, Claude, browser or production run.
- Concurrent runs for **different** sources of one bot now serialize on the bot row. That is intended for the limit, and it lengthens queueing only while the voice bot is in use.
- Group 2 (service principals/grants) and release groups 3–7 remain open. **P0 incomplete; P1 not started.**
