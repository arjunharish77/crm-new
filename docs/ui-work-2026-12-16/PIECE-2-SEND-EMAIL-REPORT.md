# Piece 2: "Send email" on lead and opportunity pages (report, 2026-12-16)

Status: **implemented and unit/route/UI tested locally**. Not deployed, not applied to any database, no git commands run. No LEDGER or handoff file edited.

## What was built

- **Lead and opportunity pages** now have a **Send email** button in the header's quick actions, and an **Email** item in the phone bottom bar. On an opportunity, the email goes to its lead's address.
- When the record can't be emailed (no email you can see, Do not Email, suppressed address), the button is **aria-disabled but still focusable**. The reason is its accessible description (sr-only text) and its tooltip, and tapping it shows the reason as a toast. It is never a silent no-op. The page re-checks after the record's email changes, after a do-not-contact flag is switched in the Contact flags card (a small event), and each time the composer opens.
- **Composer dialog** (`sm:max-w-2xl`; the existing Dialog already fits narrow screens; footer stacks on phones; iframes and fields are `w-full min-w-0`). It has these fields:
  - **To**: the record's own address, read-only.
  - **From**:
    - Communications route: only the senders this person may use for BUSINESS_COMMUNICATION (`listAvailableSenders`), with their default preselected. With no default, "Choose automatically (workspace rules)" is offered. With no sender, it says so.
    - Legacy route: the workspace's default legacy sender identity, read-only (no picker).
    - Senders switched off for the workspace: the message says so.
  - **Template (optional)**: one-to-one templates only, grouped as "Editable" and "Designed (sent as is)". Picking one over text you've written asks before replacing it.
  - **Subject** (required) and **Message**, written in the template builder's `RichTextEditor`. Headings are hidden, there are no variable chips, and the per-link "Don't track" checkbox is hidden (new optional `linkTracking` prop, default unchanged).
  - **Preview** and **Send**. The Send label reads "Send for approval" when approval applies. Toasts say "Email queued…", "Email sent for approval…" or (legacy suppressed) "wasn't sent…". After a send, the activity feed refreshes.
- **Designed templates** (blocks, custom HTML) show a read-only subject, a sandboxed `<iframe sandbox="">` preview filled with the record's values, and a note that the template is sent exactly as designed. Fields hidden from the user show as •••.

## Files

New:
- `src/lib/server/manual-email.ts`: context, template render, preview, send, approved-send execution.
- `src/lib/server/manual-email-templates.ts`: template filter, server-side filling, designed preview.
- `src/lib/server/manual-email-http.ts`: error mapping (`USER_MESSAGE` codes).
- `src/lib/communication-html/composer-email.ts` (server only): document → sanitized HTML → text.
- `src/lib/communication-templates/composer-doc.ts` (client-safe document helpers).
- `src/app/api/communications/compose/email/route.ts` (GET context, POST send).
- `src/app/api/communications/compose/email/template/route.ts` (GET render template for record).
- `src/app/api/communications/compose/email/preview/route.ts` (POST preview).
- `src/components/communications/composer/` with these files:
  - `types.ts`
  - `use-email-composer.ts`
  - `send-email-button.tsx`
  - `email-composer-dialog.tsx`
  - `email-composer-form.tsx`
- Tests:
  - `tests/manual-email-content.test.ts`
  - `tests/manual-email-routes.test.ts`
  - `tests/email-composer-ui.test.ts`

Changed:
- `src/app/dashboard/leads/[id]/page.tsx` and `src/app/dashboard/opportunities/[id]/page.tsx`: hook, header button, phone bar item, dialog.
- `src/lib/server/comm-send-intent.ts`:
  - optional 5th parameter `SendIntentOptions { composerHtml }`;
  - `loadContent` sanitizes composer HTML;
  - the request hash includes `html` only when present;
  - new export `templateVariableValuesForRecord`.
- `src/lib/communication-html/render.ts`: new export `renderRichTextFragment`.
- `src/lib/server/privileged-actions.ts`: in the AI_EXTERNAL_SEND case, `payload.kind === "RICH_EMAIL"` goes to `executeApprovedManualEmail`.
- `src/components/communications/templates/builder/rich-text-editor.tsx`: optional `linkTracking` prop. Another agent added `insertMenu` to the same file at the same time; both props are now merged in the signature.
- `src/components/leads/contact-flags-card.tsx`: emits the "contact flags changed" event after a successful change.

Not touched: `view-row-actions.tsx`, `manual-messages.ts` logic (only `isExternalSendApprovalRequired` is reused), piece 1 and 4 files.

## Design decisions

### Sanitising: no browser HTML is accepted at all
The composer sends the **editor's structured document** (the WP-3B `RichTextDoc` the template builder already stores), never HTML. The builder already worked this way ("editor HTML is never sent to the server"). This is a deliberate tightening of "sanitise the composer HTML on the server": there is no browser HTML to trust or distrust. On the server (`composer-email.ts`):
1. The document is validated again with `richTextDocSchema`. Only allowed nodes and marks get through. Link schemes are limited to https/http/mailto/tel; `javascript:` and `data:` are refused.
2. HTML is built from escaped text by the template renderer (`renderRichTextFragment`).
3. That HTML goes through the shared sanitizer, `sanitizeEmailHtml`.
4. The plain-text alternative is derived from the **sanitized** HTML (`htmlToText`).

**Defence in depth in the send intent.** `createSendIntent` still refuses `html` from every request body (`HTML_NOT_SUPPORTED`, so the public `/api/communications/messages` contract is unchanged). Only the server-side option `composerHtml: true` lets HTML through, and only for `INDIVIDUAL` + USER actor; anything else gives `INVALID_REQUEST`. Even then, the fragment is **sanitized again inside the intent**: it goes through `templateHtmlForDelivery({editorType:"custom_html"})`, which calls `renderCustomHtmlDocument` → `sanitizeEmailHtml` + the shell, and then through the WP-3C delivery pipeline like any HTML template. No unsanitized HTML can reach a snapshot, whoever calls.

**No placeholders.** A variable chip, `{{…}}` text or a link to `{{system.*}}` left in the subject or body (after snippet expansion) is refused (`PLACEHOLDER_NOT_ALLOWED`). `{{snippet:key}}` expands as for today's manual message, inside text nodes, so the snippet text is escaped too.

### Template variables are filled on the server
- **Simple templates** (plain, rich_text) are filled by `GET …/compose/email/template`, using the same record scope and field permissions as a send (`templateVariableValuesForRecord` reuses the intent's `loadRecord` and `variableValues`). Hidden or empty fields become their default, or empty, and are listed as "No value for …". Legacy token templates use `tokenDefaults`, as the legacy send does. The filled text is then the person's own editable content. What is sent is that edited content, re-processed on the server; no client substitution is trusted.
- **Designed templates** are sent **by `templateId`**. The intent renders them with permitted values.

### Template filter (one-to-one only)
A template is offered only if all of these hold:
- EMAIL, active, purpose BUSINESS_COMMUNICATION or TRANSACTIONAL (never MARKETING, never purpose-less legacy rows);
- no send blocker under the workspace approval policy (`templateVersionSendBlockers`);
- newest usable version per name + locale.

**Designed templates only when the purpose is BUSINESS_COMMUNICATION and the route is COMM_SERVICE.** The composer always sends BUSINESS_COMMUNICATION and the intent refuses a template whose purpose differs (`TEMPLATE_PURPOSE_MISMATCH`). So a *designed TRANSACTIONAL* template is not offered. A *simple* TRANSACTIONAL template is offered (its content is sent as business email).

### Routing (WP-N), always category BUSINESS_COMMUNICATION, source MANUAL
The send runs `decideLegacyEmailRoute(routing, { source: "MANUAL", recipient, userId })`, the same decision and canary as every manual message. Each route then works as follows.

**COMM_SERVICE**
- Uses `createSendIntent("INDIVIDUAL", {kind:"USER", user}, { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", senderId?, recipients: [{to, record}], subject+text+html | templateId })`.
- The intent enforces:
  - the WP-A gate (COMMUNICATIONS_EMAIL entitlement, permission, emergency stop, reputation);
  - sender permission and tenant isolation (another workspace's or a non-permitted `senderId` is refused by the WP-G resolver);
  - the template's tenant, approval and purpose;
  - record scope and the record-email binding;
  - WP-H eligibility (Do not Email, suppression);
  - credits (WP-I).
- Its refusals are mapped to plain messages.
- The timeline entry comes from the WP-L projection (as for today's routed manual messages).

**LEGACY**
- **Inspected:** the B10 connectors send **text only** (SMTP `sendSmtpEmail` gets `body`; the generic HTTP connector fills `{{body}}`), and the legacy path refuses new-model templates (`TEMPLATE_REQUIRES_COMMUNICATIONS_PATH`).
- So the composer sends the **derived plain-text part** and the subject through `queueCommunicationForTenant` (source MANUAL, record-linked). That is the same path, checks and timeline activity (`createMessageActivity`) as today's list-view message.
- The composer says "This workspace sends plain-text email: formatting is turned into plain text", and the preview shows that text.
- Legacy sender identities have no per-user permission model, so there is **no From picker**: the From field shows the workspace default, and a `senderId` is refused (`SENDER_NOT_SUPPORTED`).
- Designed templates are not offered and are refused if sent.
- The COMMUNICATIONS_EMAIL entitlement gate does not apply on this route (unchanged from today's legacy manual messages).

### Checks before either route
- The record must be one the person can open (scoped, field-masked `getRecordContactAddresses`; otherwise 404).
- The recipient is **taken from the record on the server**. The body schema is strict: `recipient`, `html`, `tenantId` and `category` are refused.
- Do not Email and suppression are refused up front with a clear 422, through the same checks both routes use (`isSuppressed` and `legacyPreferenceBlock`). Both routes check again when they write.
- Another workspace's `templateId` is 404 (tenant-scoped read).
- The GET context reports the block, so the button is disabled with the reason.

### Approval (`isExternalSendApprovalRequired`)
- A non-admin's email becomes an `AI_EXTERNAL_SEND` request with `kind: "RICH_EMAIL"`. Its payload holds:
  - the record, recipient and sender;
  - subject + plain text, for the approver;
  - the composed document (snippets expanded), or the `templateId`.
- On the legacy route, a sender choice or designed template is refused **before** a request is created.
- On approval, `executeApprovedManualEmail` re-reads the requester (active, same workspace), then runs every check again: record access, same address, Do not Email, template, route, sender. It composes and sanitizes the content again, sends as the requester, and writes an audit row.
- Admins send directly.

## Tests run (all on Node 24)

All passed, except where noted:
- `npx tsc --noEmit -p tsconfig.json`: clean.
- `npx eslint <changed files>`: clean.
- `npm run -s lint:crm`: exit 0.
- `npx vitest run` on the new tests: **3 files, 53 tests passed**. Later run together with the related suites below: **16 files, 290 tests passed**.
  - `tests/manual-email-content.test.ts` (17):
    - document → sanitized HTML (bold, italic, breaks, lists, links) and text derived from it;
    - HTML-looking text is escaped;
    - schema refuses `javascript:` and `data:` links, unknown nodes, browser HTML strings and empty bodies;
    - placeholders refused; subject rules;
    - preview is inert;
    - the intent refuses `composerHtml` for WORKFLOW, API and BULK;
    - the intent's custom-HTML shell strips `onclick`, `javascript:`, `<script>` and http images;
    - business email gets no footer;
    - document helpers;
    - template filter: marketing, purpose, channel, archived, approval policy, rejected, designed only BC + COMM_SERVICE, newest version;
    - variable filling: values, defaults, hidden/empty reported, system placeholders blanked, snippets kept, legacy defaults.
  - `tests/manual-email-routes.test.ts` (25):
    - 401 and 403; 404 for an unopenable record; strict body;
    - no email 409; Do not Email 422 on both routes with nothing written; suppressed;
    - context blocked reasons;
    - LEGACY: text through the legacy queue, MANUAL, no HTML or sender; sender and designed template refused; context shows the default sender and editable templates only;
    - COMM_SERVICE: intent called as INDIVIDUAL / USER / BUSINESS_COMMUNICATION / `business_updates` with sanitized HTML + text and `composerHtml: true`; designed template by id; foreign template 404; marketing template 409; simple template id 400;
    - foreign sender refusal passed through with message; FEATURE_DISABLED and INSUFFICIENT_CREDITS passed through;
    - context lists only business senders with the default preselected; senders off reported;
    - approval: pending, payload, legacy refusals before the request, admin sends directly;
    - template endpoint: values filled; designed preview; foreign and marketing refused;
    - preview per route;
    - approved execution: re-read requester, re-checks, audit, refusals.
  - `tests/email-composer-ui.test.ts` (11):
    - button no-email and Do-not-Email states (`aria-disabled`, still focusable, reason in sr-only description and tooltip), phone bar variant, ready state, loading and error reasons;
    - form: To read-only, From combobox labelled, designed template read-only (locked subject, sandboxed iframe, no editor);
    - legacy plain-text note and default sender;
    - blocked-while-open alert, approval note, unfilled note;
    - no-sender note; legacy text preview;
    - outcome toasts.
- Related existing suites re-run, all passed: `manual-messages`, `comm-wpj-send-intent`, `comm-wpj-routes`, `comm-wpn-legacy-routing`, `privileged-actions`, `ai-assistant`, `communication-html-render`, `communication-html-pipeline`, `comm-campaign-intent-links`, `comm-send-intent-click-tracking`, `dnc-preferences-wiring`, `phase-a-ui-fixes`, `communication-template-builder`. A wider batch of 25 files (415 tests) also passed except `communication-template-builder`, which failed twice mid-way while another agent was rewriting the builder files. It passes now.

## Limits / not done

- **No DB-backed smoke was run.** The server paths are proved with mocked DB, intent, queue and sender layers. The real `createSendIntent` with `composerHtml` (snapshot, credits, outbox row) and the legacy queue write were not exercised against PostgreSQL. A disposable-cluster smoke in the style of `scripts/comm-wpj-send-intent-e2e.ts` is the natural next step. The app was not run in a browser either: no visual or mobile check beyond the static render tests and layout classes.
- Out of scope, as agreed: CC/BCC, attachments, scheduling.
- **Designed TRANSACTIONAL templates are not offered**, because the category is always BUSINESS_COMMUNICATION and the intent requires the purpose to match. Simple TRANSACTIONAL templates are offered.
- **Legacy route:**
  - plain text only, sent from the workspace default sender with no choice of sender (B10 connector limits);
  - no COMMUNICATIONS_EMAIL gate (unchanged legacy behaviour);
  - an emergency stop, reputation hold or monthly limit after the pre-check records the message as SUPPRESSED, and the UI shows a warning toast.
- Custom fields in simple templates stay unfilled, as on the intent path ("hidden": default or empty, reported).
- The page loads the composer context once per detail-page view (route, senders, templates, approval flag), plus again on open and after flag or email changes.
- The Views list "Send message" row action is unchanged.

## Addendum (2026-12-16, coordinator follow-up): DB-backed end-to-end check

This closes the "proven only with mocks" gap for the two send paths: the server-only `composerHtml` path in `comm-send-intent.ts`, and the legacy queue write.

### New script: `scripts/comm-composer-email-e2e.ts`
It is named `*-e2e.ts`, not `*-smoke.ts`, on purpose, the same as `scripts/comm-wpj-send-intent-e2e.ts`:
- It builds its own database and logins on an **empty disposable cluster**.
- It accepts only loopback ports **55920-55939**, or the port `CI_PG_PORT` names on GitHub Actions (`scripts/lib/ci-disposable-port.ts`).
- CI's generic smoke loop runs every `*-smoke.ts` against the CI database itself, which this script must not touch.
- Wiring it into CI would need a step like the "native smokes on their own cluster" step. That means a `ci.yml` change, which I did not make.

What the script does:
- Creates a generated database and three generated logins: a superuser for setup, the app login (BYPASSRLS + comm reader grant) and the restricted runtime login (NOBYPASSRLS). Every URL is asserted to be loopback, on the expected port, database and login.
- Runs the full migration chain.
- Then, in **both `ENFORCE_TENANT_RLS` modes**, calls the real server functions the routes call (`manual-email.ts`, `createSendIntent`, `approvePrivilegedActionRequest`), with fresh workspaces each mode.
- Workspace A is moved through the real `TenantEmailRouting` transitions, LEGACY → SES_CANARY → **SES**. Workspace B is a second SES workspace. Workspace L has no routing row, so it is LEGACY.
- In RLS=true mode, a **revoke probe** proves both composer routes write through the restricted runtime login.

Checks (18 in total: 1 for the migration, 8 per mode, plus the RLS probe in mode true):
1. **SES / COMM_SERVICE**
   - Context: route, recipient, default business sender preselected, one-to-one templates only (marketing and the other workspace's excluded). A sender the user may not use is not offered.
   - A simple template is filled from the record.
   - A rich-text send produces exactly **one COMM_SERVICE row and nothing on the legacy queue**:
     - the row is BUSINESS_COMMUNICATION, INDIVIDUAL, USER actor, purpose `business_updates`, about the lead, created by the person;
     - its outbox body and subject are empty: the content is only in the snapshot;
     - **one credit reservation in state RESERVED** and one live snapshot.
   - The sealed snapshot, read back through `readSentSnapshotForDispatch`:
     - keeps the formatting: `<strong>`, the list, the link;
     - has **no `<script>`, no `on*=` handler on any element, no `javascript:`**; the typed `<script>` text is escaped;
     - has the **plain-text part** and no unsubscribe footer.
   - Hostile HTML passed straight to `createSendIntent` with `composerHtml` (onclick, `javascript:` link, `<script>`, http tracking image) is **sanitized again by the intent** before the snapshot. The same HTML without the option is refused `HTML_NOT_SUPPORTED`; the option on a WORKFLOW is refused `INVALID_REQUEST`.
   - Refused, with **nothing written** (no outbox row, reservation, live snapshot or request):
     - browser HTML instead of the document;
     - a document node carrying an `onclick` attribute;
     - a `javascript:` link;
     - a `recipient` field in the body;
     - **a sender the staff member may not use (`SENDER_NOT_PERMITTED`)**;
     - **another workspace's sender (`SENDER_NOT_FOUND`)**;
     - **another workspace's template (`TEMPLATE_NOT_FOUND`)**, on both send and render;
     - another workspace's lead;
     - a **marketing template (`TEMPLATE_NOT_ALLOWED`)**.
   - The staff member's permitted sender is accepted.
2. **Designed template by id**: the outbox row carries the `templateId`; the snapshot subject and HTML have the record's values ("Your brochure, Asha Rao" / "Designed for Asha Rao"); the version is marked used; the inert read-only preview renders.
3. **LEGACY**
   - Context: route LEGACY, plain text, workspace default sender, no designed templates.
   - The send goes through `queueCommunicationForTenant` as **one LEGACY row and no COMM_SERVICE row or credits**:
     - source MANUAL, `sourceId`/entity = the lead, status QUEUED, subject, recipient, no sender id, created by the person;
     - the body is the **plain-text part** (list and link in text form, no HTML markup; typed `<script>` kept as text, since the connector sends text/plain);
     - a **timeline activity** is created (`activityId` set).
   - Refused with nothing written: a chosen sender (`SENDER_NOT_SUPPORTED`), and a designed template on send and render (`TEMPLATE_NOT_ALLOWED`).
4. **Do not Email lead**: reported by the context and refused **up front on both routes** (`DO_NOT_EMAIL`), nothing written.
5. **Approval** (`AiProviderSettings.approvalRequiredForExternalSends`), on both routes:
   - A staff member's email gives `PENDING_APPROVAL` and **one RICH_EMAIL `AI_EXTERNAL_SEND` request** (approver-readable subject and text, document stored), with nothing sent or reserved.
   - The workspace admin approves through the real `approvePrivilegedActionRequest`; the status becomes EXECUTED.
   - The email is **re-composed and queued as the requester**:
     - COMM_SERVICE: one row plus one reservation, snapshot sanitized;
     - LEGACY: one MANUAL plain-text row.
   - An admin sends directly with approval on.

### Results
- **Composer e2e:** 18 checks, `PASS … both ENFORCE_TENANT_RLS modes`, exit 0.
  - Cluster: disposable PostgreSQL 16.14 (Homebrew binaries) on 127.0.0.1:55920, `unix_socket_directories=''`, generated password (kept in a mode-600 scratch file, never printed).
  - Generated DB/role count after cleanup: 0:0. The cluster was stopped and its data directory deleted.
  - One run before the RLS revoke probe was added also passed (17 checks).
- **`scripts/comm-wpj-send-intent-e2e.ts`, unchanged:** 30 checks, `PASS: WP-J guarded send intent end to end … both ENFORCE_TENANT_RLS modes … real communications service … loopback SES stand-in`, exit 0. Generated DB/role count after cleanup: 0:0.
  - The script's own guard accepts only ports 55640-55649 and a throwaway Redis on 127.0.0.1:6397. To run it *unchanged*, I used a **separate disposable cluster on 127.0.0.1:55640**, outside the 55920-55939 range set for this piece, with the same safety settings: loopback, generated password, no unix socket, deleted afterwards. I also ran a throwaway `redis-server` (127.0.0.1:6397, no persistence) and shut it down afterwards. Both data directories were removed, and neither port is listening now.
- `npx eslint scripts/comm-composer-email-e2e.ts`: clean. `npm run -s lint:crm`: exit 0. The three unit/route/UI test files still pass (53 tests).
- `npx tsc --noEmit`: my files are clean. The only error at the time of the run was in `src/app/dashboard/settings/integrations/page.tsx` (missing `WEBHOOK_DELIVERY_STATUS_CLASSNAMES`). That is piece 1's file, being edited in parallel, and was not touched by me.

### Remaining limits
- The composer e2e calls the server functions directly. The HTTP routes (auth, rate limit, JSON mapping) are covered by the route tests with mocks, not natively.
- The COMM_SERVICE messages were queued but not claimed or sent by the communications service here. The claim → SES path for a normal intent row is covered by the WP-J e2e, which still passes.
- Still no browser or mobile visual check.
