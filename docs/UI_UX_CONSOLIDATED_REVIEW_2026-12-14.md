# CRM UI/UX: consolidated current review and implementation backlog

**Reviewed:** 14 December 2026. **Scope:** the current CRM working files, including uncommitted work, tenant and platform administration, authentication and public CRM forms. The independent `apps/unnatividya` website is excluded. **Original deliverable:** review, historical-status reconciliation and a plan. **Approved follow-up:** local implementation of tenant branding/custom subdomains and Workspace profile fixes; see the implementation update below. No production deployment is included.

## 1. Current conclusion

The original claim that the CRM needs the whole October redesign again is incorrect. Shared dialogs, table sorting, searchable record pickers, compact neutral surfaces, personal account settings, contextual creation, application relationships and phone controls already exist. Preserve them. The current gaps are consistency across modules, incomplete mobile workflows, loss of list context, some misleading form controls, inaccessible composite widgets and missing tenant branding.

The first requested implementation is **tenant-owned branding**, followed by the reproduced Workspace profile overflow and the shared navigation/form/mobile issues below. New Communications screens are under active development by another agent: their existence is not proof of accepted behaviour, and they must not be rebuilt by the UI workstream.

### Confirmed owner decisions

1. Each tenant needs its own logo replacing the supplied Unnatify logo.
2. The scope includes **signed-in workspace, tenant-specific login pages and public CRM forms**.
3. Branded login must support **both tenant-specific links on the CRM domain and verified custom domains**.
4. Custom-domain scope is a tenant-owned **subdomain**, e.g. `customdomain.unext.com`; root/apex domains are excluded.
5. **One custom subdomain per tenant** (owner reply, 14 December).
6. Branding and custom-domain implementation take priority; preserve the separate Communications P0–P3 workstream.

These are requirements. The selected implementation details and operating boundaries are in [the setup guide](TENANT_BRANDING_AND_CUSTOM_DOMAINS.md); they are implementation choices, not extra owner decisions.

### Approved implementation update — 14 December

| Package | Current state | Evidence / remaining gate |
|---|---|---|
| UI-01 | **IMPLEMENTED LOCALLY; live-domain acceptance pending** | Tenant-scoped logo/icon editor, public derivative resolver, workspace/login/form branding, branded links, one custom-domain DNS/HTTPS wizard, Caddy permission endpoint and host guards. Native database and fixture-browser checks pass. No real DNS/TLS or deployment acceptance. |
| UI-02 | **FIXED in the tested reflow scenarios** | Regional grid now uses a bounded column layout. Profile and Branding pages fit 320/390/768/1280px in light/dark fixture scenarios. Native zoom/device checks remain manual. |
| UI-03 / R2-U19 | **RESOLVED for the fixed-format contract** | Further tracing showed both backend settings and the formatter intentionally force day/month/year. Removed the redundant outgoing dateFormat field; use the server response for display settings and show an example date. The audit did not prove a production format mutation. |

Current setup: **Settings → Workspace → Branding & domain**. [Detailed handoff and next-agent prompt](TENANT_BRANDING_HANDOFF.md), [operator/tenant instructions](TENANT_BRANDING_AND_CUSTOM_DOMAINS.md), [local test evidence](ui-branding-2026-12-14/verification.json).

Do not infer whole-CRM release readiness: shared repository checks still include failures in the active Communications/analytics work. The handoff records exact passing checks, failures and boundaries. Other UI packages remain open.

## 2. Evidence, status and limits

The review inventories **130 page routes and 496 UI-related source files** (`src/app` excluding APIs, components, providers and hooks) in its captured source set. The earlier file-by-file document contains **233 identifiable source-file sections**; its stated 292-file review scope also includes tables and group summaries, so those counts must not be treated as interchangeable. Every current route and identifiable historical source section is listed later in this document.

| Label | Meaning |
|---|---|
| DONE-SOURCE | The specific older complaint is contradicted by current implementation evidence. This is not browser, integration or production acceptance |
| PARTIAL | Part of the proposed outcome exists; named remaining work stays open |
| OPEN | A specific unmet outcome is supported by current code or a stated browser reproduction |
| IN PROGRESS | Owned by another active implementation stream; use its dated ledger and test limits |
| VERIFY | Evidence is insufficient to close the historical item; it remains an acceptance task, not a newly proven defect |
| SUPERSEDED | The old path/design is retired or superseded; verify the replacement instead of restoring it |
| OUTSIDE UI | Retained as a dependency; this review does not certify the underlying backend/ML service |

**Browser method:** an isolated source copy on loopback port 3100, supported Node 24 and locally installed Chromium/Playwright; synthetic tenant/admin responses are intercepted in the browser. Database/provider calls are not used and mutating browser requests are blocked. This checks rendered UI, not real authentication, authorization, persistence, provider connectivity or production behaviour. Empty-state captures do not prove populated-table usability. Source files can change concurrently after the captured copy.

### Current review evidence

| Check | Actual result / practical limit |
|---|---|
| Route/component source inventory | 130 routes / 496 UI-related source files in the captured set; [inventory and captured source hashes](ui-review-2026-12-14/source-inventory.json) |
| Browser captures | 84 layout captures across 32 route contexts; **63 usable captures / 27 route contexts** after excluding blank, fixture-error and guessed nonexistent-route samples. These are samples, not 130 accepted routes |
| Core layout | Long synthetic lead/opportunity names tested at 320/1280px in light/dark, including enlarged root text; corrected Tasks fixture also renders. Whole-page widths in these usable samples fit |
| Workspace profile | Reproduced twice: **345px document / 320px viewport**; 390px comparison fits. This is one defect, not two findings |
| Keyboard spot check | Quick-filter focus remains on “All” after ArrowRight; no skip-to-content link exists in the inspected shell |
| Lead-create spot check | Actual metadata-driven form renders Status as an INPUT with value NEW and Email without a typed email attribute; PhoneInput already renders separately |
| Search-dialog spot check | Rendered dialog has neither aria-label nor aria-labelledby; current source has no DialogTitle |
| Native browser dialogs | AST inspection finds two explicit window/globalThis confirm/prompt calls, both window.confirm. The many custom useConfirm calls are not native dialogs |
| Role/integration limits | An elevated synthetic profile exposes screens for layout checks. It does not certify real tenant-admin/representative/partner/platform separation. Notification SSE is not tested by JSON fixtures; credit-page fixture shape failures are excluded |

Durable results: [browser observations, fixture exclusions and source statistics](ui-review-2026-12-14/evidence.json). The unlabelled-button heuristic in raw observations does not resolve native label relationships and is **not** a violation count. Artifact screenshots contain synthetic records, not customer data.

Selected screenshots: [Workspace profile overflow at 320px](ui-review-2026-12-14/workspace-profile-320-overflow.png), [390px comparison](ui-review-2026-12-14/workspace-profile-390.png), [Leads at 320px](ui-review-2026-12-14/leads-320.png), [Opportunities at 1280px](ui-review-2026-12-14/opportunities-1280.png), [lead-create form](ui-review-2026-12-14/lead-form-320.png), [current generic login](ui-review-2026-12-14/login-320.png).

**Important harness qualifications:** the first dev-server attempt could not hydrate because the current CSP blocks webpack's development `eval`. Later fixture contexts explicitly bypassed CSP; this does **not** validate production CSP. An older core smoke runner also used outdated button roles and encountered a navigation race. Those attempts are recorded as harness failures, not new product failures. Pages with synthetic-data shape/guard failures or a guessed nonexistent route are excluded from successful screen coverage. Enlarging root text is not the same as native browser zoom. No blanket WCAG compliance or performance certification is claimed.

No full unit/backend/ML suite was rerun for this documentation task. Historical test totals in other workstreams remain historical. Backend permission and provider correctness must be verified by their owning workstreams and real integration gates.

## 3. Priority work packages

Priority describes ordering within this UI programme; it does not relabel every visual issue as a security stop-ship. Each package is open unless a status explicitly says otherwise.

### UI-01 — Tenant branding across workspace, login and public forms — implemented locally; activation pending

**Audit baseline (before this implementation):** `src/components/brand/brand-logo.tsx` renders fixed inline Unnatify artwork; `NavigationDrawer.tsx` imports its logo/mark directly; `login/page.tsx` renders that logo directly. Workspace profile has company/regional settings but no logo editor. Partner-invoice and university `logoUrl` fields are different domains and do not implement CRM tenant branding.

**Reuse:** current Tenant identity/settings boundary, file abstraction, tenant-admin authorization, theme primitives, public-form saved tenant binding and audit framework. Do not add a parallel tenant or authentication system.

**Required design and implementation:**

- Settings → Workspace → Branding: upload/replace/remove, live expanded/collapsed/mobile/light/dark previews, save/cancel, clear file constraints and a visible saved state. Show the current fallback before an image is configured.
- Store stable tenant-scoped file references and branding revision; avoid arbitrary remote logo URLs and expiring attachment links as permanent branding. Use a single branding resolver/component in all three approved surfaces.
- Preserve image aspect ratio using containment; do not crop a wordmark into the collapsed icon. Offer an optional square mark, or an explicit fallback when a wordmark cannot fit. Use the tenant's accessible name, not “Unnatify,” for its custom logo.
- Validate decoded image type, dimensions, bytes and extension server-side; reject active SVG/scripts and disguised files unless an explicitly reviewed sanitization path exists. Show upload progress, invalid-file feedback and replacement/delete errors. Storage/quarantine must follow the approved file-safety contract; do not imply an unavailable scanner exists.
- Treat branding derivatives intended for login/public forms as deliberately public, non-sensitive assets, separately from private CRM attachments. The public branding response must expose only the necessary display information, never tenant configuration or private file access. Version/cache assets so replacement propagates without stale logos or a flash of another tenant's brand.
- Resolve tenant-specific links using a stable public tenant identifier; the exact URL structure is still a design detail. Generic login keeps a safe platform fallback. A branding hint must never grant access, override membership or change password/MFA rules.
- Custom domains need domain ownership verification, uniqueness, approved host mapping, TLS/Caddy handling, pending/verified/error states and safe removal. Never trust an arbitrary Host or forwarded header as tenant proof. Document support for the apex/subdomain actually chosen and cookie/session behaviour across origins.
- Preserve tenant context through password reset, invitation and sign-in error states where appropriate, without account enumeration or open redirects. Public forms resolve branding from the saved form's tenant, not from a caller-supplied tenant override.
- Global platform administration remains platform-owned unless its branding scope is separately changed. Website branding, email templates, invoices and favicons are not silently added to this implementation.

**Proposed assets, not mandatory upload decisions:** transparent wordmark around 512×128 px and optional square mark around 128×128 px, with higher-density equivalents; preview the actual constrained display boxes. Choose supported raster formats/limits with the existing storage owner, rather than baking guessed requirements into UI copy.

**Acceptance:** two tenants with different logos; switch tenant/user and impersonation context with no stale cross-tenant branding; shared login fallback; branded tenant link; verified custom host and rejected unverified host; form A cannot show logo B; replacement/removal/corrupt image/cache expiry; narrow/long wordmarks; dark mode and 320px; keyboard/focus/error feedback; tenant admin can change only its own branding; ordinary users cannot mutate it. Test cookie/CSRF/redirect behaviour on actual HTTPS domains before enabling custom domains.

**Dependencies:** coordinate Tenant/auth/public-form/storage/deployment changes with their current owners. This is a cross-cutting feature with backend work, not only an image input.

### UI-02 — Workspace profile reflow — fixed in tested viewport/theme scenarios

**Original reproduction:** at a **320px viewport the Workspace profile document was 345px wide** in the synthetic browser pass. Its regional-setting select controls visibly exceed the available content width. Review grid children, intrinsic select width, long selected labels and `min-w-0` through `settings/workspace/page.tsx` and the shared Select primitive; do not hide the defect with a page-wide overflow clip.

**Acceptance:** page width does not exceed 320/390/768/1280px, chosen values remain understandable, dropdowns stay usable, errors/help text wrap, and long phone-format/currency/time-zone values fit. Repeat with native 200% text and 400% zoom/reflow. Existing sampled Leads/Opportunities layout fits must be preserved.

### UI-03 — Regional-settings save must preserve the displayed contract

**Resolved after further tracing:** the backend settings normaliser and `src/lib/date-format.ts` both intentionally enforce `dd/MM/yyyy`. There is no supported saved alternative to preserve in this page. Removed the redundant `dateFormat` field from PATCH, use the returned settings in `saveDisplaySettings`, and show an explicit example date. This is contract cleanup; the earlier source observation did not establish that production dates were being changed.

**Acceptance:** changing company name, currency or phone display preserves untouched settings. If date format is editable, display the saved format and an actual example; if intentionally fixed by product policy, make that explicit and avoid an accidental field overwrite. Test saved/unsaved/error states.

### UI-04 — Preserve list context and make Back reliable

Leads/Opportunities retain query/quick-view/sort in URL state, but detailed filters and pagination are still local state. Lead and opportunity records call `router.back()` without a direct-entry list fallback.

**Acceptance:** filter + sort + page → record → Back restores the same result context; hard reload/share behaves predictably; a record opened from a notification/new tab has a meaningful parent/list action; unauthorized query values do not bypass server filtering. Keep history replacement and draft-navigation behaviour consistent.

### UI-05 — Make the actual lead form typed and helpful

The active lead form still delegates to metadata with free-text Status/Source and Email typed as TEXT. The shared PhoneInput is already present and blank numeric input already maps to null; do not reopen those as wholly missing. There is no demonstrated live duplicate preview from the active lead form.

**Acceptance:** current workspace statuses populate the status control; valid email/URL/number semantics and explanatory validation; owner/source use actual configured data where supported; duplicate warnings before save honour each configured rule's warn/block policy without exposing inaccessible records; no guessed status/owner IDs. Preserve changed-fields-only PATCH and retained drafts.

### UI-06 — Mobile actions must match the desktop workflow

Shared record headers hide quick actions below `md`; mobile record bars do not automatically inherit those actions. DataTable's mobile branch renders a whole-card button and omits desktop selection/row menus. A mobile-card layout is therefore not evidence of mobile action parity.

**Acceptance:** call through the configured CRM action, log outcome, add task, AI assistant, contextual forms, edit and relevant overflow actions remain reachable at 320/390px according to permissions. List cards expose required select/assign/status/complete operations without nesting interactive controls inside the whole-card button. No provider call is made during visual tests.

### UI-07 — Search breadth and picker discoverability

Global search correctly disables the extra cmdk filter, and opportunity creation now uses RecordPicker. Remaining gaps: global entity search still caps each family at eight and opportunity matching is title-only; picker lead search covers name/email/company but not phone. No recent-record picker section or complete “see all” route is established.

**Acceptance:** search by normalized phone, email, name and relevant record number; permission-aware Case/Application discovery; “see all” with the same query; clear loading/no-match/retry; chosen record stays visible outside the first page. Keyboard navigation and search dialog accessible title must work.

### UI-08 — Complete related-record navigation

Lead/opportunity menus now include Start application and Create case with contextual defaults; application detail now links back and offers contact actions. The lead workspace tab list still lacks Cases and Applications. Do not rebuild the creation flow to solve the related-list gap.

**Acceptance:** scoped related lists/counts with paged API support, useful empty-state creation, application/case links back, correct lead/opportunity prefill and refresh after creation. No inaccessible-record counts or false totals from capped responses.

### UI-09 — Edit notes and permitted activities where people read them

The new record feed improves Activity/History coverage but still does not expose note edit/delete/pin or permitted activity correction. Unused NotesPanel functionality does not satisfy the active feed.

**Acceptance:** author/permission-aware row actions, explicit system-fact restrictions, visible edited/pinned state, confirmation or safe undo, refresh after save and audit/history integrity. Do not offer activity deletion if its backend contract does not support it. Include an upcoming-task strip or an equally clear post-create destination.

### UI-10 — Choose retained values before merging

The duplicate review UI still submits `matchId` and `survivorId` without the supported `fieldChoices` payload.

**Acceptance:** side-by-side authorised values, explicit survivor and per-field choice, linked-record consequences, conflict/long-text/masked-field states, confirmation and current Undo semantics. This is an extension of existing dedupe, not a second merge engine.

### UI-11 — Repair shared keyboard and landmark patterns

SegmentedControl, ListToolbar quick filters and record-feed/composer chips use radio roles without roving focus/arrow handling. WorkspaceTabs uses a button group rather than a linked tab/panel pattern. PageTabs has some keyboard support but still needs panel relationships and stable IDs. The shell has no skip-to-content link; route-title updates do not move/announce focus.

**Acceptance:** one intentional keyboard model per widget; named tablists/radiogroups and matching panels; no duplicate IDs; keyboard access without Tab through every inactive option; a working skip target; route/error focus with no lost editor position; dialog titles/descriptions and focus restore. Include drag alternatives/announcements for dashboards, Kanban and builders. Automated checks supplement, not replace, keyboard/screen-reader review.

### UI-12 — Responsive tables, dialogs and popovers consistently

Cases, lists, Smart Views, submissions and several admin/report surfaces still use table-only layouts or omit mobile actions. Notification dropdown width is fixed at 360px; existing Radix collision handling must be tested before calling it an overflow defect. Most `max-w-[...]` values are not forced-width defects.

**Acceptance:** page content reflows; genuinely two-dimensional tables scroll locally with discoverable access to actions; critical mobile workflows remain possible; long values and focused controls stay visible; dialogs have bounded height/scrollable body/stable actions; no clipped errors or offscreen focused elements. Test populated, empty, busy, failed and permission-denied states.

### UI-13 — Simplify dashboard editing and onboarding

Dashboard editing still exposes Customize, template insertion and Saved layouts as separate surfaces; publish wording remains technical. Onboarding marks pipeline setup complete from the existence of any OpportunityType, including seeded types.

**Acceptance:** a single understandable edit mode with clear save/publish/discard, keyboard move/resize alternatives and useful permission states; setup steps reflect meaningful readiness rather than seed existence. Explain “follow-up” versus task queues and link to the exact destination.

### UI-14 — Settings and account information architecture

My account already exists and users' personal security/preferences are separate from admin settings. Settings home search/breadcrumbs exist. Remaining work includes clearer discovery of imports and Your exports, integration subsections that still share a large state hook, duplicate “Approvals” naming, consistent primary navigation/page titles and contextual help.

**Acceptance:** one canonical destination per setting; all legacy links still work; admin capabilities are permission-aware; My account remains reachable to non-admins; integrations load relevant data rather than every connector; Help, import and export-history entry points are easy to find. Do not rename routes without redirects/tests.

### UI-15 — Cases and applications use consistent record/list patterns

Application mobile cards and linked-record/contact UI now exist. Case list still lacks the complete common sorting/selection/mobile-card contract and case detail retains its own layout/assignment history. Applications still need full role/state/document journey verification; their earlier “read-only stub” label is obsolete.

**Acceptance:** consistent header/owner/status/actions, required list filters and mobile operations, accessible reassignment fields, change/history separation, linked-record context and correct document/stage empty/error states. Apply existing application permissions; do not grant every CRM user access because a page exists.

### UI-16 — Tasks and activity creation stay in context

Header Create → Task still navigates away; the record composer offers a limited due-date choice. Existing full task editor, task draft retention, related-record defaults and call-outcome correlation must be reused.

**Acceptance:** quick task creation with an explicit date/time/owner and a path to full details, retained record context, immediate visibility after save and clear failed-save recovery. “Calendar” should describe its actual presentation; a full month calendar is a product enhancement, not proof the current task lanes are broken.

### UI-17 — Truthful scoring, recommendations and AI feedback

Workspace currency relabelling is fixed in current preferences. ML settings, scoring provenance, quality thresholds and NBA action promises need their own current verification. The UI must not present probability, promotion or a channel-action button as successful when the underlying executor falls back or only creates a task.

**Acceptance:** actual source/model/version/scored time and degraded/unsupported states where the backend provides them; otherwise hide or label unsupported choices. Pending jobs have progress/failure/retry, no fake completion. Show recommendation rationale only with authorised data. Reuse the planned ML remediation; this review does not close ML01–ML21 or retrain a model.

### UI-18 — Reports and financial surfaces

Several report subsections still use hand-built tables, independently managed library state and mixed currency/copy. Keep existing report filters, permission-aware datasets and export queues.

**Acceptance:** consistent filters/sorts/date ranges, retained library state, sensible mobile/local-scroll behaviour, clear workspace currency and estimates, safe exports, chart alternatives and consistent loading/error/empty states. User-selected stage/chart colours are not automatically forbidden palette violations.

### UI-19 — Public forms and editor accessibility

Server/shared form validation and honeypot support now exist; public PhoneInput is present; the nonfunctional notification-email setting has been removed/ignored rather than silently implemented. Those specific old complaints must not be reopened. Tenant branding remains missing.

**Acceptance:** mobile email/telephone semantics and autocomplete per field, labelled errors and correction focus, usable country selector, keyboard builder add/reorder/configure, clear draft/publish/live distinction, submission success/redirect states and branded form identity. Test required/conditional/duplicate/spam behaviour against the real saved form separately from layout fixtures.

### UI-20 — Platform-admin clarity and tenant configuration

Preserve the recent platform-audit/module/credit/communications work. Review Create tenant and Existing tenant with the actual enabled module registry, distinguishing entitlement, configuration, health and emergency stop. Do not reintroduce retired/inactive module options solely because old screenshots showed them.

**Acceptance:** discoverable enabled/disabled/trial/readiness states; domain/logo settings integrated in a clear location; edit tenant deep links and bounded panels; human-readable audit/filter labels with raw IDs confined to technical detail. New destructive/domain/credit actions need consequence text, reason, permission and reliable error feedback. Coordinate with the platform-module reviewer rather than duplicate its backend work.

### UI-21 — Consistent copy, typography, status and motion

The neutral theme, semantic tokens, shared status badges, motion preferences and accessible confirm/reason dialogs are delivered foundations. Remaining uppercase labels, custom headings, raw enums, “New/Create/Save” variants and ambiguous action copy should be assessed in context. Two actual native confirm paths remain in editor-dismiss/AI navigation guards; most other `confirm()` calls use the custom provider.

**Acceptance:** common create/save/cancel/status/error wording, no internal instructions as normal-user copy, understandable counts/singulars, human labels without data loss, stable type scale, visible focus and reduced-motion support. Use short feedback transitions; do not add route fades that delay daily work or animate every table row.

### UI-22 — Performance and operational honesty

Review redundant list/metadata/settings fetches, unbounded pickers, heavy builders and long scrolling details under realistic data; source size/fixture screenshots are not performance measurements. The development CSP/webpack hydration incompatibility is an engineering-environment follow-up, not a demonstrated production failure.

**Acceptance:** measured navigation/input responsiveness and fetch budgets on representative fixtures/real local data, cancellation of superseded requests, bounded lists, lazy heavy panels and consistent retry feedback. Preserve auth/session caches and avoid refreshing all modules after a small change. Performance budgets must be agreed from a baseline, not invented here.

### UI-23 — Education-specific configuration without hardcoding

Guardian contacts, minor indicators, institution terminology and course preferences remain product-model questions. “Company” may be appropriate for other tenants; do not globally rename it or add guessed universities/programs to solve an education tenant's workflow.

**Acceptance:** agreed configurable labels/fields and permission/privacy rules; related application/course defaults use actual CRM catalog data. Keep guardian/minor information out of scoring until the relevant product/privacy design is approved. These are enhancements, separate from reproducible layout defects.

### UI-24 — Final role, accessibility and browser acceptance

Complete real-account tenant-admin, representative/manager, restricted/read-only, partner and platform-admin journeys; then direct links and expired sessions. Synthetic role fixtures do not prove server authorization.

**Acceptance:** desktop 1280/1440, tablet 768, phone 320/390, light/dark and supported palettes, native zoom/text scaling, keyboard-only and selected screen-reader journeys; meaningful populated records; empty/failed/pending/saved/draft states. Verify call/message buttons with stubs first and designated test recipients only when explicitly authorised. Preserve the independent website and shared production services.

## 4. Recommended execution order and ownership

| Stage | Scope | Dependency / exit |
|---|---|---|
| 1 | UI-01 branding design/contract and minimal workspace editor/resolver; UI-02/03 Workspace profile | Coordinate tenant/auth/storage ownership; settle exact link/asset/domain contracts before dependent implementation; test tenant isolation and reflow |
| 2 | UI-04/05/06/07/11: daily record/navigation/form/mobile and shared accessibility | Fix shared primitives first, then representative lead/opportunity/task flows; preserve existing drafts/permissions |
| 3 | UI-08/09/10/12/15/16: related records, feed corrections, merge, lists/cases/applications | Reuse current APIs; any missing scoped endpoint is an explicit dependency, not a UI-only workaround |
| 4 | UI-13/14/18/19/20/21: dashboard/settings/report/form/platform consistency | Keep existing route contracts and per-feature owners; do not run a global redesign while Communications files are changing |
| 5 | UI-17/22/23/24: truthful diagnostics, measured performance, agreed enhancements, final acceptance | ML/data contracts and product decisions first; record real browser/role evidence before release signoff |

**Communications coordination:** P1/P2/P3 dated ledgers take precedence over stale summaries. Work on campaigns, templates, consent, credits, senders/domains, timeline, workers and shared registries must be coordinated. New pages are review targets, not missing features to rebuild. UI/P4/P5 work does not authorise provider calls, migrations or deployment. Use disjoint file ownership; one owner coordinates migration numbers, manifests, shared types, navigation and the final integrated check.

## 5. Design rules to retain and apply

- Reuse `PageHeader`, `DetailPageHeader`, `StandardDialog`, `FormField`, `ErrorSummary`, `DataTable`, `RecordPicker`, status tokens and existing Radix primitives. Make an exceptional layout explain its need rather than proliferate a new framework.
- One clear primary task per section; secondary/overflow actions remain discoverable. Keep workflow frequency and role in mind rather than enforcing a numerical button budget blindly.
- Preserve meaning when text wraps. Use bounded local scrolling for real tables/canvases, not a horizontally scrolling whole page; do not hide focused controls or error messages.
- Separate saved, draft, published, queued, accepted, delivered, failed and unavailable states. Do not show a green success merely because a request was accepted.
- Keep tenant branding and user theme preferences separate. A logo change must not recolour the entire permission or status system.

### External standards used for this review

These are primary guidance sources checked on 14 December 2026, not a claim that the CRM complies:

- [WCAG reflow guidance](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html): ordinary content must remain usable at a width equivalent to 320 CSS px; genuinely two-dimensional tables/canvases can need local scrolling.
- [WCAG target-size guidance](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum): assess 24×24 CSS px targets or applicable spacing/exceptions; a 16px icon alone does not prove its clickable area fails. Prefer comfortably sized controls for frequent mobile actions.
- [WAI-ARIA tabs pattern](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/): provide deliberate focus/activation behaviour and tab/panel relationships; use automatic activation only where it does not introduce interaction latency.
- [WCAG error-identification guidance](https://www.w3.org/WAI/WCAG22/Understanding/error-identification.html): identify the field and describe the problem in text; colour alone is insufficient.
- [WCAG focus-not-obscured guidance](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum): assess sticky headers, bottom bars and dialogs with a focused control, not only a static screenshot.

## 6. Historical finding reconciliation

The following matrices supersede the older documents' blanket statements. Original findings/line numbers remain historical evidence. DONE-SOURCE closes only the stated complaint; it does not close an entire screen, historical phase or release gate.

For the **77 core UX findings only**: 3 DONE-SOURCE, 25 PARTIAL, 26 OPEN, 2 IN PROGRESS, 20 VERIFY and 1 SUPERSEDED. These are historical-finding dispositions, not 77 new bugs or the number of implementation work packages. The 24 UI packages above consolidate overlap and add the newly requested branding and reproduced regional-settings issues. The other matrices retain their own IDs/counts.

### 6.1 Core UX findings (UX-1–UX-77)

| ID | Current status | Current evidence / remaining outcome | Next package |
|---|---|---|---|
| UX-1 | **PARTIAL** | Query/quick-view/sort persist; detailed filters and page remain local state. | UI-04 |
| UX-2 | **OPEN** | Nav/page/tab terminology still differs (Lists/Lead Lists, Views/Smart Views). | UI-14 |
| UX-3 | **OPEN** | Your exports exists; header account menu still has no export-history entry. | UI-14 |
| UX-4 | **IN PROGRESS** | Existing contact anchors are still external; new Communications send/history work is owned by P2/P3. | UI-06 |
| UX-5 | **PARTIAL** | Record feed/history coverage expanded; note/allowed activity correction controls remain absent there. | UI-09 |
| UX-6 | **PARTIAL** | Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. | UI-08 |
| UX-7 | **PARTIAL** | Share and existing record menus exist; merge/delete/follow policies need coherent record exposure. | UI-09 |
| UX-8 | **OPEN** | Lead/opportunity record Back still calls router.back without direct-entry fallback. | UI-04 |
| UX-9 | **PARTIAL** | Personal pinning exists; options still omit several destinations; group persistence needs verification. | UI-14 |
| UX-10 | **VERIFY** | Partner wording needs real partner-role acceptance; do not infer from admin fixtures. | UI-21 |
| UX-11 | **PARTIAL** | ActiveCallProvider now tracks callLogId and prompts outcome; independent manual record logging still needs verification. | UI-06 |
| UX-12 | **OPEN** | Header quick actions hide below md; bottom bar does not inherit all of them. | UI-06 |
| UX-13 | **PARTIAL** | Lead phone matching exists in global search; entity breadth, opportunity matching and see-all remain limited. | UI-07 |
| UX-14 | **PARTIAL** | Case/Application creation is added; complete go-to/search coverage is not established. | UI-07 |
| UX-15 | **OPEN** | Header Create Task still pushes the task destination rather than an in-context dialog. | UI-16 |
| UX-16 | **OPEN** | Record composer still offers restricted due presets; richer owner/date flow remains work. | UI-16 |
| UX-17 | **PARTIAL** | Extra cmdk filtering is disabled; global search DialogTitle is still absent in the inspected source. | UI-07 |
| UX-18 | **VERIFY** | Task and activity queues need a deliberate combined workflow; not certified by source inventory. | UI-13 |
| UX-19 | **VERIFY** | Greeting/workspace-time consistency not newly reproduced; keep a timezone acceptance case. | UI-13 |
| UX-20 | **OPEN** | Onboarding pipeline readiness still tests OpportunityType count rather than meaningful configuration. | UI-13 |
| UX-21 | **OPEN** | ImportDialog has no active list import entry in inspected leads/opportunities pages. | UI-14 |
| UX-22 | **PARTIAL** | Desktop menus exist; mobile cards do not inherit desktop row actions/selection. | UI-06 |
| UX-23 | **VERIFY** | Validate the current combined-create label with its actual workflow before renaming. | UI-21 |
| UX-24 | **DONE-SOURCE** | Current bulk assignment handles try/catch/finally and reports errors; old no-handler complaint is obsolete. | UI-04 |
| UX-25 | **VERIFY** | Filtered totals versus workspace total needs a populated/filtered count acceptance test. | UI-21 |
| UX-26 | **VERIFY** | Builder field labels need metadata-aware review; raw keys alone are not proof of visible copy. | UI-05 |
| UX-27 | **PARTIAL** | Shared PhoneInput and null blank numbers exist; lead Status/Email metadata remain free-text TEXT. | UI-05 |
| UX-28 | **OPEN** | No live duplicate-preview integration demonstrated in active LeadForm/DynamicFormRenderer. | UI-05 |
| UX-29 | **VERIFY** | Choose/test post-create open/stay behaviour; do not impose a new navigation preference silently. | UI-05 |
| UX-30 | **OPEN** | Active dynamic form still uses Lead Name/General Information and mixed Save/create wording. | UI-21 |
| UX-31 | **PARTIAL** | CustomFieldList renders values; inline editing and duplicate facts remain incomplete. | UI-09 |
| UX-32 | **OPEN** | Lead linked-opportunity load still needs explicit totals/pagination instead of an unexplained cap. | UI-08 |
| UX-33 | **OPEN** | Contact WhatsApp anchor contains a size-4 icon without an explicit padded target; measure spacing/equivalent action. | UI-06 |
| UX-34 | **SUPERSEDED** | Old lead-quick-view.tsx is deleted; current RecordPreview/list edit actions need their own acceptance. | UI-06 |
| UX-35 | **VERIFY** | Owner policy must be checked with actual roles; do not unify unlike permissions cosmetically. | UI-15 |
| UX-36 | **OPEN** | Record note composer remains plain text without a mention-picker flow. | UI-09 |
| UX-37 | **DONE-SOURCE** | OpportunityForm now mounts RecordPicker instead of preloading 100 leads. | UI-07 |
| UX-38 | **PARTIAL** | Lead picker/type/stage controls improved; metadata still presents raw priority/text/value terminology. | UI-05 |
| UX-39 | **VERIFY** | Touch/keyboard Kanban affordances require an exercised populated board, not source assumptions. | UI-12 |
| UX-40 | **VERIFY** | Bulk stage and per-row stage acceptance must be exercised on the current list/permission set. | UI-06 |
| UX-41 | **OPEN** | Full task editor remains long; progressive disclosure and quick/full entry need harmonising. | UI-16 |
| UX-42 | **VERIFY** | Current calendar-lane presentation is an enhancement/label question, not a failed month calendar. | UI-16 |
| UX-43 | **VERIFY** | Test direct record navigation versus preview consistently across task-related links. | UI-16 |
| UX-44 | **OPEN** | Active feed exposes no permitted activity edit entry; unsupported deletion must not be invented. | UI-09 |
| UX-45 | **OPEN** | Activity fallback metadata still has Activity Type/General Information/Due At and date-only type. | UI-21 |
| UX-46 | **PARTIAL** | Smart-view field definitions now accept workspace status options; verify every builder consumer, not one dropdown. | UI-05 |
| UX-47 | **OPEN** | Lists renders Lead Lists with mixed Title Case and a separate presentation. | UI-21 |
| UX-48 | **OPEN** | Browser-local presets and separate saved views remain; no unified view switcher on core lists demonstrated. | UI-04 |
| UX-49 | **VERIFY** | Report library tab/filter return behaviour and export-list affordance need current interaction acceptance. | UI-18 |
| UX-50 | **IN PROGRESS** | Legacy marketing page remains; P3 campaign/template/audience/scheduling work is actively landing locally. | UI-20 |
| UX-51 | **VERIFY** | Current call-center empty/error/raw-value/loading states need real fixture coverage; not newly closed. | UI-06 |
| UX-52 | **PARTIAL** | Inbound popup now has outcome actions tied to active call; role/mobile/copy acceptance remains. | UI-06 |
| UX-53 | **VERIFY** | Availability loading/error/offline semantics need provider-independent interaction checks. | UI-06 |
| UX-54 | **PARTIAL** | Case options/contextual creation improved; detail remains a separate header/history pattern. | UI-15 |
| UX-55 | **OPEN** | Case DataTable still lacks core mobileCard/selection/sort/owner-filter parity and URL filter restoration. | UI-12 |
| UX-56 | **PARTIAL** | Application links/contact/stage/history are no longer a disconnected stub; full workflow acceptance remains. | UI-08 |
| UX-57 | **VERIFY** | Current application form wording must be checked across all stage/type states. | UI-21 |
| UX-58 | **PARTIAL** | New Communications approvals are active work; generic approval deep links/reassignment still need role tests. | UI-14 |
| UX-59 | **PARTIAL** | Unread count is in the bell accessible name; notification-item keyboard/dropdown semantics still need acceptance. | UI-11 |
| UX-60 | **PARTIAL** | Public PhoneInput exists; all remaining email/autocomplete/mobile field semantics need coverage. | UI-19 |
| UX-61 | **OPEN** | No unified tenant-brand resolver/editor for public forms/login/workspace. | UI-01 |
| UX-62 | **OPEN** | Builder palette wording remains part of copy pass; do not relabel stored field types. | UI-21 |
| UX-63 | **DONE-SOURCE** | Personal currency override is removed from active preferences; GeneralSettingsProvider uses tenant currency. | UI-18 |
| UX-64 | **PARTIAL** | Phone profile input and save flow exist; copy/field error wiring still need account-role acceptance. | UI-14 |
| UX-65 | **VERIFY** | Authentication wording/2FA terms need multi-state acceptance, including invitation and forced change. | UI-21 |
| UX-66 | **OPEN** | DataTable mobile branch uses whole-card button without desktop selection/actions. | UI-06 |
| UX-67 | **PARTIAL** | Applications now have mobileCard; Cases/lists/views/submissions still require responsive workflow work. | UI-12 |
| UX-68 | **VERIFY** | Notification fixed width exists, but collision sizing must be exercised before claiming overflow. | UI-12 |
| UX-69 | **OPEN** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. | UI-11 |
| UX-70 | **PARTIAL** | Some nested triggers were fixed (create-lead Slot); current mobile-card interactive children still need audit. | UI-11 |
| UX-71 | **OPEN** | Actual window.confirm remains in editor-dismiss and AI navigation guards; custom confirm calls are not native dialogs. | UI-21 |
| UX-72 | **PARTIAL** | Some application/option loaders use role=status; consistent announcements/skeletons across modules not complete. | UI-11 |
| UX-73 | **VERIFY** | Guardian/minor model is a later product/privacy dependency, not an assumed universal CRM field. | UI-23 |
| UX-74 | **VERIFY** | Configurable institution terminology needs a tenant/product decision; no global Company rename approved. | UI-23 |
| UX-75 | **PARTIAL** | Applications use actual catalog selections; universal lead course preference is not established. | UI-23 |
| UX-76 | **OPEN** | Create/New/Save variants persist across module headers/dialogs. | UI-21 |
| UX-77 | **OPEN** | ASCII ellipses/dashes and internal/raw copy persist; contextual copy pass remains. | UI-21 |

### 6.2 Round-2 UI findings (U1–U20)

The R2 prefix disambiguates these U IDs from the parity audit. Backend/security/ops proposals in Part B are not silently declared complete by a UI review.

| ID | Current status | Current evidence / remaining outcome | Next package |
|---|---|---|---|
| R2-U1 | **VERIFY** | Integration feature/role visibility needs actual disabled-module acceptance. | UI-14 |
| R2-U2 | **OPEN** | Integration sections/state hook remain combined; telephony tabs are an improvement, not the whole proposed split. | UI-14 |
| R2-U3 | **OPEN** | Quick header actions hidden on mobile are not all present in bottom More. | UI-06 |
| R2-U4 | **PARTIAL** | Duplicate log entry cleaned up; upcoming-task visibility remains incomplete. | UI-09 |
| R2-U5 | **PARTIAL** | Custom fields render; inline editing and duplicate facts remain. | UI-09 |
| R2-U6 | **OPEN** | Customize/templates/Saved layouts still separate. | UI-13 |
| R2-U7 | **IN PROGRESS** | P3 is replacing/extending campaign UX; do not duplicate it. | UI-20 |
| R2-U8 | **PARTIAL** | Settings search, breadcrumbs and My account description exist; discovery remains work. | UI-14 |
| R2-U9 | **PARTIAL** | StagePath exists; opportunity contact/channel action parity remains. | UI-15 |
| R2-U10 | **VERIFY** | Verify each changed summary/owner panel rather than asserting all layouts match. | UI-21 |
| R2-U11 | **PARTIAL** | Applications mobile cards added; several other tables and mobile actions remain. | UI-12 |
| R2-U12 | **PARTIAL** | Personal currency relabelling fixed; per-surface hardcoded money symbols still need review. | UI-18 |
| R2-U13 | **PARTIAL** | Token/type foundation delivered; uppercase/custom styles persist. | UI-21 |
| R2-U14 | **PARTIAL** | New platform audit/communications pages exist; tenant configuration usability still needs acceptance. | UI-20 |
| R2-U15 | **OPEN** | Views naming and independent Case detail pattern remain. | UI-15 |
| R2-U16 | **PARTIAL** | Shared settings breadcrumbs exist; custom subpage headers remain. | UI-14 |
| R2-U17 | **OPEN** | Direct-entry record Back fallback still absent. | UI-04 |
| R2-U18 | **OPEN** | Settings security approvals still named Approvals. | UI-14 |
| R2-U19 | **RESOLVED — local contract** | Fixed day/month/year policy confirmed; removed redundant outgoing field, use server response and show an example. | UI-03; setup/handoff |
| R2-U20 | **OPEN** | Multiple report subsections still use hand-built tables. | UI-18 |

### 6.2a Round-2 navigation/context/accessibility follow-ups

| ID | 14 Dec status | Current evidence | Next package |
|---|---|---|---|
| N1 | **PARTIAL** | Shared PhoneInput and null blank numbers exist; lead Status/Email metadata remain free-text TEXT. | UI-05 |
| N2 | **OPEN** | ImportDialog has no active list import entry in inspected leads/opportunities pages. | UI-14 |
| N4 | **OPEN** | Browser-local presets and separate saved views remain; no unified view switcher on core lists demonstrated. | UI-04 |
| N5 | **PARTIAL** | Case/Application creation is added; complete go-to/search coverage is not established. | UI-07 |
| N6 | **PARTIAL** | Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. | UI-08 |
| N8 | **OPEN** | Onboarding pipeline readiness still tests OpportunityType count rather than meaningful configuration. | UI-13 |
| N10 | **OPEN** | Nav/page/tab terminology still differs (Lists/Lead Lists, Views/Smart Views). | UI-14 |
| N14 | **OPEN** | ASCII ellipses/dashes and internal/raw copy persist; contextual copy pass remains. | UI-21 |
| N16 | **PARTIAL** | Application links/contact/stage/history are no longer a disconnected stub; full workflow acceptance remains. | UI-08 |
| C3 | **PARTIAL** | ActiveCallProvider now tracks callLogId and prompts outcome; independent manual record logging still needs verification. | UI-06 |
| C4 | **PARTIAL** | Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. | UI-08 |
| C5 | **PARTIAL** | Start application/Create case and application back-links exist; lead tabs still lack related Cases/Applications. | UI-08 |
| C7 | **OPEN** | No live duplicate-preview integration demonstrated in active LeadForm/DynamicFormRenderer. | UI-05 |
| C8 | **OPEN** | RecordPicker has no recent-item section; fixed first-100 complaint is separately resolved. | UI-07 |
| C12 | **PARTIAL** | Case/Application creation is added; complete go-to/search coverage is not established. | UI-07 |
| A1 | **OPEN** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. | UI-11 |
| A2 | **VERIFY** | Touch/keyboard Kanban affordances require an exercised populated board, not source assumptions. | UI-12 |
| A3 | **VERIFY** | Touch/keyboard Kanban affordances require an exercised populated board, not source assumptions. | UI-12 |
| A4 | **OPEN** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. | UI-11 |
| A5 | **PARTIAL** | Some application/option loaders use role=status; consistent announcements/skeletons across modules not complete. | UI-11 |
| A6 | **OPEN** | WorkspaceTabs uses role group/aria-pressed rather than a linked tab/panel pattern. | UI-11 |
| A7 | **OPEN** | Contact WhatsApp anchor contains a size-4 icon without an explicit padded target; measure spacing/equivalent action. | UI-06 |
| A8 | **VERIFY** | Notification fixed width exists, but collision sizing must be exercised before claiming overflow. | UI-12 |
| N3 | **DONE-SOURCE** | AuthProvider sets user/tenant storage scope and clears legacy shared state; retain logout tests. | UI-14 |
| N7 | **PARTIAL** | Custom-field columns and application mobile cards exist; bulk/export/mobile parity remains. | UI-12 |
| N9 | **PARTIAL** | Current account/automation/connector copy still needs contextual cleanup. | UI-21 |
| N11 | **OPEN** | Header account menu still lacks Help/docs/what is new. | UI-14 |
| N12 | **DONE-SOURCE** | Metrics use shared confirmation flows; do not count custom confirm as native. | UI-18 |
| N13 | **OPEN** | Header shortcut hint still hardcodes Command-K; broader shortcut coverage not established. | UI-14 |
| N15 | **PARTIAL** | Several empty-state actions exist; setup/import/export dead-end discovery remains. | UI-14 |
| N17 | **DONE-SOURCE** | Retired custom-object navigation is absent; do not recreate it. | UI-14 |
| C1 | **DONE-SOURCE** | Shared contextual-record defaults cover lead/opportunity/case/application and header dialogs. | UI-08 |
| C2 | **DONE-SOURCE** | OpportunityForm now uses RecordPicker. | UI-07 |
| C6 | **DONE-SOURCE** | Existing opportunity-to-lead defaulting is preserved; no duplicate implementation needed. | UI-08 |
| C9 | **DONE-SOURCE** | Existing report-filter-bar remains; broader report-library acceptance is separate. | UI-18 |
| C10 | **DONE-SOURCE** | Shared record context and Case dialog accept requester/lead/opportunity defaults. | UI-08 |
| C11 | **VERIFY** | No new evidence for this historical criterion. | UI-24 |
| H1 | **OPEN** | Record-level duplicate/merge discovery still needs contextual entry. | UI-10 |
| H2 | **OPEN** | Record note composer has no mention picker. | UI-09 |
| H3 | **OUTSIDE UI** | Product-model/backend enhancement; no UI-only completion claim. | UI-23 |
| H4 | **PARTIAL** | Lead/opportunity history feed expanded; Case/application/task history parity not complete. | UI-09 |
| H5 | **OUTSIDE UI** | Backend/data/ML requirement, not closed by UI review. | UI-17 |
| F10 | **PARTIAL** | Icon/confirmation primitives improved; GlobalSearch accessible DialogTitle still needs work. | UI-11 |
| M1 | **PARTIAL** | Applications now have mobileCard; Cases/lists/views/submissions still require responsive workflow work. | UI-12 |

### 6.3 UI/backend parity findings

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

**ML01–ML21:** OUTSIDE UI / not re-certified. Preserve the original detailed findings and any newer ML workstream evidence. This review carries only their visible truthfulness/diagnostic dependencies into UI-17/22; no Python training, score-quality, artifact-isolation or model-promotion test was run.


## 7. Route and historical-file coverage

The route inventory records scope, not a claim that all 130 pages were browser-tested. Historical source entries marked VERIFY need finding-by-finding follow-up. A removed/moved file is not proof its feature was fixed. Shared primitive improvements are preserved rather than mechanically reimplemented.

### 7.1 Current page-route inventory

| Current source | Coverage / follow-up |
|---|---|
| `src/app/accept-invitation/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/bootstrap/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/case-survey/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/change-password/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/account/activity/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/account/notifications/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/account/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/account/preferences/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/account/security/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/activities/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/applications/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/applications/numbering/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/applications/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/approvals/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/automations-v2/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/automations-v2/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/call-center/campaigns/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/call-center/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/cases/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/cases/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/exports/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/forms/[formId]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/forms/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/leaderboard/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/leads/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/leads/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/lists/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/lists/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/marketing/campaigns/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/marketing/campaigns/new/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/marketing/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/my-points/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/notifications/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/opportunities/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/opportunities/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/payouts/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/reports/compare/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/reports/custom/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/reports/metrics/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/reports/new/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/reports/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/reports/schedules/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/reports/standard/[key]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/partners/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/partners/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/provisioning/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/roles/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/sales-groups/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/teams/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/teams/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/access/users/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/settings/analytics/annotations/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/analytics/data-catalog/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/automation/assignment-rules/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/automation/lead-scoring/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/automation/recommended-actions/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/automation/service-levels/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/automation/task-playbooks/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/calling/agent-capacity/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/calling/campaigns/[id]/analytics/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/calling/campaigns/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/calling/outcomes/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/calling/scripts/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/data/activity-types/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/data/catalog/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/data/duplicates/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/data/fields/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/data/lead-statuses/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/data/opportunity-types/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/integrations/marketplace/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/integrations/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/messaging/ai-assistant/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/messaging/email-credits/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/settings/messaging/email-domains/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending); coordinate P1/P2/P3 owner |
| `src/app/dashboard/settings/messaging/email-preferences/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/settings/messaging/email-senders/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending); coordinate P1/P2/P3 owner |
| `src/app/dashboard/settings/messaging/email-templates/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/settings/messaging/email-templates/new/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/settings/messaging/email-templates/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/dashboard/settings/messaging/frequency-limits/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/messaging/snippets/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/settings/rewards/commission-rules/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/rewards/gamification/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/rewards/payout-cycles/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/security/api-keys/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/settings/security/approvals/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/security/audit-log/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/security/export-rules/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/security/networks/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/security/privacy-requests/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/service/desk/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/workspace/appearance/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/workspace/modules/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/settings/workspace/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/settings/workspace/phone-review/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/tasks/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/tasks/queues/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/views/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/dashboard/voice-bots/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/dashboard/voice-bots/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/f/[slug]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/forgot-password/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/login/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/audit-logs/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/platform-admin/communications/controls/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/platform-admin/communications/credits/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/platform-admin/communications/email-domains/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/platform-admin/communications/platform-email/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/platform-admin/communications/reputation/page.tsx` | Source inventory; populated/role/browser acceptance pending; coordinate P1/P2/P3 owner |
| `src/app/platform-admin/impersonation-review/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/jobs/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/marketplace/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/module-bundles/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/module-health/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/platform-admin/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/privileged-actions/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/rate-limits/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/retention/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/schema-status/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/security-policies/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/tenants/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/platform-admin/tenants/page.tsx` | Fixture screen capture (synthetic; populated/real-role integration pending) |
| `src/app/platform-admin/usage/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/public-form/[id]/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/reply-to/confirm/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/reset-password/page.tsx` | Source inventory; populated/role/browser acceptance pending |
| `src/app/unsubscribe/[outboxId]/page.tsx` | Source inventory; populated/role/browser acceptance pending |

### 7.2 Historical per-file resolution index

This index distinguishes current path existence from actually resolved findings. VERIFY is deliberately not a done checkmark. Some October files were moved to canonical settings routes; retired paths must not be restored as duplicate screens.

| Historical file | Current review status | Specific evidence / follow-up |
|---|---|---|
| `src/components/layout/dashboard-layout.tsx` | **PARTIAL** | Neutral shared shell/motion cleanup exists; skip link, initial width and route focus remain UI-11/22. |
| `src/components/layout/NavigationDrawer.tsx` | **PARTIAL** | Grouped/permission-aware navigation exists; tenant logo and naming/discovery remain UI-01/14. |
| `src/components/layout/header.tsx` | **PARTIAL** | Case/Application contextual Create is delivered; Task navigation, exports/help and platform shortcut label remain. |
| `src/components/layout/agent-availability-toggle.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/layout/breadcrumbs.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/layout/builder-workspace.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/layout/dashboard-page-transition.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/layout/impersonation-banner.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/layout/maintenance-banner.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/layout/notification-bell.tsx` | **PARTIAL** | DONE-SOURCE: unread accessible name; fixed-width/collision/keyboard states need actual tests. |
| `src/components/layout/page-header.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/layout/settings-sections.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/providers/ThemeRegistry.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/search/global-search.tsx` | **PARTIAL** | DONE-SOURCE: shouldFilter=false; search breadth and accessible dialog title remain UI-07/11. |
| `src/lib/keyboard-shortcuts.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/lib/server/invoice-pdf.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/lib/server/report-pdf.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/standard-dialog.tsx` | **PARTIAL** | Bounded width/height, focus restore and draft guards exist; actual content/keyboard acceptance remains. |
| `src/components/common/empty-state.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/error-state.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/module-gate.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/skeletons.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/DynamicFormRenderer.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/condition-builder.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/field-history-panel.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/common/notes-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/record-preview-popover.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/record-preview.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/record-share-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/common/saved-filters-menu.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/data/floating-bulk-actions.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/data/import-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/filters/advanced-filter-drawer.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/filters/filter-builder.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/bulk-actions/bulk-toolbar.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/bulk-actions/bulk-add-tags-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/bulk-actions/bulk-update-status-dialog.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/ui/button.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/badge.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/card.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/checkbox.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/color-picker.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/command.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/data-table.tsx` | **PARTIAL** | DONE-SOURCE: server/client sorting and row selection; mobile whole-card branch omits desktop actions/selection. |
| `src/components/ui/dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/dropdown-menu.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/form.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/input.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/label.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/page-transition.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/ui/popover.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/radio-group.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/scroll-area.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/select.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/separator.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/sheet.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/skeleton.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/sonner.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/switch.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/table.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/tabs.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/textarea.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/tooltip.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/accordion.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/alert.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ui/avatar.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/providers/notification-provider.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/providers/inbound-call-popup-provider.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/providers/auth-provider.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/providers/general-settings-provider.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/providers/editor-draft-provider.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/providers/color-theme-provider.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/activities/activities-mobile-list.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/activities/activity-form.tsx` | **PARTIAL** | DONE-SOURCE: searchable related pickers; date-only/label/typed-field acceptance remains. |
| `src/app/dashboard/activities/columns.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/activities/create-activity-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/activities/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/leads/[id]/page.tsx` | **PARTIAL** | Contextual application creation and expanded feed exist; mobile Call, related tabs, Back and corrections remain. |
| `src/app/dashboard/leads/columns.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/leads/create-lead-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/leads/edit-lead-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/leads/lead-form.tsx` | **OPEN** | Still metadata-based; status/email semantics and duplicate preview remain UI-05. |
| `src/app/dashboard/leads/lead-quick-view.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/leads/mobile-list.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/leads/page.tsx` | **PARTIAL** | Search/sort/bulk error handling exist; list context/import/mobile actions remain UI-04/06/14. |
| `src/app/dashboard/lists/[id]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/lists/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/opportunities/[id]/page.tsx` | **PARTIAL** | StagePath/contextual creation exist; Back/mobile/related record and correction acceptance remains. |
| `src/app/dashboard/opportunities/create-opportunity-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/opportunities/edit-opportunity-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/opportunities/opportunity-form.tsx` | **PARTIAL** | DONE-SOURCE: searchable RecordPicker; remaining metadata/copy/validation acceptance UI-05. |
| `src/app/dashboard/opportunities/page.tsx` | **PARTIAL** | Search/sort/board/list exist; list context/mobile actions/board touch acceptance remain. |
| `src/app/dashboard/tasks/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/tasks/queues/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/views/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/ai/ai-assistant-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/detail-shell/detail-page-header.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/detail-shell/record-summary.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/detail-shell/workspace-tabs.tsx` | **OPEN** | Still group/pressed-button sections; shared tab/panel acceptance UI-11. |
| `src/components/kanban/kanban-board.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/leads/custom-fields-card.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/leads/lead-contact-card.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/next-best-action/nba-count-chip.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/next-best-action/nba-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/next-best-action/nba-pending-approvals-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/opportunities/kanban-board.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/opportunities/kanban-card.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/opportunities/opportunity-stage-analytics.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/opportunities/opportunity-stage-history.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/scoring/predictive-score.tsx` | **OPEN** | Actual producing version/fallback/probability semantics remain UI-17 dependencies. |
| `src/components/tasks/apply-playbook-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/tasks/related-tasks-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/tasks/task-checklist-dependencies-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/tasks/task-recurrence-escalation-fields.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/timeline/timeline.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/views/save-view-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/views/view-row-actions.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/views/view-switcher.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/automations-v2/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/automations-v2/[id]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/automation/expressive-node.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/automation/TestWorkflowDialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/automation/EnrollRecordsDialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/automation/execution-log-viewer.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/forms/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/forms/[formId]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/form-editor.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/logic-builder.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/style-editor.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/crm-placement-editor.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/EmbedCodeDialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/submissions-table.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/form-analytics.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/public-form-renderer.tsx` | **PARTIAL** | DONE-SOURCE: PhoneInput/shared validation/honeypot; branding and all mobile semantics remain. |
| `src/components/forms/public-form-page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/contextual-forms-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/forms/mui-dynamic-field.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/bootstrap/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/case-survey/[id]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/applications/[id]/page.tsx` | **PARTIAL** | DONE-SOURCE: back-links/contact actions; full stage/document acceptance remains. |
| `src/app/dashboard/applications/numbering/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/applications/page.tsx` | **PARTIAL** | DONE-SOURCE: mobile cards present; full application permission/state/document flows not browser-certified. |
| `src/app/dashboard/approvals/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/call-center/campaigns/[id]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/call-center/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/cases/[id]/page.tsx` | **PARTIAL** | Case assignment/context creation improved; separate record layout/history and field labels remain. |
| `src/app/dashboard/cases/page.tsx` | **OPEN** | Common sorting/selection/mobile-card/URL-state workflow remains incomplete. |
| `src/app/dashboard/exports/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/layout.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/leaderboard/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/my-points/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/payouts/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/f/[slug]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/layout.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/login/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/audit-logs/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/impersonation-review/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/layout.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/marketplace/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/module-bundles/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/module-health/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/privileged-actions/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/retention/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/schema-status/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/tenants/[id]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/tenants/create-tenant-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/platform-admin/tenants/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/public-form/[id]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/reset-password/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/unsubscribe/[outboxId]/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/applications/application-eligibility.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/applications/application-workflow.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/applications/document-actions.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/applications/fields.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/auth/feature-gate.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/auth/role-guard.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/auth/super-admin-guard.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/cases/create-case-button.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/catalog/catalog-entity-manager.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/exports/queue-export-button.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/telephony/call-recordings-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/telephony/call-script-panel.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/telephony/log-call-outcome-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/settings/layout.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/settings/components/sidebar-nav.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/settings/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/settings/color-theme-picker.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/settings/mode-toggle.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/settings/my-activity-tab.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/settings/integrations/page.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/app/dashboard/settings/marketplace/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/service-desk/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/ai-assistant/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/api-keys/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/mfa/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/sessions/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/password/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/scim/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/call-campaigns/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/call-campaigns/[id]/analytics/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/call-dispositions/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/call-scripts/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/agent-availability/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/catalog/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/custom-fields/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/custom-fields/create-custom-field-dialog.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/dedupe/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/duplicate-rules/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/modules/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/privileged-actions/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/task-playbooks/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/task-sla-policies/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/teams/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/teams/[id]/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/teams/create-team-dialog.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/permission-templates/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/permission-templates/create-template-dialog.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/governance/audit-logs/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/app/dashboard/settings/governance/gdpr/page.tsx` | **SUPERSEDED** | Historical path absent/moved; inspect replacement and legacy redirect before closure. Do not recreate automatically. |
| `src/components/admin/custom-field-manager.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/admin/create-tenant-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/admin/features-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/admin/module-health.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/admin/retention-policies.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/admin/simulate-distribution-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/admin/tenant-usage-limits.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/governance/record-history.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/integrations/external-push-badge.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/integrations/external-push-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/roles/permission-matrix.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |
| `src/components/roles/role-editor-dialog.tsx` | **VERIFY** | Current path inventoried; historical sub-findings are not individually closed. Use module acceptance plus targeted current-source/browser evidence. |


## 8. Handoff and progress convention

This document is the single current UI backlog. Keep the five older audits as history with dated reconciliation notes, not competing active plans. After each implementation slice, update its UI IDs here with changed paths, exact checks, unresolved behaviour and date; mark DONE only for the acceptance actually demonstrated. Record source, fixture-browser, real local integration, reviewed, deployed and production-accepted states separately.

**Next agent:** read repository AGENTS instructions, this document and the relevant current workstream ledgers; inspect the latest working-tree changes before implementation. Read the branding handoff first: UI-01 is locally implemented with live-domain acceptance pending, UI-02 has local viewport evidence, and UI-03 is resolved for the fixed-format policy. Resolve shared release gates with their owners; then continue UI-04 and the remaining documented packages. Coordinate shared-file ownership and ask genuine product decisions one at a time. Do not rewrite completed shared components, restore retired files, overwrite another agent's work, alter the independent website, write to Git or make production changes. This review itself authorises no implementation, migration, domain/DNS/provider change or deployment.

**Original audit slice:** documentation and isolated visual/source inspection only. No CRM database writes, provider calls, credentials, environment changes, dependency installation, migration, commit, push or production change. Temporary audit processes must be stopped at completion. Later work should replace VERIFY with evidence, never with an assumption.

**Final verification, 14 December:** 28 local documentation links and fenced blocks checked; 77 core, 20 round-2, 30 parity and 44 additional navigation/context/accessibility dispositions are present; 130 route rows and 233 historical-file rows are present. The five referenced historical documents now point to this single current backlog. Concurrent changes outside the review were observed and preserved; no independent website change was observed. The isolated port-3100 server was stopped. Application/backend/ML test suites and real-role/production acceptance were not rerun.

**Implementation follow-up, 14 December:** see the dated status table above and [TENANT_BRANDING_HANDOFF.md](TENANT_BRANDING_HANDOFF.md). The original no-implementation audit scope does not describe the subsequently approved local branding work. No normal-dev migration, production change, live DNS mutation, credential change or Git write was performed.
