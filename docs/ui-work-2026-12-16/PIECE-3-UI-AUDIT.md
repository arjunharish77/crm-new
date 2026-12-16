# Piece 3: UI/UX audit of email, Communications and the template builder (2026-12-16)

Scope: Communications (`src/app/dashboard/communications/**`, `src/components/communications/**`), Settings › Messaging & AI email pages (`src/app/dashboard/settings/messaging/**`), Platform admin › Communications (`src/app/platform-admin/communications/**`), and the other tabs of Settings › Integrations (issues only; External push and Imports are being fixed by another agent and are not covered here).

This is a read-only audit: no source was changed. Line numbers are from the working tree on 2026-12-16. Already planned elsewhere, so not repeated here: the lead-page Send email button and subject field, the External push URL/API-key display and stale banner, and the lead import wizard.

Severity: **High** = blocks or misleads a non-technical admin, or is a bug. **Medium** = friction, inconsistency or unclear copy that a user notices. **Low** = polish.
Tags: **[QW]** quick win (copy or CSS only, or a one-line swap). **[L]** larger change (new behaviour, layout or API wiring).

---

## 1. Summary: top 10 issues by user impact

1. **A new template can't reach a campaign, and nothing says why (High, workflow).** The campaign picker lists only APPROVED versions (`campaign-composer.tsx:312`, `communication-template-catalogue.ts:851`). The template builder has no "Submit for approval" or "Approve" action. Approval is only in Settings › Integrations › "Email, SMS & WhatsApp" (`section-messaging.tsx:181` → `template-approval-card.tsx`). An admin builds a template, opens a new campaign and can't find it.
2. **The template builder raises errors the user didn't cause (High).** A new Custom HTML template starts with `{{first_name}}` (`template-builder.tsx:75`), but that variable isn't declared, so "Fix these before saving" appears straight away. The heading hint also suggests typing `{{first_name}}` (`block-properties.tsx:116`). A variable has to be declared in a panel at the bottom of the page before it can be used. The "Insert variable" menu appears only after that (`rich-text-editor.tsx:174`).
3. **Builder validation messages show internal codes and data paths and don't point at the block (High).** `issueText` (`builder/types.ts:95-99`) turns a code into words and adds the server's location path, so the user sees something like "Template variable unknown (first_name) — design.blocks.3.content.0.0". Clicking a message doesn't select the block.
4. **The Email setup checklist shows raw codes and vendor jargon (High).** It prints "Missing: FEATURE_OFF_COMMUNICATIONS_EMAIL, DNS_PENDING:AWAITING_DNS, SES_TENANT_NOT_ENABLED…" (`email-setup-checklist.tsx:46`) and "…move this workspace's email to Unnatify email it still needs: <codes>" (`:69`). Summaries mention "Amazon SES" (`setup-checklist.ts:92,106,109,120`).
5. **Old "sending isn't available yet" text is still shown (High).** It appears on a verified domain (`domain-detail.tsx:60`), in the Domains header (`domains/page.tsx:124`, "…can later be sent…"), in the Reply-To help (`senders/page.tsx:249`), on the platform Email domains page (`platform-admin/.../email-domains/page.tsx:46`) and in the credits price row (`email-credits/page.tsx:58`). An admin who just verified a domain is told they can't send.
6. **Builder layout and safety (High).** The properties panel sits under the block list, so the selected block's settings can be a long scroll away (`template-builder.tsx:296-343`). Below `xl` the preview drops to the bottom of the page, under Variables. The "Desktop" preview shrinks without saying so (`email-preview.tsx:51`). There is no unsaved-changes guard in the builder or the campaign composer, although `hooks/use-unsaved-changes-guard.ts` exists. Deleting a block has no undo.
7. **The campaign flow ends in a second step people don't expect (Medium-High).** The composer has a Schedule section, but "Submit" only submits. The campaign must then be scheduled from the campaign page ("Submitted and approved: schedule it or send it from the campaign page", `campaign-composer.tsx:268`; `campaign-actions.ts:37`). Subject is required even when the template has one (`:302`). The template's raw blocker codes are shown (`:311`). The campaign page shows the sender as "Chosen sender" (`campaigns/[id]/page.tsx:215`).
8. **Bug: the AI assistant page stays on "Loading…" forever if loading fails.** The `ErrorState` return is inside `saveSettings` (`ai-assistant/page.tsx:72`), and the page only checks `!settings` (`:123`). The "Allowed modules" label is also tied to the wrong input (`htmlFor="ai-field-9"` at `:205`; the same id is reused at `:271`).
9. **Email setup is spread out and its pages don't link to each other (Medium-High).** Domains, senders, templates and setup live in Communications. Routing, credits, alerts, approvals and preferences live in Settings › Messaging. The SMTP connector, plain-text templates and template approval live in Settings › Integrations. Domains → Senders → Routing have no links between them (`shared-sender-form.tsx:44` and `email-routing/page.tsx:188` name the page in plain text). Email setup is the last item in the Communications nav (`communications-navigation.ts:29`). Campaigns has no "not ready to send" banner.
10. **The Integrations › "Email, SMS & WhatsApp" tab is for developers (Medium-High).** SMTP is set up by editing "Public Config JSON" and "Secret Config JSON" (`section-messaging.tsx:108-120`). The tab has a second "EMAIL Template" editor (`:188-243`) next to the Communications template builder, without saying which to use. Headings are in Title Case and raw channel codes appear ("EMAIL Provider", "EMAIL / SMTP", raw outbox statuses).

---

## 2. Findings by area

### 2.1 Template builder (`src/components/communications/templates/builder/**`, `src/app/dashboard/communications/templates/**`)

#### Quick wins
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| TB-01 | High | `template-builder.tsx:75` | A new Custom HTML body uses `{{first_name}}` with no declared variable, so it fails validation on first render. | Default to `<p>Hello,</p>` and keep the unsubscribe and postal-address placeholders. Or declare `first_name` → lead first name in the starting draft. [QW] |
| TB-02 | High | `block-properties.tsx:116` | The heading hint "You can type a variable such as {{first_name}}" invites an "unknown variable" error. | Change to "Add variables under Variables, then type `{{key}}`." Better: list the declared keys (see TB-20). [QW] |
| TB-03 | High | `builder/types.ts:95-99`, `template-builder.tsx:282-288` | Messages show code words and raw locations (`design.blocks.3.content…`). | Add a `CODE → sentence` map (TEMPLATE_VARIABLE_UNKNOWN → "`{{x}}` isn't set up. Add it under Variables.") and a `location → "Block 4 (Text)"` formatter. Drop the raw path. [QW for copy; the click-to-select part is TB-21] |
| TB-04 | Medium | `template-builder.tsx:274,277`; `template-list.tsx:38-39` | Approval status and send blockers are shown as lowercased enums ("pending approval", "template html not rendered, template not approved"). | Use `TEMPLATE_APPROVAL` labels and tones (`template-approval-card.tsx:23`) as a `StatusBadge`. Map each blocker to a sentence ("Waiting for approval", "Save once to build the email"). [QW] |
| TB-05 | Medium | `block-properties.tsx:135` | The image error says "Uploads arrive once malware scanning exists." That is developer-speak, and there is no upload. | "Paste the https address of an image you host (for example on your website)." [QW] |
| TB-06 | Medium | `email-preview.tsx:92` | The not-tracked reason is a lowercased code (`not tracked (system link)`). | Map the reasons to plain words. [QW] |
| TB-07 | Medium | `email-preview.tsx:59-60` | Masked or missing variables are listed as raw keys. | Show each variable's label (from `variables[].label` or the field label). [QW] |
| TB-08 | Low | `block-canvas.tsx:104` vs `:40` | A selected footer gets only a border colour. Body blocks also get a ring. | Add `ring-2 ring-primary/20` when the footer is selected. [QW] |
| TB-09 | Low | `block-canvas.tsx:101` | The empty canvas just says "Add a block to start." | Use an empty state that suggests Heading → Text → Button, or a one-click "Start with a basic layout". [QW] |
| TB-10 | Low | `block-canvas.tsx:85` | Block descriptions exist only as `title` tooltips. Touch and keyboard users never see them. | Show a short description under each palette button, or use the Tooltip component. [QW] |
| TB-11 | Low | `block-properties.tsx:275` | "Language code" with "Use a code like en or en-IN" is jargon in Email settings. | Rename to "Email language" with a small Select (English, Hindi, …). Or move it under "Advanced". [QW] |
| TB-12 | Low | `template-builder.tsx:205,284` | A preview validation failure shows "Fix these before saving:" although no save was attempted. | Title it "Problems found" and change it to "Fix these before saving" only after a Save click. [QW] |
| TB-13 | Low | `templates/[id]/page.tsx:36` | Says "Plain-text templates are edited in Settings › Email, SMS & WhatsApp" with no link. | Add a link to `/dashboard/settings/integrations?section=messaging`. [QW] |
| TB-14 | Low | `templates/page.tsx:81`, `[id]/page.tsx:31` | Loading is plain "Loading…" text. | Use `TableSkeleton` or a page skeleton, like Campaigns does. [QW] |

#### Consistency
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| TB-15 | Medium | `template-builder.tsx:114,131,260`; `block-properties.tsx:69,81,93,244`; `rich-text-editor.tsx:111,178`; `email-preview.tsx:36` | Raw `<select>`, `<input type=checkbox>` and `<input type=color>` are used. The shared `ui/select`, `ui/checkbox` and `ui/color-picker` exist. | Swap in the shared components (`Choice` → `Select`, `Toggle` → `Checkbox` or `Switch`, `ColourInput` → `ColorPicker`). |
| TB-16 | Medium | `rich-text-editor.tsx:114-115` | The link form's Apply and Cancel are hand-styled `<button>`s. | Use `Button size="xs"`. |

#### Larger changes
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| TB-17 | High | builder overall; `campaign-composer.tsx:312`; `section-messaging.tsx:181` | There is no approval step in the builder (see Top 1). | Add a status bar with **Submit for approval** (author) and **Approve / Reject** (admin, not the author), calling `/communications/templates/[id]/approval`. After saving a draft, show "Next: submit for approval so campaigns can use it". Move or duplicate `TemplateApprovalCard` for email into Communications › Templates. [L] |
| TB-18 | High | `template-builder.tsx:296-367` | Layout: the properties panel is under the canvas, Variables are at the very bottom, and the preview moves to the bottom below `xl`. | Use three panes on `xl` (blocks · properties · preview). Below `xl`, use two panes with **Edit / Preview** tabs. Or open the properties inline under the selected block, or in a side `Sheet`. Keep the preview sticky. [L] |
| TB-19 | High | `template-builder.tsx` (no guard); `campaign-composer.tsx` (no guard) | Leaving the page loses unsaved work without a warning. | Wire up `useUnsavedChangesGuard` (`hooks/use-unsaved-changes-guard.ts`) when `dirty`. Add Ctrl/Cmd+S to save in the builder. [L, small] |
| TB-20 | High | `template-builder.tsx:101-156`, `rich-text-editor.tsx:174-191` | Variables are hard to discover. Each must be declared (key → field) first. "Add a variable" always picks the first field (`:144`). Headings, button labels and alt text can't pick a variable. System placeholders (unsubscribe, preferences, postal address) aren't offered. | Use one **Insert field** menu (searchable `Command`) in the rich-text toolbar and next to each text input. It lists CRM fields and declares the variable on use (key auto-made). System placeholders go in their own group. Keep the Variables panel for defaults and "required". Move it into a collapsible block next to the editor. [L] |
| TB-21 | Medium | `template-builder.tsx:282-288` | Issues aren't linked to blocks. | Make each issue a button that selects the block (from the location index) and scrolls to it. Show a red dot on blocks that have issues in `block-canvas.tsx`. [L] |
| TB-22 | Medium | `template-builder.tsx:252`; `templates/page.tsx:47` | The name is locked after the first save, and starter copies are named "Welcome 2026-12-16" with no way to rename them. | Ask for the name in a dialog when copying a starter. Allow renaming (server permitting), or explain "Names can't change after the first save" under the field. [L] |
| TB-23 | Medium | `block-canvas.tsx:59` | Delete happens at once, with no undo. Duplicate and move have no undo either. | Add an undo stack (Ctrl/Cmd+Z) or a toast with Undo after delete. [L] |
| TB-24 | Medium | `email-preview.tsx:51` | The "Desktop" preview is `maxWidth: 100%`, so in a narrow column it isn't really 680 px. Height is fixed at 640. | Scale the iframe with CSS `transform: scale()` to keep a true 680 px layout, and show "Shown at 74%". Let the height follow the content or offer a "Full size" toggle. [L] |
| TB-25 | Medium | `block-properties.tsx:209-263` | Columns: child blocks are edited in nested `<details>`, added via a "Choose…" select, with no duplicate and no drag. This works differently from the main canvas. | Reuse the canvas row component inside each column (select → properties). Use a "+ Add block" menu button instead of the select. [L] |
| TB-26 | Medium | API `/communications/templates/[id]/test-send` (501 stub) | There is no "Send a test email", which admins expect. | Add the **Send test** button once the pipeline allows it. Until then, show it disabled with a tooltip "Test sends are coming". [L, depends on backend] |
| TB-27 | Medium | builder | Versions: only "Version N" is shown. No history, no compare, no "restore a previous version". | Add a Versions menu (from `/templates/[id]/versions`) that lists each version with its status and date, and offers "Open", or "Copy into new draft" for frozen ones. [L] |
| TB-28 | Low | `template-builder.tsx:61,78,89` and `:69` | `description` is part of the draft and payload but has no input. The locale can't be set. | Add a "Notes (optional)" field and a locale Select in a collapsible "Details" row. [L, small] |
| TB-29 | Low | `template-builder.tsx:317` | A new block is inserted after the selected block, and nothing says so. | Show a small "Adds below: Text block" line by the palette, and scroll the new block into view. [QW] |

### 2.2 Templates list (`template-list.tsx`, `templates/page.tsx`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| TL-01 | Medium | `template-list.tsx:14-44` | There is no search, purpose filter, "Last updated" column or row actions (the archive and folder APIs exist, but there is no UI). | Add a `ListToolbar` (search plus purpose filter), an Updated column, and a row menu (Open, Duplicate, Archive with confirm). [L] |
| TL-02 | Low | `template-list.tsx:28-29` | Plain-text templates are shown as unlinked names with no reason given. | Add a "Plain text · edit in Settings" link. [QW] |
| TL-03 | Low | `templates/page.tsx:63-68` | The three editor buttons don't explain the difference. | Use three small cards with one line each ("Drag-and-drop: best for newsletters", …). [QW] |

### 2.3 Campaigns (composer, detail, list, analytics)
#### Quick wins
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| CA-01 | High | `campaign-composer.tsx:311` | Shows "Not ready to send: TEMPLATE_NOT_APPROVED, TEMPLATE_HTML_NOT_RENDERED". | Use the same blocker → sentence map as TB-04. [QW] |
| CA-02 | Medium | `campaigns/[id]/page.tsx:215` | The sender row says "Chosen sender" instead of the address. | Show `name <address>` (look it up from `/email-senders/available`, or return it with the campaign). [QW/L small] |
| CA-03 | Medium | `campaigns/[id]/page.tsx:228,231,232`; `audience-picker.tsx` ("Fields used", file line ≈88 in `AudiencePreviewSummary`) | Shows a raw `sourceType` (LEAD_LIST), a lowercased snapshot status and raw field ids. | Map them to labels ("A lead list", "Ready", field labels). [QW] |
| CA-04 | Medium | `campaigns/[id]/page.tsx:188` | Reject and Cancel campaign use `outline`, not `destructive`. | `variant={option.destructive ? "destructive" : …}`. [QW] |
| CA-05 | Medium | `campaign-composer.tsx:330,338`; `[id]/page.tsx:215` | Jargon: "Open in Templates (admins)", "Routing rules / default sender". | "View template", "Automatic (routing rules, then the default sender)". [QW] |
| CA-06 | Medium | `campaign-composer.tsx:362` | The budget help is dense: "each repeat, resend family and A/B remainder shares its send's budget". | "The most credits one send may use. Sending stops when it's reached." Put the rest behind an info tooltip. [QW] |
| CA-07 | Low | `campaign-composer.tsx:388` | UTM labels are raw keys (`utm_source`). | Use friendly labels with the key as a hint ("Source (utm_source)"). [QW] |
| CA-08 | Low | `campaign-actions.ts:49` | The timeline shows "Content fingerprint 1a2b3c…". | Drop it, or move it behind "Details". [QW] |
| CA-09 | Low | `campaign-list.tsx:86`, `:70` | Calendar day headings are ISO dates ("2026-12-16"), and `localLabel` shows "YYYY-MM-DD HH:MM". | Format with the workspace date format ("Wed, 16 Dec"). [QW] |
| CA-10 | Low | `campaigns/[id]/page.tsx:197,257,274`; `edit/page.tsx:30` | Loading is plain "Loading…". | Use skeletons. [QW] |

#### Consistency
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| CA-11 | Medium | `campaign-composer.tsx:313,337,353-354`; `audience-picker.tsx` (5 selects, via `SELECT_CLASS`); `schedule-editor.tsx:118,147,178,192`; `ab-test-editor.tsx:64,71,85,99,112`; `ab-results.tsx`, `resend-dialog.tsx` | Native selects and radios with a hand-written `SELECT_CLASS`. The rest of the app uses `ui/select` and `ui/radio-group`. | Swap in `Select` and `RadioGroup`. Then remove `SELECT_CLASS`, which `reports/page.tsx:12` and `approval-policies.tsx:163` also import. |

#### Larger changes
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| CA-12 | High | `campaign-composer.tsx:256-275,414`; `campaign-actions.ts:37` | The composer collects a schedule, but Submit doesn't schedule it. The user has to find "Schedule" on the next page. | When the submit returns APPROVED and a schedule is set, offer "Submit and schedule". Or show a dialog after submit: "Approved. Schedule for 18 Dec 10:00? / Send now / Later". Change the button to say what will happen. [L] |
| CA-13 | Medium | `campaign-composer.tsx:302-304` | Subject is required even when the chosen template has one. Help only quotes it. | Fill the subject from the template when it's chosen and the subject is empty. Or make it optional ("Leave empty to use the template's subject") if the server allows. [L small] |
| CA-14 | Medium | `estimate-panel.tsx:95-97` | The dry run needs a saved draft ("Save the draft first" / "save your changes first"). | Save the draft automatically on "Run a dry run". Rename it "Check recipients and cost". [L small] |
| CA-15 | Medium | composer overall (8 stacked sections) | There is no progress or "ready to submit" summary on a long form, and Tracking/UTM/A-B are always open. | Add a sticky right-hand checklist (Content ✓, Audience ✓, Schedule ✓, Cost checked ✓). Collapse the optional sections (UTM, A/B, caps) by default. [L] |
| CA-16 | Medium | `audience-picker.tsx` (FILTER branch: "No condition means every lead you can see.") | An empty filter quietly targets everyone the user can see. | Show a warning badge when there are no conditions ("This sends to all N leads you can see"), and confirm on submit. [L small] |
| CA-17 | Medium | `campaigns/[id]/page.tsx:214` | The campaign page has no email preview. "Open the template" goes to an admin-only page, which is a 403 for managers. | Show `ApprovedTemplatePreview` (already used in the composer) in Overview. [L small] |
| CA-18 | Medium | `campaign-actions.ts:19,35` | Approve is offered to the person who created or submitted the campaign. Only the confirm text says they can't approve. | Hide or disable Approve for the creator or submitter, with a tooltip. [L small] |
| CA-19 | Medium | `campaigns/[id]/page.tsx:262-270`; `reports/page.tsx` | Analytics are tables only. | Add 4 KPI tiles (Delivered, Open rate est., Click rate, Conversions) above the tables, with the caveats kept. Follow the dataviz guidance. [L] |
| CA-20 | Low | `campaigns/page.tsx:62-77` | The list has no search or status filter. | Add a `ListToolbar` with search and status chips (Draft, Waiting for review, Scheduled, Sent). [L] |

### 2.4 Senders (`communications/senders/page.tsx`, `components/communications/senders/**`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| SE-01 | High | `senders/page.tsx:249` | Reply-To help says "The link is emailed to that mailbox once sending is available". This is stale. | "We email a confirmation link to that mailbox. It expires in 72 hours." [QW] |
| SE-02 | Medium | `shared-sender-form.tsx:44` | "Verify a domain under Email domains first" isn't a link. | Link to `/dashboard/communications/domains`. [QW] |
| SE-03 | Medium | `senders/page.tsx:215` | The Defaults text says "Used when someone doesn't choose a sender". Routing rules actually come first (`email-routing/page.tsx:136-142`). | "Used when nobody picks a sender and no routing rule matches", plus a link to Email routing. [QW] |
| SE-04 | Low | `senders/page.tsx:235` | Unticking the last category for personal senders is silently ignored. | Disable the last ticked box, or show "Choose at least one kind". [QW] |
| SE-05 | Low | `senders/page.tsx:135` | "Loading..." (three dots, plain text). | Use a skeleton. [QW] |
| SE-06 | Medium | `senders/page.tsx:220`; `shared-sender-form.tsx:77` | Native selects. | Use `Select`. [B] |
| SE-07 | Low | `senders/page.tsx:191-193,241` | Three outline buttons on every row. Archive (destructive) looks the same as Edit. | Keep Edit visible. Put Turn off and Archive in a row `DropdownMenu`, with Archive styled destructive. [B] |

### 2.5 Domains (`communications/domains/page.tsx`, `components/communications/domains/**`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| DO-01 | High | `domain-detail.tsx:60`; `domains/page.tsx:124` | "Verified. Sending from this domain is not available yet." and "…so they can later be sent as your company." are stale. | "Verified. Next: add a sender on this domain", with a button to Senders. Header: "Verify the domain your emails come from." [QW] |
| DO-02 | Medium | `domain-detail.tsx:20,66,115`; `domains/page.tsx:83,110` | Tenant pages name "Amazon SES". | Say "our email service" ("Records found by our email service", "We check again in a moment"). [QW] |
| DO-03 | Medium | `domain-detail.tsx:77` | Drift codes are lowercased raw ("dkim cname missing"). | Map them to sentences ("A DKIM record was removed or changed at your DNS provider"). [QW] |
| DO-04 | Low | `domains/page.tsx:140-163` | "Add a domain" stays first even after domains exist, which pushes the list and DNS details down. | When domains exist, show the list and detail first, and an "Add domain" button that opens the form (or a dialog). [L small] |
| DO-05 | Low | `domains/page.tsx:59` | Switching domain shows the old detail until the new one loads, with no loading sign. | Clear the detail or show a skeleton while it loads. [QW] |

### 2.6 Email setup checklist (`communications/setup/page.tsx`, `setup/email-setup-checklist.tsx`, `lib/communication-reports/setup-checklist.ts`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| SU-01 | High | `email-setup-checklist.tsx:46` | Raw codes: "Missing: FEATURE_OFF_COMMUNICATIONS_EMAIL_DOMAINS, SES_TENANT_NOT_ENABLED, DNS_PENDING:AWAITING_DNS, DOMAIN_FAILED:SES_ACCESS_DENIED…" | Hide `missing` from tenants (the summary already says it in words). Or map the codes to short phrases. Keep the codes for platform admins only. [QW] |
| SU-02 | High | `email-setup-checklist.tsx:69` | "Before Unnatify can move this workspace's email to Unnatify email it still needs: <codes>" reads oddly and shows codes. | "Unnatify will switch your email on once these are done: Sending domain, Sender, Postal address." Use item labels, not codes. [QW] |
| SU-03 | Medium | `setup-checklist.ts:92,106,109,120` | Summaries say "Amazon SES". | Say "our email service". [QW] |
| SU-04 | Low | `email-setup-checklist.tsx:50` | Every fix button says "Open". | Use a label per item ("Add a domain", "Add a sender", "Add postal address"). [QW] |
| SU-05 | Medium | `lib/communications-navigation.ts:24-29` | Email setup is the last tab. A new admin starts at Campaigns, which says nothing about readiness. | When `readyToSend` is false, show a banner on Campaigns, Templates and Senders: "Email isn't ready yet: 3 of 7 steps left · Open Email setup". Consider moving Setup first until it's complete. [L] |

### 2.7 Reports (`communications/reports/page.tsx`, `analytics-dataset.tsx`, `email-report-panel.tsx`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| RE-01 | Low | `reports/page.tsx:42-43` | The default date range uses `toISOString()` (UTC). Around midnight in IST the "To" date can be yesterday. | Compute dates in the workspace time zone (as `campaign-composer.tsx:151` does). [QW] |
| RE-02 | Low | `email-report-panel.tsx:73`; `analytics-dataset.tsx:72` | Shows the internal metric version, and "Counted by {cohort}" may print an internal word. | Hide the metric version from tenants and map the cohort to a phrase. [QW] |
| RE-03 | Medium | `reports/page.tsx:68` | Native select. | Use `Select`. [B] |
| RE-04 | Medium | `reports/page.tsx` | No overview: a dataset table picker only. | KPI tiles plus one trend chart above the picker (see CA-19). [L] |

### 2.8 Settings › Messaging & AI

#### Email preferences (`email-preferences/page.tsx`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| MP-01 | Medium | `:96,105` | Both forms PUT the whole `settings` object, so saving the postal address also saves unsaved edits in the Preference page form, and the other way round. | Send only the section's own fields, or use one `SaveBar` for the page. [L small] |
| MP-02 | Medium | `:34` | "Consent policy version" is jargon, and per the file comment consent purposes no longer decide sending. | Remove it, or move it under "Advanced" with a plain explanation. [QW] |
| MP-03 | Medium | `:134` | Suppressed addresses are `font-mono` with no `break-all`, so long addresses overflow on a phone. | Add `break-all`. [QW] |
| MP-04 | Low | `:137-138` | Dates are `slice(0,10)` ISO. | Use `formatWorkspaceDate`. [QW] |
| MP-05 | Low | `:80-82,92,135` | The wrapper differs from other pages (fragment on error, `max-w-5xl`, no `space-y-4`). Badge variants are used instead of `StatusBadge`. | Use the standard `min-w-0 space-y-4` wrapper and `StatusBadge`. [B] |

#### Email routing (`email-routing/page.tsx`, `routing/rule-form.tsx`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| MR-01 | High | `rule-form.tsx:95` → `email-routing/page.tsx:245` | "Test before saving" puts its result in the "Test a message" section far below the form, so the user sees nothing happen. | Show the result inline under the form, or scroll to and focus the result. [L small] |
| MR-02 | Medium | `:214` | "Record ID (optional)" asks for a raw UUID. | Use `components/common/record-picker.tsx` (search by name). [L small] |
| MR-03 | Medium | `:188`; `rule-form.tsx:86` | "Add a shared sender first (Email senders)" and "(Email senders)" aren't links. | Link to `/dashboard/communications/senders`. [QW] |
| MR-04 | Low | `:171` | History uses `new Date().toLocaleString()` and a raw lowercased status, unlike the rest of the app. | Use `formatWorkspaceDateTime` and a StatusBadge. [QW] |
| MR-05 | Low | `:151,171` | "v3" version tags are developer-ish. | "Edited 3 times" or "Version 3". [QW] |
| MR-06 | Medium | `:196-237`; `rule-form.tsx:79` | 6 native selects. | Use `Select`. [B] |
| MR-07 | Medium | `:156-161` | Six buttons per rule wrap badly on narrow screens. | Keep the arrows and Edit. Put Turn off, History and Archive in a `DropdownMenu`. [B] |
| MR-08 | Low | `:118` | "Loading...". | Use a skeleton. [QW] |

#### AI assistant (`ai-assistant/page.tsx`)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| AI-01 | High (bug) | `:72`, `:123` | The load-error `ErrorState` is returned from inside `saveSettings`, so the page never renders it and stays on "Loading…". | Render `if (loadError) return <ErrorState …/>` before the `!settings` check. Keep the `PageHeader` visible while loading. [QW] |
| AI-02 | Medium | `:205` and `:271` | The "Allowed modules" `Label htmlFor="ai-field-9"` points at the prompt-template key input, which reuses the id. | Give each its own id. Make the modules a `fieldset` of `Checkbox`es. [QW] |
| AI-03 | Medium | `:207-218` | Modules are clickable `Badge`s: not focusable, not keyboard operable, and showing raw codes (LEAD, OPPORTUNITY, REPORTS). | Use Checkboxes or a toggle group with labels "Leads", "Opportunities", "Reports". [QW] |
| AI-04 | Low | `:131-133`, headings | Title Case tabs ("Provider & Guardrails", "Prompt Templates", "Usage & Cost"), "--" in copy, "Saving...". | Use sentence case, "—" and "…". [QW] |
| AI-05 | Low | `:271-273` | The prompt-template inputs have placeholders but no labels. | Add Labels. [QW] |

#### Frequency limits, alerts, credits, approvals
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| MF-01 | Medium | `frequency-limits/page.tsx:211` | "Dates are in UTC" will confuse IST admins (a date can start at 05:30). | Store and show the dates in the workspace time zone, or at least say "Dates run midnight to midnight UTC (05:30 IST)". [L small / QW copy] |
| MF-02 | Medium | `frequency-limits/page.tsx:150` | Says it limits "campaign and journey messages". It's not clear whether the new Communications email campaigns honour these limits: the API is `/marketing/fatigue-settings` and the page is gated on the MARKETING module. | Check this with the engineer. Then say exactly which sends are limited ("Email campaigns in Communications are / aren't counted"). [QW after verification] |
| MF-03 | Low | `frequency-limits/page.tsx:89` | The module error mentions Settings › Modules with no link. | Add a link. [QW] |
| MA-01 | Low | `email-alerts/page.tsx:76,89` | Sections use the default `stacked` layout, while sibling pages use `split`. The threshold stays editable when alerts are off (`:98`). | Use `layout="split"`. Disable the threshold when alerts are off. [QW] |
| MC-01 | Medium | `email-credits/page.tsx:58` | The price row says "Not set: sending isn't available yet". | "Not set: ask Unnatify to set your email price before sending." [QW] |
| MC-02 | Low | `email-credits/page.tsx:48,57` | The not-configured state is a bare `<p>`. "Waiting for confirmation" is jargon for credits on hold. | Use an `EmptyState`. Rename to "On hold for emails being sent". [QW] |

### 2.9 Platform admin › Communications
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| PA-01 | Medium | `platform-admin/communications/email-domains/page.tsx:46` | "Sending is not available yet." is stale. | Remove it, or replace it with the actual route state per workspace. [QW] |
| PA-02 | Medium | `platform-email-console.tsx:188`; `:397` | Buttons say "Switch to SES_CANARY". The filter options are raw codes (QUEUED, UNKNOWN_ACCEPTANCE, …). | Use `ROUTE_LABEL[route]` in the button and a label map for the filters. [QW] |
| PA-03 | Low | `platform-domain-list.tsx:90-94` | DKIM and MAIL FROM statuses and the problem codes are raw. | Map them to short labels and keep the code in a `title`. [QW] |
| PA-04 | Low | `controls/page.tsx:12`; `email-domains/page.tsx:43` (and the other platform pages) | The no-permission fallback is a bare `<div>`. | Use `ErrorState kind="permission"`. [QW] |
| PA-05 | Low | `health/platform-health-console.tsx:64` | "grant with comm_admin_grant_crm_reader" is developer instruction text. | Keep it, but wrap it as "Ask engineering to run …". [QW] |
| PA-06 | Medium | `credits/page.tsx:65,72` | Native select. Currency is a free-text input. | `Select` for the workspace and for currency (INR, USD, …). [B] |
| PA-07 | Medium | `platform-domain-list.tsx:64`; `platform-gates-console.tsx` (TenantGatesTable); `credits/page.tsx:116` | Workspace tables have no search or filter. They become unusable with many tenants. | Add a search box and an "only with problems / only enabled" filter. [L small] |
| PA-08 | Medium | Controls / Email domains / Credits / Email routing pages | Onboarding one workspace for email takes four separate pages (features → domains switch and limit → credit account and price → route). Cross-references are plain text (gates description "set on the Email domains page"). | Add a per-workspace "Email onboarding" panel (in Health or Controls) with the 4 steps, their status and links. At minimum, turn the cross-references into links. [L] |

### 2.10 Settings › Integrations, other tabs (issues only; External push and Imports excluded)
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| IN-01 | High | `section-messaging.tsx:108-120` | SMTP and HTTP connectors are set up by editing "Public Config JSON" and "Secret Config JSON". | Use structured fields per provider type (SMTP: host, port, security, username, password). Put the JSON behind "Advanced". [L] |
| IN-02 | Medium-High | `section-messaging.tsx:181-243` | Template approval and a plain "EMAIL Template" editor live here, while Communications › Templates is the email template builder. Two email-template places with no explanation. | Add a callout: "Designed email templates are in Communications › Templates" (link). Move email template approval there (TB-17). Keep this editor for SMS, WhatsApp and plain text only. [L] |
| IN-03 | Medium | `section-messaging.tsx:30,53,63,68,83,88,93,109,116,127,135,190,196,226,239,247` | Title Case labels ("Messaging Connectors", "Connector Name", "Save Connector", "Recent Deliveries"). The channel is shown raw ("EMAIL Provider", "WHATSAPP Template"). | Use sentence case and channel labels from `CHANNELS`. [QW] |
| IN-04 | Medium | `section-messaging.tsx:165,271-273` | `EMAIL / SMTP` and raw outbox statuses (FAILED, QUEUED) in Badges. | Use labels and `StatusBadge`. Add a "See all" link to the email reports. [QW] |
| IN-05 | Low | `section-messaging.tsx:103` | The "Connector enabled" `Label` has no `htmlFor`, so clicking it doesn't toggle the switch. | Add an id and `htmlFor`. [QW] |
| IN-06 | Medium | `section-webhooks.tsx:107` | The webhook URL has no `break-all`, so it overflows on narrow screens. | Add `break-all min-w-0`. [QW] |
| IN-07 | Medium | `section-webhooks.tsx:127` | The delete icon button has no `aria-label`. | `aria-label={\`Delete ${wh.name}\`}`. [QW] |
| IN-08 | Medium | `section-webhooks.tsx:100-104` | Active or paused is shown only by icon and colour. | Add a `StatusBadge` "Active" / "Paused". [QW] |
| IN-09 | Low | `section-webhooks.tsx:90-98,132` | The phone-format select comes before the webhook name in each row, and `PhoneTokenHelp` repeats on every row. | Move the format control into the row's settings (or the Edit dialog). Show the help once above the list. [QW] |
| IN-10 | Low | `section-webhooks.tsx:48,110`; `section-lead-capture.tsx:98` | Raw event and status codes (LEAD_CREATED, PROCESSED). | Map them to labels. [QW] |
| IN-11 | Low | `section-health.tsx:18,59-72` | Title Case heading. A hand-rolled badge with a lowercase raw status ("not configured"). No "Fix" link per connector. | Use `StatusBadge` with labels and add a link to the tab that configures each connector. [QW] |
| IN-12 | Low | `section-webhooks.tsx:66-70`; `phone-system/recent-calls.tsx:19`; page-level dialog titles (`page.tsx:63,137,181`) | Title Case ("Webhook Subscriptions", "Add Webhook", "Recent Call Logs", "Add Webhook Subscription", "Deliveries -- name"). | Use sentence case and "—". [QW] |
| IN-13 | Low | `section-messaging.tsx:27`; `section-health.tsx:15` | Loading and error states are plain text or a hand-made alert box. | Use `ErrorState variant="inline"` and skeletons. [B] |
| — | — | `settings/integrations/marketplace/page.tsx` (1,894 lines) | Not audited in depth this round. | Audit separately. |

### 2.11 Cross-cutting
| ID | Sev | Where | Problem | Proposed fix |
|---|---|---|---|---|
| X-01 | Medium | 19 files; counts of native controls: email-routing 6, audience-picker 5, ab-test-editor 5, schedule-editor 4, campaign-composer 4, template-builder 3, block-properties 3, rich-text-editor 2, platform-credit-workspace 2, ab-results 2, plus 1 each in email-preview, shared-sender-form, rule-form, platform-email-routing-console, resend-dialog, approval-policies, platform credits page, senders page, reports page | Native `<select>`, checkbox and radio controls sit next to shadcn `Select`, `Checkbox` and `RadioGroup` on the same pages (for example the composer uses `Checkbox` for tracking but a native radio for the audience policy). | One sweep that swaps them for `ui/select`, `ui/checkbox` and `ui/radio-group`. Keep native `<select>` only where a test depends on it, and fix those tests. |
| X-02 | Medium | across the area | Four loading styles: "Loading..." text, "Loading…" text, `Loader2` spinner, `Skeleton` / `TableSkeleton`. | Standard: `TableSkeleton` for lists, `Skeleton` blocks for forms, header always visible. |
| X-03 | Low | `snippets:126`, `frequency-limits:149` (`max-w-4xl`), `email-preferences:92` (`max-w-5xl`), others full width | Page widths differ between sibling Settings pages. | Pick one (for example no max width inside the Settings shell, or `max-w-5xl` for all form pages). |
| X-04 | Medium | Domains ↔ Senders ↔ Routing ↔ Setup ↔ Templates approval | Related pages don't link to each other (see Top 9). | Add "Next step" links. Verified domain → "Add a sender". Sender list → "Routing rules". Routing → "Senders". Templates → "Approval". Each page header gets a small "Part of Email setup (4 of 7 done)" link. |
| X-05 | Medium | tenant-facing pages | The vendor name "Amazon SES" appears in tenant copy. | Say "our email service" for tenants. Keep "SES" on platform-admin pages. |
| X-06 | Medium | `settings-pages.ts:87-110` | The Settings › Messaging & AI group mixes 14 entries: some open Communications, some Settings, one opens Integrations. | Group them in the hub under sub-headings ("Email setup", "Sending rules", "Other channels", "AI"). Longer term, give Communications a "Settings" tab that holds routing, alerts, credits, approvals and preferences. |

---

## 3. Proposed batch plan

Effort is in developer-days for one engineer familiar with the codebase, including test updates.

### Batch A: quick wins (copy and CSS only), about 1.5 days
Low risk; no new behaviour.
- Remove stale "not available yet" copy: DO-01, SE-01, PA-01, MC-01.
- Raw codes → words. Add one shared helper (for example `src/lib/communication-display/codes.ts`) for template blockers, approval status, setup `missing`, drift codes and link decisions. Covers TB-03 (copy part), TB-04, TB-06, CA-01, CA-03, SU-01, SU-02, DO-03, PA-02, PA-03, IN-04, IN-10.
- Remove vendor names from tenant copy: DO-02, SU-03.
- Builder copy: TB-01, TB-02, TB-05, TB-11, TB-12, TB-29.
- Destructive button variants: CA-04. Fix-button labels: SU-04.
- Overflow and accessibility one-liners: MP-03, IN-05, IN-06, IN-07, IN-08, AI-02, AI-05.
- Sentence case and punctuation: AI-04, IN-03, IN-12.
- Plain-text links: TB-13, SE-02, SE-03, MR-03, MF-03, TL-02.
- AI assistant load bug: AI-01 (one-line move; include it here even though it is a bug).
- Date formatting: CA-09, MP-04, MR-04, RE-01.

### Batch B: consistency, about 2.5–3 days
- X-01: swap native selects, checkboxes and radios for `ui/*` across the 19 files. Remove `SELECT_CLASS`. Builder `ColourInput` → `ColorPicker` (TB-15, TB-16, CA-11, SE-06, MR-06, RE-03, PA-06).
- X-02 and X-03: standard loading skeletons and page wrappers (TB-14, CA-10, SE-05, MR-08, MP-05, IN-13, MC-02, PA-04).
- Row action menus instead of button rows: SE-07, MR-07.
- Status shown as `StatusBadge` everywhere (IN-08, IN-11, MR-04).
- Section layout parity: MA-01. Remove the consent field: MP-02.

### Batch C: template builder, about 5–7 days
Order by impact:
1. TB-17: approval actions in the builder, plus a "Next step" banner (1–1.5 d; API exists).
2. TB-20: the "Insert field" menu that declares variables on use, system placeholders in their own group, and the variable picker on plain text inputs (1.5 d).
3. TB-18: three-pane layout with sticky preview, and Edit / Preview tabs below `xl` (1–1.5 d).
4. TB-21 and TB-03: issues linked to blocks, with error markers on the canvas (0.5–1 d).
5. TB-19 and TB-23: unsaved guard, Ctrl/Cmd+S, undo on delete (0.5–1 d). Wire the guard into the campaign composer at the same time.
6. TB-24: true-width scaled preview (0.5 d).
7. TB-22, TB-27, TB-28: rename on copy, versions menu, description and locale fields (1 d).
8. TB-25: columns editing like the canvas (1 d, optional).
9. TB-26: Send test (blocked on the backend; put a disabled placeholder in now).
10. TL-01, TL-03: list toolbar, row actions (archive, duplicate), editor-choice cards (0.5–1 d).

### Batch D: larger workflow changes, about 5–8 days
- SU-05 and X-04: email readiness banner on the Communications pages, plus "next step" links across Domains → Senders → Routing → Templates → Campaigns (1–1.5 d).
- CA-12: "Submit and schedule" or a dialog after submit (1 d). CA-13: subject from the template (0.5 d). CA-14: save automatically before the dry run (0.25 d). CA-16: empty-filter warning (0.25 d). CA-17: preview on the campaign page (0.5 d). CA-18: hide Approve for the author (0.25 d). CA-15: progress rail and collapsed optional sections (1 d).
- MR-01 and MR-02: inline routing test result and record picker (0.5–1 d).
- MP-01: save each section's fields separately on Email preferences (0.25 d).
- MF-01 and MF-02: check the frequency-limit scope with the engineer, and time-zone handling (0.5 d plus a decision).
- IN-01 and IN-02: structured SMTP form, and moving email template approval to Communications with a pointer (1.5–2 d).
- CA-19, RE-04: KPI tiles and a trend chart for campaign and email reports (1–1.5 d).
- PA-07 and PA-08: workspace search and a per-workspace email onboarding panel for Super Admins (1–1.5 d).
- X-06: regroup the Settings › Messaging hub, and decide on a Communications › Settings tab (product decision first).

### Suggested order
A → C(1–4) → D (readiness banner, Submit and schedule) → B → the rest of C and D. A and C(1–2) remove the first-run dead ends (templates missing from campaigns, false errors, raw codes, stale "not available"). That is what a non-technical admin hits first.
