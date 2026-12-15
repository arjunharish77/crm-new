# WP-3B report: template catalogue

**Date:** 14 December 2026. **State:** implemented and tested locally. It was also applied to a disposable PostgreSQL 16.14 cluster, which was removed afterwards (fixture-applied only).

It has **not** been applied to the normal dev database, reviewed, committed, deployed or production-activated. Nothing sends.

No dependency, AWS, VPS, Docker or git change was made. `apps/unnatividya` was not touched.

**Inputs used:**
- P3_PLAN §5 WP-3B, §6.6, §6.7 and §7 M3-2.
- Spec §9 and §14.
- LEDGER P3-01:
  - **Q5:** own block editor (this WP defines the model only).
  - **Q6:** https image links only.
  - **Q7:** tracking on by default for marketing.
- P3-F3 (no HTML pipeline existed) and P3-F5 (merge values must come from masked readers).

## 1. What was built

| Area | Path |
|---|---|
| Migration 0187 | `migrations/0187_communication_template_catalogue.sql` |
| Variable model (pure, client-safe) | `src/lib/communication-templates/variables.ts` |
| Block and rich-text document schema (pure) | `src/lib/communication-templates/block-document.ts` |
| Field catalogue on stable field IDs (pure) | `src/lib/communication-templates/fields.ts` |
| Content validation, input schemas, send blockers (pure) | `src/lib/communication-templates/content.ts` |
| Service | `src/lib/server/communication-template-catalogue.ts` |
| Route error mapping and strict body parsing | `src/lib/server/communication-template-http.ts` |
| Routes | `src/app/api/communications/templates/**` (§5) |
| Unit and route tests | `tests/communication-template-{variables,block-document,content,catalogue}.test.ts` |
| Native PG16 smoke | `scripts/comm-template-catalogue-smoke.ts` |

**Extended, not duplicated:**
- `CommunicationTemplate` (one row per version, with its approval states) gains the new columns.
- The legacy plain-text save (`PUT /api/communications/templates`), the legacy list (`GET` without `view`), the approval route and `section-messaging.tsx` are unchanged and keep working.
- `MarketingSnippet` references (`{{snippet:key}}`) are allowed in the subject and plain text. They are checked to exist when saving, and expanded in the preview.
- The escaping approach follows P1's `platform-email-templates.ts`:
  - text is escaped by context;
  - nothing is left unresolved;
  - closed by default;
  - the version is recorded.

**Not changed (off-limits or other WPs):**
- `communications.ts`, `comm-*`, `registry.ts`, campaign files, `apps/communications`, `packages/communication-contracts`, `job-registry.ts`, `scripts/worker.ts`.
- The LEDGER and HANDOFF.
- Any UI.

## 2. Migration 0187

It is additive and idempotent:
- `if not exists`, plus drop-and-add for constraints and policies;
- `on conflict do nothing` for the seeds;
- `lock_timeout` 5 s, `statement_timeout` 60 s.

It applies as the non-superuser, non-CREATEROLE, non-BYPASSRLS migration owner. It contains no role, password or LOGIN.

**`CommunicationTemplate`: new columns**

| Column | Meaning |
|---|---|
| `editorType` | One of `blocks`, `rich_text`, `custom_html`, `plain`. Default `plain`, so existing rows stay valid |
| `designJson` | The block or rich-text document. Present if and only if `editorType` is `blocks` or `rich_text` |
| `designSchemaVersion` | Present if and only if `designJson` is |
| `htmlBody` | Authored for `custom_html`. For `blocks` and `rich_text`, WP-3C writes the rendered HTML here. Never set for `plain` |
| `textBody` | The plain-text part. Required for `custom_html` |
| `purpose` | `TRANSACTIONAL`, `BUSINESS_COMMUNICATION` or `MARKETING`. `AUTHENTICATION` and `SYSTEM` are refused. NULL means a legacy row that hasn't been classified |
| `folderId` | Tenant-composite foreign key to the folder, `ON DELETE SET NULL ("folderId")`. Only the folder column is emptied |
| `variableSchema` | JSON array, at most 100 entries |
| `sanitizerVersion` | Set by WP-3C |
| `contentHash` | SHA-256, computed by the trigger only |
| `usedAt` | When a send, campaign or workflow first bound this version |
| `sourcePlatformTemplateId` | Foreign key to the system catalogue |
| `description` | Free text, at most 500 characters |

**`CommunicationTemplate`: checks**
- Non-`plain` editor types are EMAIL only.
- Size limits: HTML 512 KB, text 256 KB, design 2 MB (the design limit is measured on the JSON text the database stores; the app's own limit is 1 MB).
- The sanitizer version format is fixed.
- The hash format is fixed.

Existing rows are hashed by an in-place no-op update. Their content is unchanged.

**Immutability trigger `comm_template_version_guard`**

It runs `BEFORE INSERT/UPDATE/DELETE`, `ENABLE ALWAYS`, `SECURITY INVOKER` with a fixed `search_path`. EXECUTE is revoked from PUBLIC.

| Rule | Error |
|---|---|
| Content (`subject`, `body`, `tokens`, `metadata`, `declaredTokens`, `tokenDefaults`, `lockedHeader`, `lockedFooter`, `editorType`, `designJson`, `designSchemaVersion`, `htmlBody`, `textBody`, `purpose`, `variableSchema`, `sanitizerVersion`) changes only while `approvalStatus = 'DRAFT'` **and** `usedAt` is NULL. Submitted, approved, rejected and used versions are frozen, so edits create a new version | `COMM_TEMPLATE_VERSION_IMMUTABLE` |
| Identity never changes: id, tenant, channel, name, locale, version, author, creation time, clone source | `COMM_TEMPLATE_IDENTITY_IMMUTABLE` |
| `APPROVED` is final, together with `approvedBy` and `approvedAt` | `COMM_TEMPLATE_APPROVAL_FINAL` |
| `usedAt` is set once and never cleared | `COMM_TEMPLATE_USED_AT_IMMUTABLE` |
| A used version can't be deleted | `COMM_TEMPLATE_VERSION_IN_USE` |
| `contentHash` is always recomputed. The app can't set it | — |

`isActive`, `folderId`, `description`, the approval transitions and `updatedAt` stay writable.

**`CommunicationTemplateFolder`**
- Flat folders.
- Names are unique per workspace, ignoring case and surrounding spaces.
- `tenantId` references `Tenant` with `ON DELETE CASCADE`.
- Row security is enabled **and forced**, with policy `tenant_scope` on `app.tenant_id`.

**`PlatformCommunicationTemplate` (the system catalogue)**
- One row per version. Lifecycle: `DRAFT` → `PUBLISHED` → `RETIRED`.
- EMAIL only. Editor types `blocks`, `rich_text` and `plain` (no custom HTML).
- Trigger `comm_platform_template_guard`:
  - published content is frozen;
  - status only moves forward;
  - only drafts can be deleted;
  - the hash is computed by the trigger.
- Row security is enabled but **not forced**, so the migration owner can seed it.
  - The only policy is `platform_template_read FOR SELECT USING (status = 'PUBLISHED')`.
  - So the restricted tenant runtime login can read published rows only and can't write.
- **Seeded** as published version 1, using only standard field IDs:
  - `starter_newsletter_v1` (MARKETING, blocks);
  - `starter_event_invitation_v1` (MARKETING, blocks);
  - `starter_follow_up_v1` (BUSINESS_COMMUNICATION, plain).

**Grants**
- PUBLIC: nothing on either new table.
- `crm_app` (when it exists): explicit SELECT, INSERT, UPDATE and DELETE on both. The triggers limit UPDATE and DELETE.
- `comm_service`: nothing.
- The restricted runtime login gets its DML grants as before (`db-setup-tenant-role-local.js`, B2-6). Row security then limits it.

## 3. Variable model (`variables.ts`)

**Declaration.** Each variable is `{ key, source, fieldId, label?, required, default? }`. Validation is zod-strict.

| Part | Rule |
|---|---|
| `key` | `[a-z][a-z0-9_]{0,47}` |
| `source` | `lead`, `opportunity`, `owner` or `tenant` |
| `fieldId` | A **stable field ID** (see below) |
| `default` | At most 500 characters, with no control characters and no braces |

Stable field IDs:
- Standard fields use the form ids from `metadata.ts`: `lead_name`, `lead_email`, `lead_phone`, `lead_company`, `lead_source`, `lead_status`, `opp_title`, `opp_amount`, `opp_priority`, `opp_close`. There are also `owner_name`, `owner_email` and `tenant_name`.
- Custom fields use `FieldDefinition.id`, never the key, so renaming a field's key keeps templates working.
- Only printable custom field types are offered.
- No ids, passwords, tokens, reset or invite links, or OTPs exist in the catalogue, so business templates can't reference them.

**Syntax and validation**
- Text uses `{{key}}` only. Inline fallbacks (`{{key|x}}`), expressions, stray braces and snippets outside allowed places all fail validation.
- **Unknown variables fail validation** with `TEMPLATE_VARIABLE_UNKNOWN`. A variable bound to a field that doesn't exist fails with `TEMPLATE_VARIABLE_FIELD_UNKNOWN`.
- A variable bound to a field the **author** can't read (`hidden` in their Role or PermissionTemplate field permissions) fails with `TEMPLATE_VARIABLE_FIELD_FORBIDDEN`.
- The picker (`GET /templates/variables`) lists only the fields the user may read.

**Compliance placeholders.** `{{system.unsubscribe_url}}`, `{{system.preference_url}}` and `{{system.postal_address}}` are filled by the send pipeline, never from a record. They are allowed only in:
- the footer block's own text;
- custom HTML;
- plain text.

**`renderTemplateVariables(text, { variables, values, mode, context, allowSystem, system })`**

The function is pure and fails closed: unknown keys, syntax errors and placeholders outside allowed places throw `TemplateVariableError`, so a raw token is never returned.

Escaping by context:

| Context | Escaping |
|---|---|
| `html` (the default) | HTML-escaped |
| `html_attr` | HTML-escaped, quotes included |
| `text` | Control and line-separator characters become spaces |
| `header` | Single line, at most 998 characters |
| `url_query` | `encodeURIComponent` |

Values are cut to 2,000 characters.

Masking:
- A field the viewer or sender can't read arrives as `{ state: "hidden" }`. The value never reaches the renderer.
- In **preview**, a hidden field shows `•••`.
- When **sending**, a hidden field uses the declared default. Without a default it throws `TEMPLATE_VARIABLE_UNAVAILABLE`.
- An empty value uses the default. A required variable without one throws `TEMPLATE_VARIABLE_MISSING` when sending, and is listed as `missing` in a preview.

Placeholders in send mode must be supplied (`TEMPLATE_SYSTEM_PLACEHOLDER_MISSING`).

**Links (`checkTemplateUrl`)**
- Allowed schemes: `https`, `http` (with a warning), `mailto`, `tel`.
- Variables may appear only after the first `?`, never in the scheme, host or path.
- No credentials, quotes, spaces or angle brackets.
- `javascript:`, `data:` and `vbscript:` are refused.

**Images (`checkImageUrl`).** https only, with no variables and no credentials (Q6). The server never fetches them.

## 4. Block document schema WP-3C must render (exact, schema version 1)

`designJson` of a **`blocks`** template:

```ts
{
  schemaVersion: 1,                 // literal; stored as designSchemaVersion
  type: "email",
  settings?: {                      // defaults shown
    width: 600,                     // literal 600 in v1
    backgroundColor: "#f1f3f4",     // all colours: /^#[0-9a-fA-F]{6}$/
    contentBackgroundColor: "#ffffff",
    textColor: "#202124",
    linkColor: "#1a73e8",
    fontFamily: "arial" | "helvetica" | "georgia" | "times" | "verdana" | "tahoma" | "trebuchet" | "courier",
    preheader?: string,             // ≤200, single line
    lang: "en",                     // /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/ → <html lang>
  },
  blocks: Block[]                   // 1..100; ids /^[A-Za-z0-9_-]{1,40}$/, unique across the whole doc
}

Block =
| { type: "heading", id, level: 1|2|3, content: Inline[] (1..200), align: "left"|"center"|"right" = "left" }
| { type: "text", id, content: RichTextDoc, align = "left" }
| { type: "image", id, src: https URL (no variables), alt: string ≤300 (non-empty unless decorative),
    decorative: boolean = false, width?: 16..600, href?: Link, noTrack?: boolean, align = "center" }
| { type: "button", id, label: string 1..80, href: Link, noTrack?: boolean,
    backgroundColor = "#1a73e8", textColor = "#ffffff", fullWidth = false, align = "center" }
| { type: "columns", id, columns: (2..3) { widthPercent?: 10..90 (all set and total 100, or none), blocks: LeafBlock[] (≤20) },
    stackOnMobile = true }
| { type: "divider", id, color = "#dadce0", thickness: 1..8 = 1, paddingY: 0..48 = 16 }
| { type: "spacer", id, height: 4..120 }
| { type: "social", id, links: (1..8) { network: "facebook"|"instagram"|"linkedin"|"x"|"youtube"|"whatsapp"|"website", url: https, no variables },
    align = "center" }
| { type: "custom_html", id, html: string (1..100 KB), sanitize: "required" }   // MUST be sanitized server-side
| { type: "footer", id, content?: Inline[] (≤200; may contain {{system.*}}),
    unsubscribeLabel = "Unsubscribe", showPreferences = true, preferencesLabel = "Email preferences",
    showAddress: true (literal), align = "center" }

LeafBlock = any Block except columns and footer.

RichTextDoc = { type: "doc", content: (1..200) Node[] }
Node = { type: "paragraph", content?: Inline[] }
     | { type: "heading", attrs: { level: 1|2|3 }, content?: Inline[] }
     | { type: "bulletList" | "orderedList", content: (1..100) { type: "listItem", content: (1..20) paragraph[] } }
Inline = { type: "text", text: string 1..5000 (no control chars / line breaks), marks?: Mark[] (each type once, ≤5) }
       | { type: "variable", attrs: { key } }
       | { type: "hardBreak" }
Mark = { type: "bold" | "italic" | "underline" | "strike" }
     | { type: "link", attrs: { href: Link, noTrack?: boolean } }
Link = https | http (warning) | mailto | tel; variables only in the query part.
```

`designJson` of a **`rich_text`** template is `{ schemaVersion: 1, type: "rich_text", doc: RichTextDoc }`.

Every object is `.strict()`: unknown properties, blocks, nodes and marks are refused.

**Document rules**
- The document is at most 1 MB as serialized JSON.
- There is at most one `footer`, and it must be the last top-level block.
- A **MARKETING** block template must contain the footer (`FOOTER_REQUIRED`).

**Rendering contract for WP-3C**
- Use table-based, inline-styled HTML at 600 px, with `role="presentation"` on layout tables.
- Escape every string. Variables are rendered through `renderTemplateVariables`:
  - text nodes, labels and the footer use `html`;
  - `alt` uses `html_attr`;
  - the query parts of hrefs use `url_query`;
  - the subject uses `header`.
- The footer always writes:
  - an unsubscribe link (`{{system.unsubscribe_url}}`);
  - a preference link when `showPreferences` (`{{system.preference_url}}`);
  - the postal address (`{{system.postal_address}}`).
- **Tracking (Q7):** MARKETING links are tracked by default. Add `ses:no-track` to:
  - unsubscribe and preference links;
  - `mailto:` and `tel:` links;
  - any link, button or image with `noTrack: true`.
- `custom_html` blocks are sanitized at save and again at render, and `sanitizerVersion` is set. Until then `templateVersionSendBlockers` reports `TEMPLATE_HTML_NOT_SANITIZED`.
- Decorative images render with `alt=""`.
- Output must be deterministic: the same version produces the same bytes. Keep rendering every schema version ever accepted.
- The text part produced by WP-3B (`blockDocumentToText`, stored as `textBody` and the legacy `body`) keeps tokens in place. WP-3C may replace it with its own text renderer, but must keep the tokens.

## 5. APIs (Tenant Admins only; zod-strict; tenant from the session; `Cache-Control: no-store`; every write audited without content)

| Method and path | What |
|---|---|
| `GET /api/communications/templates?view=catalogue[&folderId=<id>\|none&purpose=&channel=&editorType=&includeArchived=true]` | The current version of each template, with `editable` and `sendBlockers`. The query is strict: unknown parameters give 400 |
| `POST /api/communications/templates` | Create version 1 (`COMMUNICATION_TEMPLATE_CREATED`) |
| `GET` / `PATCH /api/communications/templates/[id]` | Read a version. Edit a DRAFT, unused version in place, with `expectedContentHash` as the edit token (`…_DRAFT_UPDATED`). Frozen versions give 409 `TEMPLATE_VERSION_IMMUTABLE`; a stale hash gives 409 `TEMPLATE_VERSION_CHANGED` |
| `GET` / `POST /api/communications/templates/[id]/versions` | List the template's versions. Create a new DRAFT version that carries the folder and locked header/footer over (`…_VERSION_CREATED`) |
| `POST /api/communications/templates/[id]/archive` `{archived}` | Archive or restore every version of the template (`…_ARCHIVED` / `…_RESTORED`) |
| `POST /api/communications/templates/[id]/folder` `{folderId\|null}` | Move the template (`…_MOVED`) |
| `POST /api/communications/templates/[id]/preview` `{sampleLeadId?, sampleValues?}` | Server text preview: subject and text with variables, plus the `masked`, `defaulted` and `missing` lists. `html: null`. The sample lead is read through `getLeadForTenant` (record scope plus field masking). Limited to 60 per minute per user |
| `POST /api/communications/templates/preview` `{content, channel, sampleLeadId?, sampleValues?}` | Live preview of unsaved content, validated exactly as a save would be |
| `POST /api/communications/templates/[id]/test-send` | **Stub.** Returns 501 `TEMPLATE_TEST_SEND_UNAVAILABLE` after the access and template checks. Nothing is queued |
| `GET /api/communications/templates/variables` | Field picker: the fields this admin may read |
| `GET /api/communications/templates/system` | Published starter templates (read-only) |
| `POST /api/communications/templates/system/[id]/clone` `{name, locale?, folderId?}` | Copy a starter template as a new DRAFT, re-validated for this workspace (`…_CLONED`) |
| `GET` / `POST /api/communications/templates/folders`; `PATCH` / `DELETE …/folders/[id]` | Folders (`COMMUNICATION_TEMPLATE_FOLDER_{CREATED,RENAMED,DELETED}`). Deleting a folder keeps its templates |

Errors use `{ code: "USER_MESSAGE", errorCode, message, issues? }`. `issues` holds codes and locations only.

**Exported for other WPs**
- `markTemplateVersionUsed(tx, tenantId, id)` is for WP-3A and WP-J to call when they bind a version.
- `templateVersionSendBlockers(row, { approvalRequired })` is for WP-J to call before sending.

## 6. Tests and evidence (Node 24.24.0)

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | **Exit 2, with no errors in WP-3B files.** The 3 errors are all in WP-3A's in-progress files: `src/lib/server/communication-campaigns.ts` (lines 240 and 618) and `tests/comm-campaign-routes.test.ts:197`. One WP-3B error (a regex `s` flag in a test) was found and fixed |
| eslint on the 24 new or changed TypeScript files | Exit 0 |
| `npm run lint:crm` | Exit 0 |
| `npm run env:check` | Exit 0 (no new setting) |
| WP-3B tests, `tests/log-redaction-guard.test.ts`, and the related suites (admin-only-routes, approval-inbox, communications, communication-producers, no-bare-fetch) | 10 files, 194 tests passed |
| `npx vitest run` (full suite) | **487 files passed, 8 skipped; 6,167 tests passed, 67 skipped, 0 failed** |
| `scripts/comm-template-catalogue-smoke.ts` on disposable PG16.14 | **PASS**. Details below |

Smoke setup:
- Cluster at `…/scratchpad/p3b-pg`, port 55620, `unix_socket_directories=''`, loopback, SCRAM.
- The URLs were built in the script and asserted: loopback, the generated database, the expected login.
- No secret appears in the log. After cleanup the generated database and role count is **0:0**.
- The cluster was stopped and deleted.

**What the smoke proves**

*Migration and roles*
- The chain below 0187 was bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`.
- A legacy APPROVED template was written, then the database was hardened.
- 0187 was applied by the **non-superuser owner** with `--upgrade`. The database is still **HARDENED** and a rerun skips 0187.

*Schema*
- Ownership, row security (folders forced; catalogue enabled with only a SELECT policy) and explicit grants (PUBLIC none) are as designed.
- The 3 seeds are valid documents, their text part equals the derived text, and their hashes are present.
- The legacy row is hashed, `plain`, still APPROVED and frozen.
- All 7 constraint refusals fire.
- Folder rules hold: another workspace's folder is refused, names are unique, and removing a folder empties `folderId` even on an APPROVED version.
- The functions are SECURITY INVOKER with a fixed `search_path` and no PUBLIC EXECUTE. The triggers are `A` (enabled always).

*Immutability trigger*
- A draft is editable and the hash follows the content. The app can't set the hash. Name and version are immutable.
- PENDING_APPROVAL, APPROVED, REJECTED and used drafts are frozen. Organisation columns stay writable.
- APPROVED, and its approval time, are final.
- `usedAt` can't be cleared, and a used version can't be deleted.
- The catalogue's published content is frozen, its status only moves forward, only drafts can be deleted, and a draft can be edited and deleted.

*Row security* (generated NOBYPASSRLS login)
- Folders and templates: own workspace only; nothing without a workspace; foreign inserts refused.
- Catalogue: only published rows are readable, and the login can neither insert nor update.
- Under FORCE, the owner sees no folders.

*Service* (run with `ENFORCE_TENANT_RLS=false` and again with `=true`; in `true` mode, a revoked grant proves the runtime login is in use)
- Create a block template with a custom-field variable (stable FieldDefinition id).
- The viewer whose permissions hide that field can't bind it, and their preview masks it (a typed sample value is not shown). The admin sees the value.
- A draft edit works; a stale hash gives 409. After approval the version is frozen (409) and v2 is created as a DRAFT.
- The 3 starters are listed and one is cloned.
- Workspace B gets NOT_FOUND for A's template and folder, and an empty list.
- The test-send stub returns 501.
- Removing the folder keeps the templates.
- The 6 audit rows appear in order.

**Unit and route tests cover:**
- Variable schema strictness.
- Token extraction and syntax errors.
- Unknown variables and placeholder placement.
- The link and image rules.
- Escaping for each context, including XSS payloads and header injection.
- Values that look like tokens are printed, not expanded.
- Masking in preview versus send, defaults, required variables, placeholders, determinism and length limits.
- Every block type and its defaults; unknown blocks and properties refused; footer rules.
- Image https and alt rules; `javascript:` and positional-variable links; colour injection.
- Duplicate ids, column widths, size limits, rich-text marks and nodes.
- Text derivation; the migration seeds parse and match.
- Field catalogue visibility; FIELD_UNKNOWN and FIELD_FORBIDDEN; MARKETING footer and custom-HTML placeholders; editor type by channel; client HTML refused.
- Strict input schemas, including that AUTHENTICATION and SYSTEM purposes are refused.
- Send blockers.
- Service:
  - access: partner, non-admin and no workspace;
  - every statement names the session's workspace; another workspace's ids give 404;
  - draft edits, stale hashes, frozen versions refused before SQL, and trigger refusals mapped to 409;
  - new version after approval; invalid content writes nothing; `markTemplateVersionUsed`;
  - folders, archive, clone (published only), the masked preview with the scoped reader, the test-send stub.
- Routes: strict bodies (an extra `tenantId` gives 400), bad JSON, opaque ids (404), 501, 403, and a strict list filter.

Logs are under the scratchpad, all prefixed `p3b-`.

## 7. Packages WP-3C needs the owner to install

These are not added here. Pin them exactly in `package.json`, run `npm run lockfile:update`, then the owner runs the safe install. Each version was published at least two weeks before 14 December 2026 (checked against the npm registry). All are MIT.

| Package | Version | Published | Why |
|---|---|---|---|
| `sanitize-html` | **2.18.2** | 2026-11-11 | The server sanitizer for custom HTML (P3-E7), used at save and at render. Its dependencies are htmlparser2 12, postcss 8 and launder |
| `@types/sanitize-html` | **2.16.2** (dev) | 2026-09-28 | Types for it |
| `@tiptap/core` | **3.35.1** | 2026-11-27 | The rich-text editor (P3-E8). It stores ProseMirror JSON, which maps onto `RichTextDoc` |
| `@tiptap/pm` | **3.35.1** | 2026-11-27 | ProseMirror, a peer dependency of core and react |
| `@tiptap/react` | **3.35.1** | 2026-11-27 | React binding. Peers: react and react-dom 17, 18 or 19 (React 19.2.3 is installed) |
| `@tiptap/starter-kit` | **3.35.1** | 2026-11-27 | Includes paragraph, heading, lists, bold, italic, underline, strike, link and hard break |

Newer tiptap 3.35.2 (published 2026-12-07) is **not** two weeks old yet.

**Configuration WP-3C must apply:**
- Turn off StarterKit's `codeBlock`, `code`, `blockquote` and `horizontalRule` (not in the schema).
- Add a small custom `variable` node, with `attrs.key`.
- The server parses the stored JSON with `richTextDocSchema` and never trusts editor HTML.

## 8. Not done, limits and follow-ups

- **No UI.** The editor and renderer are WP-3C; the screens are WP-3O. `section-messaging.tsx` still edits plain templates through the legacy endpoint, which writes `editorType = plain` and `purpose = NULL`.
- **HTML preview.** It returns `html: null` until WP-3C's renderer and sandboxed preview exist. Custom HTML is never returned for display; only its editors receive the stored text.
- **Test send is a stub (501).** It needs P2 WP-J, every sending control and billing.
- **Action registry:**
  - The routes use the existing template rule: Tenant Admins (`requireTenantAdmin`), checked again in the service; partners are refused.
  - `src/lib/communication-gates/registry.ts` was not edited, because WP-3A is editing the same area.
  - Recommendation: add `communication.template.manage` and `communication.template.html` (custom HTML, admins by default, Q3) and call `assertCommunicationAction` in the service.
- **Legacy send path:**
  - `queueCommunicationForTenant` (communications.ts, not edited) still renders the legacy `body` with `leadTokens`.
  - A new-model template sent through it gets its declared defaults (`tokenDefaults` is kept in step), not record values.
  - WP-J must use `templateVersionSendBlockers` plus `renderTemplateVariables` with masked readers.
  - Until then, the legacy path should refuse templates whose `editorType <> 'plain'` or whose `variableSchema` is non-empty. That is a one-line guard for the owner of communications.ts.
- **Nothing sets `usedAt` yet.** WP-3A and WP-J call `markTemplateVersionUsed` inside their own transactions.
- **The approval route doesn't check `sendBlockers`.** A `blocks` version with no rendered HTML can still be approved, and it then stays frozen without HTML (the blocker remains, so a new version is needed). Recommendation: WP-3H approval refuses versions that have render or sanitizer blockers.
- **System catalogue authoring.** Starter templates are seeded by the migration only. There is no Super Admin API or UI yet. Writes would go through the owner pool, which is already allowed by the grants.
- **Preview samples are leads only.** Opportunity variables preview from typed sample values. Opportunity custom fields specific to one opportunity type are not in the catalogue; only fields without a type are.
- **Folders are flat.**
- **Snippets** apply to the subject and plain text only. A snippet's own variables are checked when the preview renders, not when the template is saved.
- **Approved versions with no HTML.** A `blocks` or `rich_text` version approved before WP-3C exists can't get `htmlBody` later (it is frozen), so it needs a new version after WP-3C.
- **Records.** The P3 HANDOFF, LEDGER, P0 PROGRESS and TRACEABILITY were not updated, per the coordinator's instruction. Suggested TRACEABILITY notes:
  - D07: partial (model, versions, system catalogue, variables; no editor or renderer);
  - T-rows for templates: fixture-applied only.
