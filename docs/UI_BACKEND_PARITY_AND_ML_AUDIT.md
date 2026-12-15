# CRM UI/backend parity and ML service audit

> **Implementation follow-up — 14 December 2026:** tenant branding and one tenant-owned CRM subdomain are implemented locally; live-domain acceptance is pending. Workspace profile reflow passed the tested viewport/theme scenarios. UI-03/R2-U19 was refined after tracing the intentionally fixed day/month/year backend/formatter policy; the redundant outgoing field is removed. See [branding handoff](TENANT_BRANDING_HANDOFF.md) and the consolidated UI backlog for exact checks and remaining work. This is not a whole-CRM or production acceptance claim.

> **Current revalidation — 14 December 2026:** the original dates, line numbers, counts and blanket status claims below describe historical snapshots. They are not the current completion record. See [UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md](UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md) for verified resolved findings, partial/open work, current route/file coverage and the next implementation plan. DONE-SOURCE means only the named source complaint is resolved, not browser or production acceptance. Tenant branding is the owner's first priority: workspace, tenant login and public forms, with tenant links and verified custom domains. This update changes documentation only.

Date: 2026-12-03. Repository: `crm`, branch `main`, HEAD `196c3e2`, **including the existing uncommitted phone-standardization work**.

**Document only. No implementation, migration, deployment, production training, settings change, or live customer communication was performed.** Findings describe the inspected working tree, not an attestation about the VPS.

## 1. Main conclusions

The CRM has substantial UI/API coverage. The main problem is incomplete behavior behind some controls, incomplete exposure of backend capabilities at the point of work, and an ML pipeline whose output is not yet reliable enough to present as a trusted conversion probability.

The most important confirmed problems are:

1. Five automation actions are selectable and publishable but have no execution implementation: distribution of leads/opportunities, commission calculation, awarding points, and evaluating badges.
2. Predictive-scoring fallback and auto-promotion choices are saved but do not control scoring execution. The objective selector does not change the training target.
3. Public forms offer required fields, conditional visibility, spam protection, notification emails, and duplicate-handling choices whose server-side behavior is incomplete or different from the UI promise.
4. The personal currency setting changes the symbol/unit used to display an amount without converting its value.
5. Notes editing/pinning, detailed activity editing, merge field selection, recommendation diagnostics, and several operational/customer-feedback views have backend support that is missing from the active screens or only partly exposed.
6. ML opportunity training uses the current stage to predict an outcome derived from that same stage. A synthetic test reproduced perfect holdout performance from this leakage; that is **not evidence of real predictive quality**.
7. ML candidates are compared on different populations, live scores can silently fall back to another algorithm, and score history can identify the wrong producing model version.
8. Python model loading lacks tenant/module artifact binding. A safe in-memory check accepted tenant A's model for tenant B. The endpoint is internally authenticated; this is not an unauthenticated public exploit.
9. ML failures are collapsed to `null`, while the Python health endpoint only returns `ok`. A green container or CRM worker heartbeat does not establish that Python training/scoring works.

Recommended order: fix false-success workflows and data/permission boundaries first; repair ML targets, evaluation and provenance before investing in more model complexity; then expose the useful backend capabilities in existing screens.

## 2. Scope, method and limits

### What was inspected

- Main CRM under `src/app/dashboard`, `src/app/platform-admin`, public CRM pages, `src/components`, API handlers, repositories, server services, worker/job integration, and deployment configuration.
- All nine Python files in `ml-service/app`, its dependency pins, Dockerfile, configuration and CRM client integration.
- Existing audit/plan documents as leads for investigation, followed by checks against current source. A plan/checklist entry was not treated as proof of implementation.
- Inventory: **114 page routes**: 90 dashboard, 15 platform-admin, nine other/public/auth routes; **665 API route files**, with 882 conventionally declared HTTP handler functions; **1,010 statically identifiable UI `apiFetch`/`fetch` call sites**.

The route comparison initially produced 134 API paths without an exact literal UI match. These are **not 134 missing screens**: dynamic resource helpers, download links, event streams, report-key routing, provider callbacks and worker endpoints account for many. The remaining concrete product gaps are described below. Three apparently missing UI paths and one apparent method mismatch were checked manually and resolved as template/query-suffix matching limitations, not confirmed broken routes.

### Evidence labels

- **Source-confirmed:** traced through UI, route and server/repository code. No production mutation was used to demonstrate it.
- **Locally reproduced:** a specific read-only or isolated synthetic check was run, described in section 7.
- **Partial exposure:** some UI exists, but an important backend operation, option, or diagnostic is absent from the relevant screen.
- **Intentional API-only:** provider/worker/developer interface that should not automatically become an end-user page.
- **Needs live verification:** cannot establish current VPS/provider behavior from local source.

Priorities: **P0** = material false-success, data integrity, or prediction-validity blocker; **P1** = high user/operational impact; **P2** = useful completion or lower-impact gap. These are audit priorities, not instructions to disable anything now.

This was a source and targeted runtime audit, **not a fresh visual/browser regression of every screen or every permission role**. Mobile findings below are source-confirmed behavior differences. Separate Unnati Vidya CMS/site and `apps/web` are outside this CRM audit. The voice-bot CRM screens/APIs were inventoried; a second full audit of the separate `voice-bot` Python service was not substituted for the requested ML-service review.

## 3. UI promises with missing, misleading or incomplete backend behavior

### U01 — P0 — Five automation actions silently perform no action

> **14 Dec UI recheck: DONE-SOURCE.** All five formerly missing automation actions now have execution branches in automations-postgres.ts; no new runtime/provider certification. Next: UI-17 in the consolidated plan.


**UI:** `src/app/dashboard/automations-v2/[id]/builder-shared.tsx:26` offers `distribute_lead`, `distribute_opportunity`, `calculate_commission`, `award_points`, and `evaluate_badges`. Its help text explicitly promises commission/point/badge effects.

**Backend:** `src/lib/repositories/automations-postgres.ts:1153` permits these types when saving/publishing. `executeAutomationAction` at line 310 has no branch for any of them and reaches its end without throwing. The live executor at line 1107 invokes it and continues; the step log starts as completed. The separate commission/gamification/badge implementations have tests but no production callers in `src`/`scripts`.

**Impact:** a workflow can appear successful while no owner distribution, commission or rewards are produced. Standalone helper tests do not protect the actual builder-to-executor path.

**Required completion:** connect each supported type to its implementation, with explicit result/error output and idempotency; reject any unimplemented type at publish and execution. Verify real side effects for each palette action, not only save/test-log success. Existing automatic distribution on lead creation does not implement the separate automation action.

### U02 — P1 — Scoring controls save without changing execution

> **14 Dec UI recheck: OUTSIDE UI.** Saved scoring controls require current execution/provenance tests; do not mark backend behaviour fixed from UI. Next: UI-17 in the consolidated plan.


**UI:** fallback (`RULE_SCORE`, `ZERO`, `KEEP_EXISTING`), approval (`MANUAL`, `AUTO_PROMOTE_IF_BETTER`) and objective selectors: `src/app/dashboard/settings/automation/lead-scoring/page.tsx:518,571,587`.

**Backend:** `src/lib/server/self-learning-scoring.ts:942` persists the choices. Searches through the execution paths find no consumption of `settings.fallbackMode`, `settings.approvalMode`, or `lowConfidenceFallbackRules`. `objective` selects/names a model record but is not passed as a distinct training-label definition to Python or the JS label builders.

**Impact:** choosing “keep existing” cannot be relied on during a Python outage, “auto-promote if better” does not deliver that policy, and “stall risk” does not train a stall-risk target.

**Required completion:** one explicit contract per control across JS and Python; hide unsupported choices until implemented. See ML02–ML06.

### U03 — P1 — Feature include/prohibit controls do not govern all scoring candidates

> **14 Dec UI recheck: OUTSIDE UI.** Scoring feature include/prohibit enforcement requires a dedicated ML/backend revalidation. Next: UI-17 in the consolidated plan.


**UI:** feature catalog Use/Sensitive/Prohibited switches at `lead-scoring/page.tsx:804`.

**Backend:** `featureControls()` at `self-learning-scoring.ts:686` creates exclusion keys and sends them to Python. JS feature construction, calibration, heuristic and logistic calculations continue using their fixed inputs. Python filters columns after feature extraction; a prohibited source can still be fetched/embedded before its column is dropped. Catalog profiling reads Node `ScoringFeatureSnapshot` values, so it does not inventory Python's entire custom-field/text-embedding matrix.

**Impact:** a prohibition in the UI is not an end-to-end “this data is not used/processed for scoring” guarantee. A JS fallback can still use an input excluded from the Python candidate.

**Required completion:** a shared feature manifest keyed by module, consistent exclusion before extraction and inference, and catalog coverage of the actual producing model. Define whether “Sensitive” is an annotation or an enforced policy; label it accordingly.

### U04 — P0 — Public-form field rules are primarily browser validation

> **14 Dec UI recheck: DONE-SOURCE.** forms-postgres.ts now calls shared checkFormSubmission; public renderer also validates. Original browser-only claim superseded. Next: UI-19 in the consolidated plan.


**UI:** required/type checks and conditional tab/section/field visibility in `src/components/forms/public-form-renderer.tsx:117,190`.

**Backend:** `src/lib/repositories/forms-postgres.ts:573` accepts submission data, splits mappings and writes records without evaluating the published required/visibility/type schema. `splitFormPayloadByModule` also accepts dotted module fields outside the configured field list. Client `_context` is used to select records for updates. `src/app/api/public/forms/[identifier]/submit/route.ts` only checks that a body exists before dispatching. The new shared phone validator is a real server-side exception; it does **not** validate all other form fields.

**Impact:** required fields and hidden-field restrictions can be bypassed; untrusted context/mappings can affect existing records. Browser-only restrictions are not a public submission boundary.

**Required completion:** validate the published schema server-side; reject unauthorized mappings/context; separately authenticate internal placement submissions. Enforce visibility, required values, supported option membership and field types before writes. Retain the phone validation already implemented.

### U05 — P1 — “Always create new lead” and “Skip” do not match duplicate submission behavior

> **14 Dec UI recheck: DONE-SOURCE.** Explicit CREATE/UPDATE/SKIP handling now exists in forms-postgres.ts, retaining blocking duplicate rules. Next: UI-19 in the consolidated plan.


**UI:** `src/components/forms/form-editor.tsx:1391` offers CREATE = “Always Create New Lead”, UPDATE and SKIP.

**Backend:** `forms-postgres.ts:609` resolves an existing lead by exact email before considering the action. CREATE then does not create a new lead; only UPDATE has a separate branch at line 647. SKIP still continues into opportunity/activity/task processing and submission logging after a match. `FormSubmission` is written with `isDuplicate: false` and `duplicateLeadId: null` regardless of that match.

**Required completion:** define and implement all three outcomes explicitly, use the agreed normalized identity/duplicate rules, and record truthful duplicate/skip statistics. Skipping a lead and skipping the entire submission are different policies and need explicit copy.

### U06 — P1 — Spam-protection switch does not activate a spam check

> **14 Dec UI recheck: DONE-SOURCE.** Public honeypot and server-side configured spam check exist; this is not a claim of comprehensive bot prevention. Next: UI-19 in the consolidated plan.


**UI:** `form-editor.tsx:1373`; the setting defaults on.

**Backend:** `spamProtection` is read/stored in `forms-postgres.ts`, but no submit-time spam evaluation consumes it; every processed submission gets `spamScore: 0`. Rate limiting is present, but is a separate per-form submissions/hour mechanism.

**Required completion:** implement and describe the actual anti-abuse mechanism, or remove the switch and spam-rate claims until supported. Do not equate this with “rate limiting absent.”

### U07 — P2 — Form notification-email field has no sending workflow

> **14 Dec UI recheck: SUPERSEDED.** Nonfunctional notificationEmails setting is intentionally ignored/removed; no email workflow should be claimed. Next: UI-19 in the consolidated plan.


**UI:** `form-editor.tsx:1358` captures `notificationEmails`.

**Backend:** repository-wide references only show editor initialization and editing; no submission notification job consumes that setting.

**Required completion:** queue notifications after a successful commit, with validated recipients, retry/status visibility and an explicit template, or remove the field.

### U08 — P1 — Currency override relabels money without conversion

> **14 Dec UI recheck: DONE-SOURCE.** Active preferences no longer override currency; display uses tenant currency. Next: UI-18 in the consolidated plan.


**UI/backend bridge:** `src/components/account/personal-preferences.tsx:223` saves an override; `src/providers/general-settings-provider.tsx:29` applies it; `src/lib/display/format.ts:24` formats the unchanged numeric amount in that currency.

**Impact:** the same stored amount can be shown as rupees to one person and dollars to another. No exchange-rate conversion or stored amount currency supports the change.

**Required completion:** remove the personal currency-unit override or implement explicit amount currency plus conversion policy. Locale/number grouping can remain personal.

### U09 — P1 — Admin-only settings UI is stronger than some API authorization

> **14 Dec UI recheck: PARTIAL.** Tenant-admin guard reconciliation has landed in Phase A; no blanket recertification of all API families in this UI task. Next: UI-14 in the consolidated plan.


**UI:** `src/app/dashboard/settings/layout.tsx:15` restricts Settings to Tenant Admin.

**Backend example:** PUT `src/app/api/lead-scoring/self-learning/settings/route.ts:23` requires a current user and tenant, then `updateScoringSettingsForTenant` checks module entitlement, not tenant-admin authorization. Promotion similarly checks tenant/module rather than a role in its service path. The shared `requireCurrentUser` module-permission check does exist, but `src/lib/module-access.ts` does not map `/api/lead-scoring` to an admin-only API prefix, so it does not close this specific gap.

**Impact:** hiding a page does not enforce the advertised administrative boundary. This was source-traced, not exercised by mutating a rep's settings.

**Required completion:** audit mutations using the same authorization policy advertised by their screens; add negative role tests. The recently tightened general-settings PATCH must not be used as proof that all settings routes are protected.

### U10 — P1 — Mobile Call does not use the configured CRM call action

> **14 Dec UI recheck: OPEN.** Lead bottom Call still uses phoneTel anchor; desktop configured call action does not automatically reach it. Next: UI-06 in the consolidated plan.


**UI:** mobile bottom bars in `src/app/dashboard/leads/[id]/page.tsx:395` and `opportunities/[id]/page.tsx:369` use `tel:`. Desktop configured calling uses `src/hooks/use-click-to-call.ts`.

**Impact:** the mobile action opens the device dialer instead of the configured provider route, and bypasses the CRM click-to-call path's logging/compliance checks. An external phone call should not be described as a CRM-controlled provider call.

**Required completion:** use the configured call action consistently or clearly label a separate “Call on this device” fallback and its logging limits.

### U11 — P1 — Outcome dialog is not tied to the selected/last provider call

> **14 Dec UI recheck: PARTIAL.** ActiveCallProvider/inbound popup pass callLogId; unbound manual record logging still needs explicit call-selection policy. Next: UI-06 in the consolidated plan.


**UI/backend:** `LogCallOutcomeDialog` accepts a `callLogId`, but record-page callers only supply lead/opportunity IDs; the call-center dialog at `src/app/dashboard/call-center/page.tsx:591` also omits it. `src/hooks/use-click-to-call.ts` does not retain a current-call context for the outcome flow.

**Impact:** the agent can record a disposition against a record without reliably associating it with the provider call/recording being discussed.

**Required completion:** preserve call identity from initiation, popup and call rows; pass it to outcome capture, display the call being updated, and provide an explicit manual/unlinked option.

### U12 — P2 — Lead quick-preview Edit is inert

> **14 Dec UI recheck: SUPERSEDED.** Old lead-quick-view file removed; current list uses RecordPreview/edit flow. Next: UI-06 in the consolidated plan.


**Evidence:** the active Leads list mounts `RecordPreview`; `src/components/common/record-preview.tsx:111` renders Edit with no handler. Its declared opportunity/activity variants also have no loading implementation; current production usage found is lead-only.

**Required completion:** wire lead editing or remove the button; implement other variants before exposing them. Do not count unused variants as currently broken opportunity screens.

### U13 — P1 — Tenant-configurable statuses are absent from several builders

> **14 Dec UI recheck: PARTIAL.** Workspace-status hooks/options now reach Smart View/condition paths; verify all builders, especially core metadata form. Next: UI-05 in the consolidated plan.


**Evidence:** hard-coded status options remain in `src/components/forms/form-editor.tsx:197`, `src/app/dashboard/automations-v2/[id]/builder-shared.tsx:76`, `src/app/dashboard/lists/page.tsx:29`, and `src/app/dashboard/reports/_components/custom-report-builder.tsx:31`. Backend lead-status definitions and the Leads status picker support tenant-defined statuses.

**Impact:** a workspace can configure “Counselled” or “Application started” but cannot consistently select it in forms, lists, report filters and automation settings. A preset can also refer to a status the workspace does not use.

**Required completion:** use scoped metadata/status definitions everywhere, including label display and validation of archived options.

### U14 — P1 — Opportunity creation only exposes the newest 100 leads

> **14 Dec UI recheck: DONE-SOURCE.** OpportunityForm uses searchable RecordPicker instead of the fixed first-100 Select. Next: UI-07 in the consolidated plan.


**Evidence:** `src/app/dashboard/opportunities/opportunity-form.tsx:82` loads `/leads?limit=100` into a plain Select. The lead API already supports server search/paging and the repository has a reusable record picker.

**Impact:** the backend can create an opportunity for an older visible lead, but the UI cannot find it. A preselected lead outside that slice can appear blank.

**Required completion:** server-searching lead selection, independently resolving the selected ID, with permission-aware results.

### U15 — P2 — Recommendation button labels promise direct channel actions, but execution creates tasks

> **14 Dec UI recheck: VERIFY.** NBA labels versus actual task/channel execution must be tested before declaring recommendation completion. Next: UI-17 in the consolidated plan.


**Evidence:** `src/components/next-best-action/nba-panel.tsx:28` labels recommendations “Call this lead”, “Send an email/WhatsApp/SMS”; `src/lib/server/next-best-action.ts:710` deliberately creates a task for those channel actions instead of sending/dialing.

**Assessment:** avoiding an unexpected customer send is sensible; the mismatch is the implied outcome. **Required completion:** label the action “Create a … task”, or open a composer/call confirmation that explicitly performs the intended action. Show the resulting task link.

### U16 — P1 — Model-promotion text overstates the live-score boundary

> **14 Dec UI recheck: OUTSIDE UI.** Model promotion/live producer contract is not repaired or certified by this UI review. Next: UI-17 in the consolidated plan.


**Evidence:** `lead-scoring/page.tsx:652` says nothing changes live until promotion. `self-learning-scoring.ts:1675` uses the fresh candidate when no version has been promoted and writes live scores during recompute. Quality status is calculated after score writes; promotion at line 1195 does not enforce the quality result.

**Required completion:** make first-run, failed-quality and promotion behavior agree with the UI, with a visible distinction between candidate evaluation and live scoring. See ML04.

## 4. Backend capabilities missing from UI, or only partly exposed

These findings distinguish **backend-only service helpers**, **API options without controls**, and **actions available elsewhere but missing in context**. They are not all requests for new standalone pages.

| ID / priority | Backend capability and evidence | Current UI gap | Proposed exposure and acceptance condition |
|---|---|---|---|
| B01 / P1 | PATCH/DELETE `/api/notes/[id]`, POST `/api/notes/[id]/pin`; `src/components/common/notes-panel.tsx` contains mutation UI but has no active import/caller. | Active record feed uses `Timeline` and has no equivalent edit/delete/pin controls. | Per-note menu in the actual feed; author/permission checks, confirmation where needed, and visible edited state. |
| B02 / P1 | PATCH `/api/activities/[id]` supports permitted notes/custom-field updates, with explicit system-activity restrictions. | Activities list chiefly exposes mark-complete and record navigation; record timeline has no editing entry point. | Edit allowed activity fields from list/timeline; do not offer unsupported deletion or editable system facts. |
| B03 / P1 | `dedupe-postgres.ts:463` accepts `fieldChoices` and applies them over default merge values. | `settings/data/duplicates/review-panel.tsx:143` sends only `matchId` and `survivorId`. | Compare values side by side and select retained values before merge; preview linked-record effects. Unmerge already has a UI and is not missing. |
| B04 / P2 | `next-best-action.ts:687`, `getDecisionLogForRecord`, reads chosen candidates and suppression reasons. | No production caller/API/UI for this helper; a missing recommendation is difficult to explain from a record. | Permission-aware “Why these recommendations?” panel showing suppression, cooldown and eligibility decisions. |
| B05 / P2 | `marketing-journeys.ts:530`, `listAttributionTouchesForRecord`. | Aggregate attribution reports exist, but a record's touch sequence is not exposed through this helper. | Attribution section on lead/opportunity, linking to campaign/journey and explaining the selected credit model. |
| B06 / P1 | `marketing-journeys.ts:871`, topic-level `MarketingPreference` read/write helpers; journey processing can write preferences. | No topic preference-center route/control found; existing channel consent/suppression is a separate UI and data model. | Read/edit topic preferences in context and, if required, a token-protected public preference center. Respect stronger channel opt-outs. |
| B07 / P1 | `RecordScore`/feature snapshots persist a model version; `self-learning-scoring.ts:994` score listing omits producing `modelVersionId` and algorithm. | A rep cannot establish which model actually produced a score; version-admin screens do not resolve per-record fallback/provenance. | Return and show actual producer/version, scoring time, fallback/degraded reason and relevant data version. First fix ML05/ML06 so the displayed value is truthful. |
| B08 / P2 | Scoring settings persist `qualityThresholds` and expose them via settings API (`self-learning-scoring.ts:950`). | No dedicated threshold controls found in the scoring settings page. | Validated minimum holdout/Brier/lift controls with sensible bounds, explanations and enforced promotion behavior. `lowConfidenceFallbackRules` should only receive UI once executable. |
| B09 / P2 | `sessions.ts:205`, `listLoginHistoryForUser`, includes revoked/expired sessions. | Security UI exposes active sessions/trusted devices; My activity is record-change activity, not a historical sign-in view. | A bounded historical sign-in list with device/time/status; keep security details scoped to self/admin permissions. |
| B10 / P2 | `case-survey-postgres.ts:134`, `listCaseSurveyResponsesForTenant`; public survey submission is implemented. | Case analytics exposes aggregate CSAT, but no response/comment review interface was found using the response-list helper. | Filtered CSAT response list and case link, especially low ratings requiring follow-up. Do not duplicate aggregate reporting. |
| B11 / P2 | `knowledge-base-postgres.ts:187`, `getKnowledgeBaseArticleFeedbackSummary`. | Cases submit article helpfulness, but the summary helper has no production caller or author-facing quality view. | Helpful/unhelpful counts and feedback review in the existing service-desk knowledge editor. |
| B12 / P1 | Applications link lead/opportunity/program data; application options and creation APIs are present. | Lead record tabs omit Applications/Cases; there is Create case but no corresponding application flow. Application detail (`applications/[id]/page.tsx`) has no direct student/opportunity links or contact actions. | Start/view applications from lead/opportunity with prefilled relationships; show stage/document state and links back. This is contextual exposure, not “applications have no backend.” |
| B13 / P2 | Bulk lead/opportunity deletion exists and works through list actions. | Record-page menus do not expose a direct delete action. | Permission-aware record delete/archive action with the same policy as the list; avoid inventing soft-delete semantics where the backend does not provide them. |
| B14 / P1 | Python availability, training outcome and actual prediction coverage can be determined by service calls/run data, but no consolidated diagnostic contract exists. | Admin scoring page shows versions/metrics; Platform health reports DB/Redis/workers, not authenticated ML readiness or fallback coverage. | A read-only ML diagnostics section: configured/reachable/authenticated/model-ready, last actual Python success/error, rows scored/fallback and artifact accessibility. Requires backend telemetry, so this is a partial capability rather than a ready-made missing page. |

### Deliberately excluded false positives

- **Lead/opportunity sharing already has UI:** `RecordShareDialog` is mounted from both record pages. Generic route construction explains why literal endpoint scans initially miss it.
- **Related tasks/playbooks already have UI:** record pages mount `RelatedTasksPanel` and `ApplyPlaybookDialog`.
- **Case SLA pause/resume already has UI:** `cases/[id]/page.tsx:98` constructs the endpoint dynamically.
- **NBA approve/reject already has UI:** `nba-pending-approvals-panel.tsx` builds the action path dynamically.
- **Partner profile-change approvals already have UI/backend integration:** the partner self-service component submits requests and `approval-inbox.ts` queries/decides them. An unused convenience listing helper is not proof that the workflow is absent.
- **Catalog/type-field updates, invoice downloads/templates, marketplace review actions and report-key endpoints** have generic callers or links; a missing exact URL literal does not establish a missing interface.
- **Phone controls and generic messaging config persistence were recently implemented.** The older findings “no user phone input”, “public form phone is text-only” and the prior `publicConfig`/`config` save mismatch must not be reopened from stale documents.

## 5. ML service: what is wrong and what is already sound

### Current data path

CRM scoring settings → Node `ml` worker/recompute → JS heuristic + JS logistic candidates → optional Python `/train` GBT candidate → candidate comparison → scoring with promoted model or first-run candidate → feature snapshots/record score/history → CRM score panels, list score and NBA.

Python `/score` reloads a persisted joblib artifact and re-extracts the current lookback cohort. NBA additionally calls Python `/nba-score-batch`, which fits small models on demand. Groq/AI Assistant and the voice-bot conversation engine are separate systems; working Groq credentials do not validate this service.

### Detailed findings

| ID / priority | Confirmed defect and evidence | Consequence | Required design change |
|---|---|---|---|
| ML01 / P0 | Outcome leakage: `ml-service/app/features.py:480` derives opportunity label from current won stage and includes current `stageName`. Related stage/commission/text/activity features are also drawn from the present, without an as-of prediction cutoff. Node stage/status calibration uses current outcome-associated fields too. | The model can recognize an already won record instead of predict future wins. Local synthetic stage-only training produced Brier 0.0 / accuracy 1.0 on 61 holdout rows. | Build timestamped, pre-outcome feature snapshots and labels separated by a prediction horizon. Remove direct outcome/proxy leakage; test leakage invariants on every candidate. |
| ML02 / P1 | Unresolved cases are negatives; split is by hashed record ID, not time. Lead label is “has an opportunity”; opportunity label is current won stage (`features.py:319,480`; `model.py:31`). | Fresh/open records are treated as failures before they mature, and evaluation does not measure future-period performance. | Define matured lead cohorts and a closed/outcome horizon; use out-of-time validation. Explicitly distinguish enquiry conversion, opportunity creation, admission/fee conversion, win probability and stall risk. |
| ML03 / P1 | Node samples newest 2,000 leads/opportunities and capped related data (`self-learning-scoring.ts:1489`); Python reads the entire lookback cohort (`features.py:214,383`). `model.py`'s “identical split” claim is therefore insufficient. | Candidate Brier scores are not comparable once datasets differ. | One snapshot/cohort/holdout-ID manifest for all candidates; persist counts and cohort hash and refuse incompatible comparisons. |
| ML04 / P1 | First recompute uses an unpromoted fresh candidate (`self-learning-scoring.ts:1675`). Score writes occur before run quality status is recorded (`:1778`). Promotion (`:1195`) neither reads nor enforces quality status/thresholds. | Failed or unreviewed candidates can influence live data despite the UI's approval promise. | Separate evaluation from live scoring; gate first use and promotion on required quality checks, with explicit audited override only if supported. See U02/U16. |
| ML05 / P1 | Scoring can load the previously promoted calibration/model (`:1679`) but `persistScore` receives the new candidate `modelVersionId` (`:1690,1757,1921`). | Audit history and explanations can attribute a score to a model that did not produce it. | Track candidate version and producing version separately; persist actual algorithm/version/cohort per score. |
| ML06 / P1 | Python `/score` only returns lookback-cohort predictions (`model.py:340`). Node also scores older leads, falling through to heuristic when the prediction map lacks an ID. A promoted GBT outage similarly results in null predictions. | One recompute can mix algorithms invisibly; score changes are not a faithful application of the selected model. | Define score coverage separately from training lookback; explicit missing-prediction/degraded policy, implement KEEP_EXISTING and store fallback provenance. |
| ML07 / P1 | `ml-service-client.ts:49` returns null for unconfigured, HTTP 401/500, timeout and parsing/network failure. Python `/health` (`main.py:17`) only returns `ok`; CRM `system-health.ts` does not test authenticated Python readiness. | A silently skipped Python candidate can look like a successful scoring run or healthy deployment. | Typed failure reasons, structured logs/metrics and readiness covering DB access, model load, artifact read/write and a bounded authenticated synthetic inference check. Preserve intentional optional-service behavior with a visible degraded state. |
| ML08 / P1 | Feature governance is not shared across JS/Python (U03). Python extracts/embeds before `_prepare_matrix` drops columns (`model.py:257,267`), and exclusion keys are combined across module catalog rows. | Prohibited data can still be processed, and settings can affect different candidates/modules differently. | Enforce a module-specific manifest before extraction, training and scoring; define handling when an already promoted model needs a newly prohibited feature. |
| ML09 / P1 | Explanations/confidence do not identify the actual model's prediction mechanics. Confidence is historical count/minimum capped at 100 (`self-learning-scoring.ts:732,811`); drivers remain heuristic inputs even for GBT/logistic (`:759,842`). | “100% confidence” can mean merely enough historical rows; displayed drivers can explain a different algorithm. | Rename coverage statistics, add calibrated uncertainty/limitations, and compute explanations for the producing model. Expose actual feature/version information (B07). |
| ML10 / P2 | “Duplicate risk” is missing-contact/status arithmetic (`:742`), and suggested close date is today plus a fixed risk-adjusted duration (`:823`). | Product labels imply learned duplicate/date estimates that are not implemented. | Relabel or replace with actual dedupe matches and validated stage-velocity/date models. Do not use these as decision-grade probabilities. |
| ML11 / P1 | Python can train from 20–25 records while normal extraction adds 1,536 text dimensions plus tabular/custom/activity features (`model.py:21,258`; `features.py:372`). Importance does five permutation repeats across all columns (`model.py:238`). | Sparse outcomes and high-dimensional inputs can produce unhelpful or unstable models and expensive evaluation. | Set evidence-based minimum matured positives/negatives, compare a base-rate baseline, reduce/select features on training data, calibrate separately, and cap explanation work. Estimator defaults include their own behavior; this audit does not incorrectly claim early stopping is universally disabled. |
| ML12 / P1 | Full-cohort extraction loads bodies/texts and embeddings in memory, without a row/token budget or persisted embedding cache (`features.py:213–376`; `embeddings.py:41`). | Large tenants can consume substantial CPU/RAM and exceed the client's fixed 120-second deadline. | Bounded async jobs, batching/sampling, cached embeddings keyed by content/model version, progress and cancellation. Benchmark using representative tenant sizes. |
| ML13 / P1 | Python synchronous endpoints have no service-level training semaphore/resource policy. Node timeout aborts waiting, not the Python computation. Compose has no ML-specific CPU/memory limits. NBA requests can also arrive outside the background ML queue. | Concurrent or retried work can compete with CRM/DB on the VPS. Node queue limits alone do not bound every Python request. | Service-level concurrency/admission limits, queue-backed job IDs, cooperative cancellation/time budgets and isolated resources. |
| ML14 / P1 | `/score` accepts a storage key without tenant/module-prefix checks and calls `joblib.load` (`model.py:331–336`). The storage root traversal guard does not bind a valid key to a tenant. A safe in-memory reproduction loaded tenant A's artifact while scoring tenant B. | Cross-tenant/model mix-ups; untrusted pickle/joblib bytes would be code-execution capable if an attacker also gains the authenticated internal path and suitable file placement. Those prerequisites matter. | Validate tenant/module/path and bundle metadata, use integrity-verified artifacts, restrict artifact directories and avoid deserializing untrusted formats. Retain the existing root path guard. |
| ML15 / P1 | ML service uses the CRM database URL and shared writable `app-storage` volume (`deploy/vps/docker-compose.yml:128`). Query isolation is hand-written tenant predicates; actual deployed DB-role grants were not inspected. | The service is entrusted with wider data/storage access than feature reads and its own artifacts require. | Dedicated read-only DB role for needed tables, tenant-scoped access policy where practical, separate writable model storage and least privilege. Do not claim a production role's exact permissions without checking them. |
| ML16 / P2 | Train/score write `/tmp/<uuid>.joblib` and never remove it (`model.py:312,333`). Each Python candidate writes a permanent artifact even when Node selects another algorithm; no cleanup for these paths was found. | Temporary files and unreferenced candidate artifacts accumulate. | In-memory serialization/guaranteed cleanup; artifact registry and retention that preserves referenced/promoted/rollback versions. |
| ML17 / P1 | Request models use unconstrained strings/integers/lists (`main.py:22–47`). Synthetic construction accepted empty tenant, unsupported module, negative lookback/minimum. | Invalid authenticated requests reach expensive work or inconsistent errors rather than clear contract failures. | Module enums, tenant identifiers, bounded lookback/sample/candidate counts, finite numeric features and body-size limits. Add response schemas too. |
| ML18 / P1 | NBA retrains logistic models per action type per request on up to 500 historical recommendations (`nba.py:56–85`). ACCEPTED and COMPLETED share a positive label. Empty record recommendation GET lazily generates and can await Python (`api/next-best-action/recommendations/route.ts:25`). | User-facing waits up to the shared 120-second timeout; clicks are confused with completed or successful business outcomes, and shown-only history creates selection bias. | Serve cached recommendations quickly, refresh asynchronously, train versioned models on a schedule, and distinguish acceptance, task completion and downstream outcomes. Add cold-start baselines and evaluation. |
| ML19 / P2 | Feature/schema consistency gaps: `_custom_field_matrix` receives but does not use `object_name`; top-category collapse is recomputed per frame (`model.py:223`); `EMBEDDING_DIM=384` is fixed while model name is configurable (`embeddings.py:13`). | Potential cross-object key ambiguity, category remapping differences, and failure if a configured embedding model has another output dimension. | Resolve custom fields by object/type, persist preprocessing/vocabulary with the model, and validate/store the actual embedding dimension/model revision. |
| ML20 / P1 | Rule scoring and predictive scoring both write `Lead.score` (`admin-modules.ts` rule recompute; `self-learning-scoring.ts:1692`). `RULE_FALLBACK` can present the existing point score as conversion probability (`:753`). | Meaning of a list/filter score depends on the last writer; a rule point total is not a calibrated probability. | Separate rule score, predictive probability and manual override/source. Make list/filter/automation references explicit. |
| ML21 / P2 | No Python ML tests/ML-specific CI job were found. CI Python testing is for `voice-bot`. Image runs as root, embedding weights are fetched without a pinned revision, and training lacks structured stage/timing metrics. Dependency pins exist but there is no reproduced Docker build in this audit. | Failures in features, train/serve parity, model loading and image/runtime compatibility can escape the Node test suite. | Add isolated Python tests and Docker integration checks, non-root image, pinned embedding revision and reproducible dependency/image builds. Version age alone is not a vulnerability finding. |

### Things confirmed sound

- ML service is internal-only in Compose, without a published host port, on segmented DB/ML networks.
- Its environment is explicitly narrowed; it is not handed the entire CRM secret set through a blanket env file.
- Missing `ML_SERVICE_SECRET` causes startup failure; protected endpoints require the secret. `/health` is intentionally unauthenticated. A constant-time secret comparison would still be a useful small hardening change.
- Feature-query values are parameterized and the inspected extraction queries carry tenant predicates. **All 47 exercised query shapes passed local schema planning.**
- Storage path resolution prevents traversal outside the configured root.
- Recompute is worker-backed; version storage, manual override handling, model review UI and an explicit optional-service fallback foundation exist.
- Local installed dependencies imported successfully: FastAPI 0.115.6, NumPy 2.2.1, pandas 2.2.3, scikit-learn 1.6.0, joblib 1.4.2, sentence-transformers 3.3.1 and psycopg2 2.9.10. This does not establish Docker/VPS readiness.

## 6. Coverage matrix across CRM modules

“Connected” below means UI and backend counterparts were found in source, not that every browser/role/provider journey was rerun. Findings in sections 3–5 take precedence over broad module status.

| Area | UI/backend connection found | Remaining parity/operational concern |
|---|---|---|
| Login, password/reset, MFA, sessions | Auth pages, account security, session and MFA routes | Historical login view B09; exhaustive role/browser regressions still required. |
| Dashboard/widgets/layouts | Dashboard manager, widgets, saved layouts/tabs, versions/export routes | Dynamically formed widget/download URLs are legitimate; no “backend-only” finding from literal mismatch. |
| Leads/fields/statuses/phone | Lists, detail, create/edit, custom fields, bulk, shared records, phone settings/review | U10–U14; contextual applications/cases B12; note/activity operations B01/B02. |
| Opportunities/types/stages | List/board/detail, type-specific stages/fields, sharing, history, bulk | Newest-100 lead selector U14; mobile calling U10; record deletion context B13. |
| Activities/notes/history | Creation, timeline, notes, record history APIs | B01/B02; do not expose editing of system facts prohibited by the backend. |
| Tasks/queues/playbooks/SLA | Tasks list/calendar, record tasks, queue management, playbooks and usage | Core surfaces connected; `/task-playbooks/applications` alone is not proof a screen is missing because contextual usage APIs exist. |
| Lists/saved views | Smart/static lists, saved-view governance/sharing | Status metadata consistency U13; saved-view sharing is separate from record sharing and is already surfaced. |
| Forms/placement/public capture | Builder/drafts/publish/versions, public/placement renderers, submissions and analytics | U04–U07 and U13 are material runtime/contract gaps. |
| CSV import/export | Preview/jobs/approval, templates, export queue/signed download/rules | New phone validation and format migration present. Callbacks/download routes intentionally lack standalone screens. |
| Dedupe/unique rules | Rule editor, scan/review/merge/unmerge and audit | Merge field choices B03; “duplicate backend exists” does not mean inline creation-time duplicate preview exists. |
| Distribution | Rule sets, rules/conditions/targets/quotas, simulation/reassignment/fairness | Explicit automation distribution steps remain no-ops U01 despite the separate working distribution engine. |
| Rule/predictive scoring | Settings/rules/features/models/recompute, record panels/overrides/history | U02/U03/U09/U16 and ML01–ML21. |
| Next-best-action | Strategies/rules, record recommendations, pending approvals, response routes | U15, B04 and ML18; task creation differs from channel execution. |
| AI Assistant/reports | Provider settings/test, prompts, assist, message draft/confirm, NL report, usage | Separate from Python ML. No live Groq call or spend/approval mutation performed in this audit. Existing security audit remains relevant. |
| Email/SMS/WhatsApp | Providers/senders/templates/outbox/consent/suppression/snippets and send paths | Generic HTTP is not a native BSP adapter or two-way inbox. Personal `mailto:`/`wa.me` links bypass CRM sending history; completed API path does not log external personal-channel messages. |
| Marketing campaigns/cost/ROI | Campaign authoring/launch/status/audience, costs and ROI endpoints | Actual delivery still depends on channel connectors; no live campaign sent. |
| Journeys/attribution/preferences | Journey configuration/enrollment/version/simulation, aggregate attribution | B05/B06; topic preference data lacks a user-facing center. |
| Telephony/Plivo/recordings | Configuration/test, click-to-call, provider callbacks, recording access and call activity | U10/U11; actual callback delivery/recording ingestion requires live deployment/provider verification. |
| Call center/campaigns | Workspace queues, claim/release, availability, campaigns, callbacks/outcomes | Missing exact call identity in outcome flow U11. Health endpoint data is partly embedded into the workspace response. |
| Voice bots | Builder/providers/knowledge/fields/mapping/calling/calls/results/dashboard and internal session routes | UI/API presence is not a successful real call. Prior incident history is not proof the current deployed error persists; live test/log correlation remains necessary. |
| Applications/catalog/eligibility/documents | List/detail/workflow/eligibility/reminders, numbering and product catalog | Student/application navigation and initiation B12; application features are not merely a missing backend. |
| Service desk/knowledge/CSAT | Cases, replies/attachments, queues/macros/SLA, suggestions and public CSAT | B10/B11; SLA pause/resume is already surfaced. |
| Partners/commission/payout/invoices | Partner portal/settings/change requests, commission rules, payout cycles/approvals/invoices/disputes | Commission automation executor U01; invoice download helpers and dynamic endpoints are intentional. |
| Gamification | Rules/settings/points/badges/rewards/redemptions/leaderboard | Award/evaluate automation execution missing U01; existence of settings/ledger tests does not create earning events. |
| Approvals | General approval inbox, privileged-action settings, NBA approvals and platform review | Multiple inboxes are a discoverability concern; partner-change and scoring approvals are present, not wholly missing. |
| Reports/metrics/schedules | Standard report registry, custom builders, metrics/annotations, schedules/rollups | U08/U13 affect interpretation/configuration. Dynamic report-key routes should not be listed as unexposed APIs. |
| Marketplace/apps/sync | Catalog/install/permissions/mappings/sync/history, developer app actions/events, platform review | API-only app contracts/callbacks are valid; no claim of native integrations just because generic app machinery exists. |
| Tenant/workspace/admin | Settings, users/roles/teams/sales groups, modules, usage, audit/privacy/API keys, SCIM | U09 authorization consistency; SCIM is an identity-provider protocol, not missing end-user CRUD. |
| Platform operations | Tenants/config/modules, security/retention, schema, job health/dead letters, module health, impersonation review | B14; failed-jobs screen explicitly read-only, so retry is missing on both UI and backend rather than a hidden working capability. |

### Capabilities missing on both sides, not parity bugs

The inspected main CRM does not provide a completed native WhatsApp BSP/template-sync/media integration, a unified inbound WhatsApp/SMS/email conversation inbox, mailbox OAuth sync, or a calendar booking/invite integration. Generic HTTP senders, external links, case email and plans for these features are not implementations of those capabilities. Treat them as separate product work, respecting the earlier instruction that appointment booking was not required for the website.

Similarly, a read-only dead-letter list has no implemented retry/discard contract. A new Retry button alone would not complete it. Formal model drift monitoring and safe model promotion also need backend behavior/telemetry, not only additional charts.

## 7. Checks actually performed in this audit

| Check | Result | Limit |
|---|---|---|
| Read-only source inventory and UI request/handler matching | 114 pages, 665 API route files, 882 handler functions, 1,010 recognizable UI HTTP calls. Dynamic-match candidates manually inspected. | Does not execute authentication, provider calls, runtime feature flags or every control. |
| Source execution trace of automation palette/allow-list/executor | Five accepted action types lack implementations; standalone helpers lack production call sites. | No live workflow or financial/reward data changed. |
| Local ML dependency import | All seven principal dependency imports succeeded at the pinned installed versions. | Existing local venv uses Python 3.13; Docker targets Python 3.11. No clean image rebuild was run. |
| Read-only local SQL planning | `EXPLAIN` validated 47 query shapes from lead/opportunity extraction, using random synthetic tenant/record IDs and a read-only connection. Zero schema errors. | No real tenant records were trained/scored; no assurance about schema history on the VPS. |
| Synthetic feature extraction with text encoder stubbed | One lead produced 1,573 columns; one opportunity produced 1,571, without tenant custom fields/activity types. | Checks shape/data path only, not model quality or real text encoder performance. |
| Synthetic leakage demonstration | 300 stage-labelled rows; 239 training, 61 holdout; Brier 0.0, accuracy 1.0 using stage. | Demonstrates an exploitable target shortcut, not production accuracy. No inference on customer data. |
| Synthetic model ownership check | Existing score function accepted tenant A's in-memory artifact while called for tenant B; 300 synthetic predictions returned. | No malicious artifact, real tenant crossing, or unauthenticated request used. Confirms missing service-level binding. |
| Request-schema construction | Accepted empty tenant, unknown target module, negative lookback and negative minimum. | Pydantic object validation check; no expensive HTTP request submitted. |
| Working-tree change review | Only this audit document is intended to be newly changed by this task. | Earlier phone work and user-authored plans remain as they were. |

No full unit suite/build was rerun just to write this document. Earlier passing tests/builds are not recast as validation of the defects found here. No production access, database writes, installations, migrations, settings saves or external messages/calls were used. Temporary synthetic model files created by the local check were removed.

## 8. Proposed completion plan — not executed

### Phase 1: truthful actions and protected data boundaries

- [ ] Implement/reject the five unsupported automation actions (U01) and add end-to-end executor side-effect assertions.
- [ ] Enforce public-form schema, mapping and context rules; align duplicate and spam/notification behavior (U04–U07).
- [ ] Enforce administrative mutations server-side (U09).
- [ ] Correct misleading currency, channel-action and promotion behavior/copy (U08/U15/U16).
- [ ] Acceptance: no user-visible success without a performed/queued operation or an explicit skipped reason; no public or rep-side API bypass of the corresponding UI boundary.

### Phase 2: make predictive output trustworthy

- [ ] Agree label/horizon and timestamped cohorts; remove outcome leakage and use the same validation population for all candidates.
- [ ] Separate candidate evaluation, promotion and live inference; enforce configured fallback/quality policies.
- [ ] Fix producing-version provenance and merged/old-record/prediction-coverage policy; separate rule scores from probabilities.
- [ ] Apply feature prohibitions across extraction, all candidates, inference and the feature catalog.
- [ ] Acceptance: out-of-time results above a simple baseline on matured data, no prohibited features, no wrong model attribution, and a demonstrated KEEP_EXISTING outage test.

### Phase 3: ML service safety and operations

- [ ] Bind artifacts to tenant/module and verify integrity; constrain requests and database/storage privileges.
- [ ] Add bounded async training/inference, resource/concurrency limits, embedding cache and artifact retention.
- [ ] Add authenticated readiness and visible degraded/error states; decouple NBA generation from record GET latency.
- [ ] Add Python/Docker contract, auth, feature, cohort, leakage, artifact and resource-limit tests to CI.
- [ ] Acceptance: a representative large tenant stays inside the agreed budget; disconnect/auth/timeout/corrupt-artifact tests produce explicit recoverable outcomes and useful admin diagnostics.

### Phase 4: expose useful existing capabilities where users work

- [ ] Notes/activity editing, merge field choices and application links/creation (B01–B03/B12).
- [ ] Full searchable record selection, workspace status metadata and correctly linked call outcomes (U10–U14).
- [ ] Recommendation decision trace, attribution/topic preferences, CSAT/article feedback, score provenance and historical sign-ins (B04–B11).
- [ ] Acceptance: desktop/mobile and admin/manager/rep/partner journey checks; permission errors explain the next action without pretending data is empty.

### Phase 5: regression and deployment verification

- [ ] Build a capability register linking each control/action to route, authorizer, executor, worker, observable result and a meaningful contract test.
- [ ] Test routes by HTTP method and dynamic path, not just literal string matching; explicitly mark callback/internal/developer-only endpoints.
- [ ] Verify the VPS's deployed commit, schema ledger, ML image/dependency versions, internal URL/secret agreement, DB role and volume permissions without printing secrets.
- [ ] Run authenticated synthetic ML checks first, then consented provider sandbox/live checks separately. A healthy `/health` alone is insufficient.
- [ ] Update existing audit/checklist statuses only after implementation and evidence, preserving this report as the baseline.

No implementation approval is assumed by this document. It records the proposed work and acceptance conditions for a later change request.

## 9. Inventory appendices

The following generated source inventories make the audit boundary reviewable. API family counts include callback/internal paths and do not imply each requires a page. Page inventory records file-system routes, not role/entitlement availability.

### 9.1 API family inventory

| API family under `/api` | Route files | Declared handlers | Interface classification |
|---|---:|---:|---|
| `activities` | 4 | 5 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `activity-types` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `admin` | 7 | 8 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `agent-availability` | 3 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `ai` | 9 | 11 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `applications` | 10 | 14 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `approvals` | 2 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `archive` | 2 | 3 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `assignment` | 10 | 14 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `audit-logs` | 1 | 1 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `auth` | 11 | 14 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `automation-v2` | 12 | 15 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `badges` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `calculated-metrics` | 3 | 6 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `call-campaigns` | 5 | 8 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `call-center` | 1 | 1 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `call-dispositions` | 1 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `call-queues` | 4 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `call-scripts` | 4 | 6 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-attachments` | 1 | 1 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-inbound-addresses` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-macros` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-priorities` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-queues` | 3 | 5 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-sla-policies` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-statuses` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `case-types` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `cases` | 10 | 13 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `catalog` | 4 | 8 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `client-config` | 1 | 1 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `commission-rules` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `communications` | 15 | 23 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `custom-fields` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `dashboard-layouts` | 3 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `dashboard-tabs` | 12 | 16 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `dashboard-widgets` | 4 | 6 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `dedupe` | 8 | 8 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `disposition-groups` | 5 | 7 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `disposition-outcomes` | 1 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `exports` | 9 | 12 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `external-integrations` | 2 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `forms` | 10 | 13 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `gamification` | 5 | 6 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `gamification-redemptions` | 2 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `gamification-rules` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `gamification-settings` | 1 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `governance` | 8 | 10 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `health` | 1 | 1 | Operational/telemetry |
| `integrations` | 28 | 35 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `internal` | 4 | 4 | Protocol/internal/developer, with settings or related product surfaces |
| `knowledge-base` | 5 | 8 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `lead-lists` | 5 | 6 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `lead-scoring` | 11 | 17 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `lead-statuses` | 3 | 5 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `leads` | 7 | 10 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `marketing` | 21 | 27 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `marketplace` | 48 | 56 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `metadata` | 2 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `metrics` | 6 | 9 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `mfa` | 7 | 7 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `monitoring` | 1 | 1 | Operational/telemetry |
| `next-best-action` | 8 | 11 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `notes` | 3 | 5 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `notifications` | 2 | 3 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `onboarding` | 2 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `opportunities` | 8 | 12 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `opportunity-types` | 6 | 10 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `partner-invoices` | 3 | 3 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `partners` | 12 | 18 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `payout-cycles` | 3 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `payout-disputes` | 2 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `payout-settings` | 1 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `payouts` | 11 | 12 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `permission-templates` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `platform-admin` | 54 | 59 | Platform-admin UI plus operational actions |
| `privileged-action-requests` | 4 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `public` | 9 | 11 | Public form/survey/download/unsubscribe and media interfaces |
| `reports` | 55 | 62 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `roles` | 2 | 4 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `sales-groups` | 4 | 6 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `saved-views` | 7 | 10 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `scim` | 7 | 15 | Protocol/internal/developer, with settings or related product surfaces |
| `search` | 1 | 1 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `sessions` | 3 | 3 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `settings` | 21 | 33 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `task-playbooks` | 2 | 2 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `task-queues` | 3 | 3 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `tasks` | 11 | 15 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `teams` | 5 | 8 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `telephony` | 3 | 3 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `tracking` | 2 | 2 | Protocol/internal/developer, with settings or related product surfaces |
| `type-custom-fields` | 4 | 5 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `users` | 2 | 3 | Product/settings UI; includes dynamic helpers and some worker/callback paths |
| `v1` | 9 | 13 | Protocol/internal/developer, with settings or related product surfaces |
| `voice-bots` | 30 | 41 | Product/settings UI; includes dynamic helpers and some worker/callback paths |

### 9.2 Page route inventory

| Area | Route |
|---|---|
| Public/auth | `/bootstrap` |
| Public/auth | `/case-survey/[id]` |
| My account | `/dashboard/account/activity` |
| My account | `/dashboard/account/notifications` |
| My account | `/dashboard/account` |
| My account | `/dashboard/account/preferences` |
| My account | `/dashboard/account/security` |
| CRM workspace | `/dashboard/activities` |
| CRM workspace | `/dashboard/applications/[id]` |
| CRM workspace | `/dashboard/applications/numbering` |
| CRM workspace | `/dashboard/applications` |
| CRM workspace | `/dashboard/approvals` |
| CRM workspace | `/dashboard/automations-v2/[id]` |
| CRM workspace | `/dashboard/automations-v2` |
| CRM workspace | `/dashboard/call-center/campaigns/[id]` |
| CRM workspace | `/dashboard/call-center` |
| CRM workspace | `/dashboard/cases/[id]` |
| CRM workspace | `/dashboard/cases` |
| CRM workspace | `/dashboard/exports` |
| CRM workspace | `/dashboard/forms/[formId]` |
| CRM workspace | `/dashboard/forms` |
| CRM workspace | `/dashboard/leaderboard` |
| CRM workspace | `/dashboard/leads/[id]` |
| CRM workspace | `/dashboard/leads` |
| CRM workspace | `/dashboard/lists/[id]` |
| CRM workspace | `/dashboard/lists` |
| CRM workspace | `/dashboard/marketing/campaigns/[id]` |
| CRM workspace | `/dashboard/marketing/campaigns/new` |
| CRM workspace | `/dashboard/marketing` |
| CRM workspace | `/dashboard/my-points` |
| CRM workspace | `/dashboard/notifications` |
| CRM workspace | `/dashboard/opportunities/[id]` |
| CRM workspace | `/dashboard/opportunities` |
| CRM workspace | `/dashboard` |
| CRM workspace | `/dashboard/payouts` |
| CRM workspace | `/dashboard/reports/compare` |
| CRM workspace | `/dashboard/reports/custom/[id]` |
| CRM workspace | `/dashboard/reports/metrics` |
| CRM workspace | `/dashboard/reports/new` |
| CRM workspace | `/dashboard/reports` |
| CRM workspace | `/dashboard/reports/schedules` |
| CRM workspace | `/dashboard/reports/standard/[key]` |
| Workspace settings | `/dashboard/settings/access/partners/[id]` |
| Workspace settings | `/dashboard/settings/access/partners` |
| Workspace settings | `/dashboard/settings/access/provisioning` |
| Workspace settings | `/dashboard/settings/access/roles` |
| Workspace settings | `/dashboard/settings/access/sales-groups` |
| Workspace settings | `/dashboard/settings/access/teams/[id]` |
| Workspace settings | `/dashboard/settings/access/teams` |
| Workspace settings | `/dashboard/settings/access/users` |
| Workspace settings | `/dashboard/settings/analytics/annotations` |
| Workspace settings | `/dashboard/settings/analytics/data-catalog` |
| Workspace settings | `/dashboard/settings/automation/assignment-rules` |
| Workspace settings | `/dashboard/settings/automation/lead-scoring` |
| Workspace settings | `/dashboard/settings/automation/recommended-actions` |
| Workspace settings | `/dashboard/settings/automation/service-levels` |
| Workspace settings | `/dashboard/settings/automation/task-playbooks` |
| Workspace settings | `/dashboard/settings/calling/agent-capacity` |
| Workspace settings | `/dashboard/settings/calling/campaigns/[id]/analytics` |
| Workspace settings | `/dashboard/settings/calling/campaigns` |
| Workspace settings | `/dashboard/settings/calling/outcomes` |
| Workspace settings | `/dashboard/settings/calling/scripts` |
| Workspace settings | `/dashboard/settings/data/activity-types` |
| Workspace settings | `/dashboard/settings/data/catalog` |
| Workspace settings | `/dashboard/settings/data/duplicates` |
| Workspace settings | `/dashboard/settings/data/fields` |
| Workspace settings | `/dashboard/settings/data/lead-statuses` |
| Workspace settings | `/dashboard/settings/data/opportunity-types` |
| Workspace settings | `/dashboard/settings/integrations/marketplace` |
| Workspace settings | `/dashboard/settings/integrations` |
| Workspace settings | `/dashboard/settings/messaging/ai-assistant` |
| Workspace settings | `/dashboard/settings/messaging/frequency-limits` |
| Workspace settings | `/dashboard/settings/messaging/snippets` |
| Workspace settings | `/dashboard/settings` |
| Workspace settings | `/dashboard/settings/rewards/commission-rules` |
| Workspace settings | `/dashboard/settings/rewards/gamification` |
| Workspace settings | `/dashboard/settings/rewards/payout-cycles` |
| Workspace settings | `/dashboard/settings/security/api-keys` |
| Workspace settings | `/dashboard/settings/security/approvals` |
| Workspace settings | `/dashboard/settings/security/audit-log` |
| Workspace settings | `/dashboard/settings/security/export-rules` |
| Workspace settings | `/dashboard/settings/security/privacy-requests` |
| Workspace settings | `/dashboard/settings/service/desk` |
| Workspace settings | `/dashboard/settings/workspace/appearance` |
| Workspace settings | `/dashboard/settings/workspace/modules` |
| Workspace settings | `/dashboard/settings/workspace` |
| Workspace settings | `/dashboard/settings/workspace/phone-review` |
| CRM workspace | `/dashboard/tasks` |
| CRM workspace | `/dashboard/tasks/queues` |
| CRM workspace | `/dashboard/views` |
| CRM workspace | `/dashboard/voice-bots/[id]` |
| CRM workspace | `/dashboard/voice-bots` |
| Public/auth | `/f/[slug]` |
| Public/auth | `/forgot-password` |
| Public/auth | `/login` |
| Public/auth | `/` |
| Platform administration | `/platform-admin/audit-logs` |
| Platform administration | `/platform-admin/impersonation-review` |
| Platform administration | `/platform-admin/jobs` |
| Platform administration | `/platform-admin/marketplace` |
| Platform administration | `/platform-admin/module-bundles` |
| Platform administration | `/platform-admin/module-health` |
| Platform administration | `/platform-admin` |
| Platform administration | `/platform-admin/privileged-actions` |
| Platform administration | `/platform-admin/rate-limits` |
| Platform administration | `/platform-admin/retention` |
| Platform administration | `/platform-admin/schema-status` |
| Platform administration | `/platform-admin/security-policies` |
| Platform administration | `/platform-admin/tenants/[id]` |
| Platform administration | `/platform-admin/tenants` |
| Platform administration | `/platform-admin/usage` |
| Public/auth | `/public-form/[id]` |
| Public/auth | `/reset-password` |
| Public/auth | `/unsubscribe/[outboxId]` |

### 9.3 Related documents

- [Existing ML/AI/voice audit](product-readiness-audit/06-ml-ai-voice.md): useful background; recheck individual claims against current code.
- [Core UX audit](product-readiness-audit/04-ux-core.md) and [frontend audit](product-readiness-audit/03-frontend.md): broader design/code concerns, not proof of a currently absent capability.
- [Phase A stop-ship plan](PHASE_A_STOP_SHIP_PLAN.md): proposed remediation, not implementation status.
- [Phone standard and rollout](PHONE_NUMBER_STANDARD.md): recent implemented behavior included in this working-tree audit.
- [Round 2 UI/UX plan](UI_UX_ROUND_2_PLAN.md): historical proposals and decisions; use the false-positive corrections in section 4 of this audit when reconciling it.

## 10. Current UI revalidation — 14 December 2026

| ID | Current status | Current evidence / remaining outcome | Next package |
|---|---|---|---|
| U01 | **DONE-SOURCE** | All five formerly missing automation actions now have execution branches in automations-postgres.ts; no new runtime/provider certification. | UI-17 |
| U02 | **OUTSIDE UI** | Saved scoring controls require current execution/provenance tests; do not mark backend behaviour fixed from UI. | UI-17 |
| U03 | **OUTSIDE UI** | Scoring feature include/prohibit enforcement requires a dedicated ML/backend revalidation. | UI-17 |
| U04 | **DONE-SOURCE** | forms-postgres.ts now calls shared checkFormSubmission; public renderer also validates. Original browser-only claim superseded. | UI-19 |
| U05 | **DONE-SOURCE** | Explicit CREATE/UPDATE/SKIP handling now exists in forms-postgres.ts, retaining blocking duplicate rules. | UI-19 |
| U06 | **DONE-SOURCE** | Public honeypot and server-side configured spam check exist; this is not a claim of comprehensive bot prevention. | UI-19 |
| U07 | **SUPERSEDED** | Nonfunctional notificationEmails setting is intentionally ignored/removed; no email workflow should be claimed. | UI-19 |
| U08 | **DONE-SOURCE** | Active preferences no longer override currency; display uses tenant currency. | UI-18 |
| U09 | **PARTIAL** | Tenant-admin guard reconciliation has landed in Phase A; no blanket recertification of all API families in this UI task. | UI-14 |
| U10 | **OPEN** | Lead bottom Call still uses phoneTel anchor; desktop configured call action does not automatically reach it. | UI-06 |
| U11 | **PARTIAL** | ActiveCallProvider/inbound popup pass callLogId; unbound manual record logging still needs explicit call-selection policy. | UI-06 |
| U12 | **SUPERSEDED** | Old lead-quick-view file removed; current list uses RecordPreview/edit flow. | UI-06 |
| U13 | **PARTIAL** | Workspace-status hooks/options now reach Smart View/condition paths; verify all builders, especially core metadata form. | UI-05 |
| U14 | **DONE-SOURCE** | OpportunityForm uses searchable RecordPicker instead of the fixed first-100 Select. | UI-07 |
| U15 | **VERIFY** | NBA labels versus actual task/channel execution must be tested before declaring recommendation completion. | UI-17 |
| U16 | **OUTSIDE UI** | Model promotion/live producer contract is not repaired or certified by this UI review. | UI-17 |
| B01 | **OPEN** | Actual record feed still lacks note edit/delete/pin actions. | UI-09 |
| B02 | **OPEN** | Permitted activity correction is not exposed in current feed. | UI-09 |
| B03 | **OPEN** | Duplicate review still omits fieldChoices. | UI-10 |
| B04 | **VERIFY** | No complete recommendation decision-log UI established; reuse the helper with permissions. | UI-17 |
| B05 | **VERIFY** | Record attribution touch exposure needs actual route/component wiring proof. | UI-18 |
| B06 | **PARTIAL** | P2 introduces purpose/channel preference infrastructure; legacy MarketingPreference topic semantics still need mapping. | UI-19 |
| B07 | **OPEN** | Per-record actual producing model/version/fallback still needs truthful backend and UI evidence. | UI-17 |
| B08 | **OPEN** | Quality-threshold UI/enforcement not established by current scoring settings inspection. | UI-17 |
| B09 | **VERIFY** | Active sessions are not historical sign-in history; scope/show current implementation before closing. | UI-14 |
| B10 | **VERIFY** | CSAT response/comment review remains an acceptance target, distinct from aggregate analytics. | UI-15 |
| B11 | **VERIFY** | Knowledge feedback summary in the author UI not newly verified. | UI-15 |
| B12 | **PARTIAL** | Contextual application creation and back-links/contact actions delivered; related lists remain. | UI-08 |
| B13 | **OPEN** | Record deletion/archive exposure needs the actual backend policy; do not invent soft-delete. | UI-09 |
| B14 | **OUTSIDE UI** | Authenticated ML readiness/fallback telemetry remains a backend dependency, not just another health badge. | UI-17 |

ML01–ML21 remain **OUTSIDE UI / not re-certified in this review**. No Python training/scoring or backend test suite was run. Preserve original ML findings and consult their current owning plan before marking them complete.
