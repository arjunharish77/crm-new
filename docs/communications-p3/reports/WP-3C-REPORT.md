# WP-3C report: HTML pipeline and drag-and-drop email builder

**Date:** 14 December 2026. **State:** implemented and tested locally (unit, route and static-render tests). No migration was needed, so nothing was applied to any database.

It has **not** been reviewed, committed, deployed or production-activated. **Nothing sends**: the test send is still WP-3B's 501 stub, and the send-side function this WP exports (`prepareEmailForDelivery`) has no caller yet.

No dependency was added (the owner-installed `sanitize-html` 2.18.2, `@tiptap/*` 3.35.1 and the existing `@dnd-kit/*` are used as pinned). No git, `npm install`, AWS, VPS or Docker action was taken. `apps/unnatividya`, the LEDGER, the HANDOFF and every off-limits file listed in the brief were not touched.

**Inputs used:**
- P3_PLAN §5 WP-3C, §6.7 (builder, HTML security, link rules, images, tests) and §14 (one shared sanitizer).
- LEDGER P3-01:
  - **Q5:** own block editor, server-rendered; small pinned rich-text editor; sanitized custom-HTML mode.
  - **Q6:** https image links only until the malware scanner exists.
  - **Q7:** tracking on by default for marketing; never on auth/transactional mail or unsubscribe links.
- WP-3B report §4 (block schema v1, rendering contract) and its code.
- P1 `platform-email-templates.ts` (escaping, closed-by-default link handling).

**Numbering note.** The brief calls the unapplied `utmDefaults` finding "P3-F6". In P3_PLAN §2.3 it is **P3-F9**; P3-F6 is "audiences are leads only". This report uses P3-F9.

## 1. What was built

| Area | Path |
|---|---|
| Normalized-HTML tokenizer (pure, client-safe) | `src/lib/communication-html/html-scan.ts` |
| **The shared sanitizer** (server only) | `src/lib/communication-html/sanitizer.ts` |
| Server renderer: blocks, rich text, custom HTML, plain text | `src/lib/communication-html/render.ts` |
| Variables filled into HTML by context (pure) | `src/lib/communication-html/html-variables.ts` |
| Link policy: tracking marks, UTM, link plan (pure) | `src/lib/communication-html/link-policy.ts` |
| Accessibility and size checks (pure) | `src/lib/communication-html/checks.ts` |
| Sandboxed preview document (pure) | `src/lib/communication-html/preview.ts` |
| HTML to plain text (pure) | `src/lib/communication-html/html-text.ts` |
| Save / preview / send orchestration (server) | `src/lib/communication-html/template-pipeline.ts` |
| Builder: document operations, Tiptap mapping, types and the page path constant (pure) | `src/components/communications/templates/builder/{block-model,rich-text-map,types}.ts` |
| Builder: components | `src/components/communications/templates/builder/{template-builder,block-canvas,block-properties,rich-text-editor,email-preview,template-list}.tsx` |
| Pages | `src/app/dashboard/settings/messaging/email-templates/{page.tsx,new/page.tsx,[id]/page.tsx}` |
| Tests | `tests/communication-html-{sanitizer,render,link-policy,pipeline}.test.ts`, `tests/communication-template-builder.test.ts`, `tests/__snapshots__/communication-html-render.test.ts.snap` |

## 2. Server renderer (`render.ts`)

It renders WP-3B's block document (schema v1, exactly as specified in WP-3B report §4), rich-text documents and custom HTML.

**Output rules**
- Table-based layout. Every layout table has `role="presentation"`.
- Inline styles on every text-bearing element.
- 600 px container (`width="600"`, `max-width:600px`).
- `<html lang>` comes from the document settings.
- No script, external CSS, web fonts, tracking pixel or image the author didn't add.
- The only `<style>` in `<head>` is a fixed, author-independent block: the mobile media query (fluid container, stacked columns, fluid images) and `color-scheme`.

**Dark-mode safety**
- `color-scheme: light only` (meta tags and `:root`), so clients that honour it don't invert.
- Every text cell sets both its text colour and its background colour, so a client that inverts anyway keeps the author's pair together.
- The contrast check warns about weak pairs.

**Template mode (tokens kept in place)**
- The stored HTML keeps `{{key}}` in text, `alt` and query strings.
- The footer keeps `{{system.unsubscribe_url}}` and `{{system.preference_url}}` as hrefs, plus `{{system.postal_address}}`.
- Strings the WP-3B validator never scans for tokens (preheader, footer link labels) have their braces neutralised, so they can never become a token.

**Blocks**

| Block | Rendered as |
|---|---|
| Heading | `h1`–`h3` |
| Text | Rich text (paragraphs, headings, lists; bold/italic/underline/strike; links, with consecutive text nodes sharing one link merged into one anchor; variable chips; hard breaks), then passed through the shared sanitizer as defence in depth (tested to remove nothing) |
| Image | Fluid image; optional link; `alt=""` when decorative |
| Button | Table-based button |
| Columns | Widths from `widthPercent` or split evenly; `comm-stack` for stacking on mobile |
| Divider | Table rule |
| Spacer | Fixed-height cell |
| Social | **Text links**; no hosted icons exist, and Q6 allows no image hosting |
| Custom HTML | Sanitized at render (it was also sanitized at save) |
| Footer | Unsubscribe link, preference link when shown, postal address |

**The footer slot**
- The unsubscribe and preference anchors always carry `ses:no-track`.
- WP-J fills the placeholders as `system` values from WP-H's `buildPreferenceLinks` (§6 below).
- **MARKETING rich-text templates always get the footer slot.** So every marketing HTML part carries the unsubscribe placeholder (block templates must contain the footer; custom HTML must contain the placeholders).

**Plain text**
- `blockDocumentText` follows WP-3B's layout and keeps tokens.
- It adds `label (href)` for text links and the real text of custom-HTML blocks.
- For the seeded starters it is identical to WP-3B's `blockDocumentToText` and to the seeded `textBody` (tested).

**Determinism**
- No clock, no randomness, fixed attribute order.
- The same document gives the same bytes and the same `htmlHash` (SHA-256).
- Each result records `rendererVersion` (`email-renderer-1`) and `sanitizerVersion`.

## 3. The shared sanitizer (`sanitizer.ts`)

`sanitizeEmailHtml(html) -> { html, sanitizerVersion, changed, removedTags }` is a pure function. It is the only sanitizer: custom-HTML blocks, the custom-HTML editor type and the rich-text fragments all go through it, and P2 WP-K's "sanitized HTML" snapshot should reuse it.

**`SANITIZER_VERSION`** is `email-html-1+sanitize-html@2.18.2`, which matches the 0187 column check.

**Allowlist**
- **Tags:** text, lists, links, images and tables.
- **Dropped with their content:** script, style, iframe, frame, object, embed, applet, form controls, textarea, select, noscript, template, svg, math, head and similar.
- **Attributes:**
  - a short list per tag;
  - `role` only `presentation`/`none`;
  - no `on*`, `class`, `id`, `data-*` or `srcset`;
  - `target` only `_blank`.

**URLs**
- Links:
  - https, http (WP-3B accepts it with a warning; plan §6.7), mailto and tel;
  - or exactly `{{system.unsubscribe_url}}` / `{{system.preference_url}}`;
  - variables only in the query; no credentials;
  - relative and protocol-relative links are removed.
- **Images: https only, with no variables (Q6).** An `<img>` without an allowed source is removed entirely.
- Entities are decoded, and control characters and whitespace are stripped before the scheme check. So obfuscated `javascript:`, `data:`, `vbscript:` and `file:` are all removed.

**CSS**
- Inline style only.
- A fixed property list, each property with an anchored value pattern.
- Removed:
  - `expression()`, `behavior`, `-moz-binding`, `@import`;
  - CSS escapes (`\`), comments;
  - `var()`, `calc()`, `attr()`, `env()`, `image-set()`;
  - `url()` other than an https `background-image`;
  - `position` other than static/relative (so no fixed, absolute or sticky).

**Link normalisation:** trimmed, control characters removed, scheme lower-cased.

**Output**
- Two passes make the output **idempotent**. It is deterministic.
- The output is always scannable by the tokenizer.

**XSS corpus:** `tests/communication-html-sanitizer.test.ts` holds **79 vectors**:
- OWASP filter-evasion classics;
- entity, tab and newline obfuscation;
- mXSS shapes (math/style, noscript, CDATA, comments);
- forms, frames, meta refresh, base, link;
- CSS attacks;
- `srcset`;
- protocol-relative, credential, http-image and file links.

Every vector is checked against 39 forbidden patterns, a re-scan and idempotence.

## 4. Link policy (`link-policy.ts`, Q7, P3-F9)

`applyLinkPolicy(html, { purpose, tracking?, utm? }) -> { html, plan }` runs on the template HTML before variables are filled, so the unsubscribe and preference links are still recognisable as their placeholders.

| | Click/open tracking | UTM |
|---|---|---|
| MARKETING | **On by default** (Q7). `tracking: false` or `{clicks, opens}` turns it off per campaign | Appended when the campaign configures it (**fixes P3-F9**) |
| TRANSACTIONAL, BUSINESS_COMMUNICATION, AUTHENTICATION, SYSTEM, unknown or null | **Never** (fails closed) | **Never** |

**Never tracked and never given UTM, for any purpose:**
- unsubscribe and preference links: the placeholders, plus hard-coded links that look like unsubscribe or preference addresses;
- `mailto:` and `tel:` links;
- links the author marked "don't track" (`noTrack` becomes `ses:no-track` in the template).

**What "tracked" means**
- A tracked anchor is left **without** `ses:no-track`, so SES click tracking on the tenant's `-mkt` set may rewrite it.
- Every untracked link gets `ses:no-track`. That includes **every link in non-marketing mail**, as defence in depth against a misconfigured set.
- The CRM's own redirect and link catalogue are WP-3L. `plan.clickRewrite = "PLAN_ONLY"`.
- The plan lists, for each link: id, kind, label, href, final href, track, decision, and the UTM keys added. It also gives the link and tracked-link counts, and whether opens are tracked (reported for WP-3I/3L; opens are estimates).

**UTM rules**
- Only the five standard keys, with values of at most 200 characters, single line, no tokens.
- A key the link already carries is never overwritten.
- The scheme, host, path and tokens are never touched.
- UTM is not added to author-no-track links: this follows plan §6.7 "links the author leaves enabled", recorded as an engineering choice.
- UTM still applies when the campaign turns tracking off, because UTM is destination analytics, not tracking.
- **Not applied to the plain-text part** (see §9).

## 5. Accessibility and size checks (`checks.ts`)

| Code | Severity | When |
|---|---|---|
| `IMAGE_ALT_MISSING` | **error** (refuses the save) | An `<img>` with no `alt` (`alt=""` marks a decorative image). The block schema already enforces alt; this catches custom HTML |
| `HEADING_ORDER` | warning | The first heading isn't h1, or a level is skipped |
| `CONTRAST_LOW` | warning | Text, link or button colour pairs below 4.5:1 (from the block design) |
| `HTML_SIZE_LARGE` | warning | More than 100 KB of HTML (Gmail clips near 102 KB) |
| `LINK_TEXT_MISSING` | warning | A link with no text and no image alt |
| `LINK_COUNT_HIGH` | warning | More than 50 links |
| `LANG_MISSING` | warning | No `<html lang>` |

Stats are returned with every check: HTML bytes, text bytes, link count, image count and heading count.

## 6. Pipeline and the WP-3B catalogue (`template-pipeline.ts`)

**Save** (`prepareTemplateContentForStorage`, called by the catalogue service after WP-3B validation):

| Editor type | What happens |
|---|---|
| `blocks` | Custom-HTML blocks are sanitized; the sanitized HTML replaces the block's HTML in the stored design; an empty result is refused. The design is rendered |
| `rich_text` | Rendered |
| `custom_html` | Sanitized. The marketing placeholders must survive sanitizing |

Then, for every editor type:
- Token placement is re-checked: a token in `src`, `style`, a name, a comment or a `<style>` is refused.
- Check errors refuse the save, and warnings are returned.
- What is stored:
  - `htmlBody`: the rendered document (for `custom_html`, the sanitized fragment the author edits);
  - `textBody`: the rendered text (for `custom_html`, the author's own text);
  - **`sanitizerVersion`**, now written on insert and on draft update.

`plain` is unchanged.

**Preview** (`buildTemplatePreview`):
1. Link policy for the template's purpose.
2. Preview values: masked reader values, or `•••` for hidden fields.
3. `buildPreviewDocument`:
   - adds a CSP meta tag: `default-src 'none'; style-src 'unsafe-inline'; img-src 'none'` (or `https:` when the viewer chooses to load images), and `script-src`, `connect-src`, `frame-src`, `form-action` and `base-uri` all `'none'`;
   - removes `href` and keeps the address as a tooltip;
   - holds back remote images, keeping their alt text.

Both preview routes now return:
- `html` (the srcdoc), `htmlAvailable`, `links` (the plan) and `checks`;
- for the live preview, also `htmlHash` and `sanitizerVersion`.

A new optional `loadImages` field was added to the two strict preview schemas.

A blocks or rich-text version saved before WP-3C, with no `htmlBody`, previews by rendering on the fly, with a note. It still can't be sent or approved.

**Send** (`templateHtmlForDelivery` + `prepareEmailForDelivery`, **for P2 WP-J / P3 WP-3F to call**):
1. `templateHtmlForDelivery(row)` returns the stored, approved HTML. Custom HTML is **sanitized again at render**.
2. `prepareEmailForDelivery`:
   - applies the link policy (purpose, campaign tracking, UTM);
   - then fills the variables in send mode, with `system` set to the `buildPreferenceLinks` result and the postal address;
   - escapes each value for its context:

| Where the value lands | Escaping |
|---|---|
| Text | HTML-escaped |
| `alt`, `title` | Attribute-encoded |
| Query part of an href | `encodeURIComponent` |
| Whole-href system link | Must itself be an https/http URL |

   - fills the subject (`header` context) and the text part (`text` context).
3. It returns the HTML, text, subject, `htmlHash` (what a snapshot stores before SES adds anything), the link plan and the masked/defaulted/missing lists. It fails closed with `TemplateVariableError`.

## 7. Builder UI

**Where it lives**
- Settings › Messaging & AI › **Email templates**: `/dashboard/settings/messaging/email-templates`. The list, the starter templates (copy), and "new" with `?type=blocks|rich_text|custom_html`.
- The builder is at `…/email-templates/[id]`, and it is registered in `src/lib/settings-pages.ts`.
- **The Communications section (Q17) doesn't exist yet. WP-3O should move this page to Communications › Templates** and add the old-address redirect.

**The block canvas (`@dnd-kit`)**
- Add from a palette; reorder by drag; delete; duplicate (fresh ids, nested ids too).
- Every block also has Move up and Move down buttons.
- **Keyboard reorder:** a `KeyboardSensor` with `sortableKeyboardCoordinates`, labelled drag handles with instructions, and screen-reader announcements for pick-up, move, drop and cancel.
- The footer is pinned last. It can't be removed for MARKETING.

**Properties panel**
- One labelled form per block type.
- Live hints that mirror the server rules: https-only images, link schemes, the http warning, alt text, social https, colours, and column widths totalling 100.
- Columns edit their leaf blocks inline.
- Document settings: font, colours, preheader, lang.

**Tiptap 3.35.1**
- StarterKit with `codeBlock`, `code`, `blockquote` and `horizontalRule` off, and headings 1–3.
- Link: no autolink, no open-on-click; `isAllowedUri` is WP-3B's `checkTemplateUrl`; a "don't track" checkbox is carried in the link class.
- A variable chip node.
- The toolbar uses `aria-pressed` buttons and a variable picker.
- The editor JSON is mapped onto the strict schema (`rich-text-map.ts` drops unknown nodes, marks and attributes). Editor HTML is never sent.

**Custom-HTML mode:** an HTML textarea and a plain-text textarea. The server sanitizes the HTML, the preview shows the sanitized result, and the warnings list what was removed.

**Preview:** `<iframe sandbox="" srcDoc>` with an empty sandbox (no scripts, forms, popups or navigation; unique origin), desktop (680 px) and mobile (375 px) widths, a "load remote images" toggle, checks and the link plan.

**Saving**
- Uses WP-3B's API: `POST /templates` (new), `PATCH /templates/[id]` with `expectedContentHash` (a draft), or `POST /templates/[id]/versions` (a frozen version saves as a new version).
- Validation issues are listed.
- The preview is debounced to at most 60 a minute, the server's per-user preview limit.

## 8. WP-3B approval blocker (step 6)

The catalogue service doesn't own the template approval transition: `setTemplateApprovalStatusForTenant` is in `communications.ts`, which is off-limits. So:
- New `assertTemplateVersionApprovable(user, id)` in the catalogue service. It refuses with 409 `TEMPLATE_HTML_NOT_READY` when the version has `TEMPLATE_HTML_NOT_RENDERED` or `TEMPLATE_HTML_NOT_SANITIZED`.
- `POST /api/communications/templates/[id]/approval` calls it before `PENDING_APPROVAL` and `APPROVED`. Rejecting stays possible.
- Plain-text and legacy versions are unaffected.

**For WP-3H:** move this check into the approval transition itself (one transaction), and apply it to engine-campaign approvals.

## 9. Changes to WP-3B files (minimal, as allowed)

| File | Change |
|---|---|
| `src/lib/communication-templates/content.ts` | Optional `loadImages: boolean` on `previewSchema` and `previewContentSchema` |
| `src/lib/server/communication-template-catalogue.ts` | `validateForSave` runs the storage pipeline (new optional `locale` argument). `sanitizerVersion` is written on insert (`$26`) and on draft update (`$18`, where it was `null` before). The preview adds the HTML, link plan and checks, and renders pre-WP-3C versions on the fly. New `assertTemplateVersionApprovable`, `APPROVAL_RENDER_BLOCKERS`, and the `TEMPLATE_HTML_NOT_READY` error code |
| `src/app/api/communications/templates/[id]/approval/route.ts` | Calls the readiness check (§8) and maps catalogue errors |
| `tests/communication-template-catalogue.test.ts` | The stand-in reads the new parameters. One expectation changed: a created block template now has `sendBlockers: []` (it was `TEMPLATE_HTML_NOT_RENDERED`). New cases: custom HTML sanitized and refused when empty, a draft edit re-renders, the HTML preview, pre-WP-3C versions, approval readiness, and the approval route |

Outside WP-3B, `src/lib/settings-pages.ts` gained one entry (Email templates, icon `LayoutTemplate`).

## 10. Tests and evidence (Node 24.24.0, `PATH` as in the brief; logs in the scratchpad, all prefixed `p3c-`)

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | **Exit 0** for the whole project at the main run. A final re-run after the last WP-3C edit showed no errors in WP-3C files; the only errors were in another agent's in-progress `scripts/comm-approvals-smoke.ts` (WP-3H) |
| eslint on the 31 new or changed files | Exit 0 |
| `npm run lint:crm` | Exit 0 |
| `npm run env:check` | Exit 0 (no new setting) |
| WP-3C tests: sanitizer 88, render 24, link policy 15, pipeline 16, builder 10, plus the catalogue suite 21 | **174 passed** |
| Focused set: WP-3C, WP-3B, `log-redaction-guard`, `admin-only-routes`, `legacy-routes`, `settings-pages-keywords`, `no-bare-fetch`, `approval-inbox`, `communications` | **16 files, 356 passed** |
| `npx vitest run` (full suite) | 506 files passed, 8 skipped. **6,546 passed, 67 skipped, 2 failed.** Both failures are in `tests/job-registry.test.ts` (job counts), which covers the off-limits `job-registry.ts` that WP-3D/3E/3K are editing. Nothing in WP-3C touches it |
| `npm run build` | **Passed (exit 0)** with `NODE_OPTIONS=--max-old-space-size=8192`, after the final WP-3C edit. The three new routes compiled: `/dashboard/settings/messaging/email-templates` (static), `…/[id]` and `…/new` (dynamic). The first attempt, at Node's default 4 GB heap, ran out of memory (exit 134) while other agents were loading the machine. This is the known environmental case in `docs/phase-a/HANDOFF.md`, not a code error |

**No migration** (0192 was not used), so no PostgreSQL cluster was started.

**Unit, route and component coverage:**
- Snapshot of every block type, the full document, rich text and custom HTML.
- Determinism (same bytes and hash).
- `role="presentation"` on every table, and inline styles on text elements.
- Escaping of hostile author strings; tokens left only where they can be filled.
- The seed text equals WP-3B's.
- The 79-vector corpus, idempotence, what is kept, link normalisation.
- The link matrix across 6 purposes:
  - marketing tracking defaults and the per-campaign off switch;
  - unsubscribe, preference, mailto, tel and author-no-track links never tracked;
  - UTM on eligible links only, not overriding existing keys, never on transactional mail.
- Variables in HTML by context with XSS values; masking, defaults and fail-closed refusals.
- The checks: alt, heading order, contrast, 100 KB, links, lang.
- The preview CSP, inert links and held-back images.
- Save, preview and send.
- Builder operations (footer last, unique ids).
- The Tiptap mapping (strips unknown content, round-trips).
- Strict payloads.
- Static render: labelled drag handles and keyboard instructions, sandboxed iframe, frozen-version banner, list links.

**Component-test limit:** the repo has no `@testing-library` or jsdom. Components are tested by static render (the `comm-gates-ui.test.ts` pattern). Drag, keyboard reorder and Tiptap editing were **not exercised in a browser**.

## 11. Not done, limits and follow-ups

- **WP-J / WP-3F:**
  - send through `templateHtmlForDelivery` + `prepareEmailForDelivery`, with `system` from WP-H's `buildPreferenceLinks`;
  - **do not append a second footer** to `blocks`, `rich_text` or `custom_html` versions (they carry the slot); plain text still needs WP-H's appended footer;
  - store the returned HTML as the snapshot (before SES).
- **WP-3H:** move the approval readiness check into the transition (§8).
- **WP-3L:** the click redirect and link catalogue. The plan's link ids and labels are ready for it; labels may contain unfilled tokens, never values.
- **WP-3O:** move the page to Communications › Templates (Q17).
- **WP-3A registry:** the custom-HTML permission `communication.template.html` isn't enforced separately. Only Tenant Admins can use these routes today, which meets "admins by default" (Q3).
- **UTM in the plain-text part** isn't applied (only HTML links are rewritten). If wanted, it needs a URL-in-text pass.
- **The renderer version isn't stored** (no column; a migration was avoided). The stored HTML, `contentHash` and `sanitizerVersion` are what is approved and sent, so a later renderer change never alters an approved version.
- **Images:** https links only. Uploads, the public asset route (P3_PLAN M3-3) and the scanner remain future work (Q6). `data:` images are refused entirely; Q6 is stricter than the plan's "small data: images" exception.
- **Email-client rendering** (Outlook, Gmail apps, Apple Mail dark mode) has **not** been checked manually. The plan requires that before customer use.
- **The contrast check** covers block designs only, not custom HTML.
- **Test send** stays a stub (501).
- **Records:** the LEDGER, HANDOFF, P0 PROGRESS and TRACEABILITY were not updated, per the brief.
- **Suggested TRACEABILITY notes:**
  - D07: implemented locally (builder, renderer, sanitizer, preview);
  - T10 (security part): tested locally (XSS corpus, tracking-free sandboxed preview);
  - T24 (assets): partial (https validation only).
