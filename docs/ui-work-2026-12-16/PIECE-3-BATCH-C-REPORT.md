# Piece 3, Batch C: email template builder (2026-12-16)

Implements Batch C of `PIECE-3-UI-AUDIT.md`, plus the other template-builder and template-list findings (TB-xx, TL-xx) that live in files this batch owns. No server, API, migration or database change was needed: approval, versions, archive, clone and create all use routes that already existed. Nothing was deployed. No git writes.

## Implemented (by audit id)

| ID | What changed |
|---|---|
| TB-17 | New approval bar in the builder (`approval-bar.tsx`, `approval.ts`). It shows the version status as a `StatusBadge` (Draft / Waiting for approval / Approved / Rejected, same labels as the Settings card) and says that campaigns use only approved versions. **Submit for approval** shows for Draft and Rejected, **Approve / Reject** for Waiting for approval. Approve is hidden for the author while "Send only approved templates" is on (read from `GET /communications/settings`, same rule as the server's `TEMPLATE_SELF_APPROVAL`). Each action asks for confirmation, then calls the existing `POST /communications/templates/:id/approval` and reads the version back with `GET /communications/templates/:id`. If there are unsaved edits, it says "Save your changes, then submit". After a save, the toast and the bar say "Next: submit … so campaigns can use it". Send blockers are shown in words ("Before it can send: Save once to build the email"). |
| TB-20 | New **Insert field** menu (`insert-field-menu.tsx`, searchable `Command` in a `Popover`), available from the start. It is in the rich-text toolbar (via a new optional `insertMenu` prop on `RichTextEditor`), next to the subject, heading text, button text, image alt text, footer line, the custom-HTML block, and the custom-HTML HTML and plain-text boxes. It lists "Already in this template", then lead, opportunity, owner and workspace fields, then custom fields (from `/communications/templates/variables`; only fields the user can read). Picking a field declares the variable, with a key made from the label (`Lead name` → `lead_name`) or reuses the one already bound to that field, then inserts `{{key}}` at the caret. The compliance placeholders appear in their own group, only where the server allows them (custom HTML). The Variables panel is now collapsible, and its "Add a field" button uses the same menu. |
| TB-01 | A new Custom HTML template starts with `<p>Hello,</p>` and no undeclared variable. It now also starts with a plain-text version, because an empty one raised `TEXT_REQUIRED` on first render. Every new draft (blocks, rich text, HTML) passes the server validator (tested). |
| TB-02 | The heading hint no longer suggests `{{first_name}}`: "Use the { } button to add a field, such as the lead's name." |
| TB-03, TB-21 | `issue-copy.ts` maps each server code to a plain sentence, and each data path to a place ("Subject", "HTML", "Variables", "Block 4 (Text)", "Footer", "Block 3 (Columns), column 1, image"). No codes or `designJson…` paths are shown. Each problem is a button: it selects the block and scrolls to it, or focuses the subject, name, HTML or plain-text field, or opens Variables. Blocks with problems get a red border and an icon (with screen-reader text) on the canvas. `types.ts` `issueText` now returns the plain sentence too. |
| TB-04 | Status badges and blocker sentences in the builder and the list. |
| TB-05 | The image error no longer mentions malware scanning. |
| TB-06 | Link-tracking reasons in the preview are in words. |
| TB-07 | Masked and missing variables in the preview are shown by label (new optional `variableLabel` prop on `EmailPreview`; the campaign preview is unchanged). |
| TB-08 | A selected footer gets the same ring as a selected body block. |
| TB-09 | Empty canvas: an empty state and a "Start with a basic layout" button (Heading, Text, Button). |
| TB-10 | The block palette shows each block's description on the button, not only as a tooltip. |
| TB-11 | "Language code" is now an "Email language" select. |
| TB-12 | The problem list is titled "Problems found:". It changes to "Fix these before saving:" only after Save is clicked. |
| TB-13 | The plain-text template page links to Settings › Integrations › Email, SMS & WhatsApp. |
| TB-14 | Skeletons replace "Loading…" (`TableSkeleton` on the list, `PageSkeleton` in the editor). |
| TB-15 (part) | In builder-owned code, the native `<select>` and checkbox were swapped for `ui/select` and `ui/checkbox`: block properties, purpose, language, the Variables panel. |
| TB-16 | The link form's Apply and Cancel use `Button size="xs"`. This changes only the look; props and behaviour are the same. |
| TB-18 | Layout. On xl: blocks · properties (sticky, scrolls on its own) · preview (sticky). Below xl: an **Edit / Preview** switch. Inside Edit, blocks and properties sit side by side from md up, and stack on phones. Variables moved next to the properties. |
| TB-19 | `useUnsavedChangesGuard(dirty, "your template changes")` is wired in. Ctrl/Cmd+S saves (the button shows the shortcut). |
| TB-22 | The database keeps a template's name fixed across its versions (trigger `comm_template_version_guard`, `COMM_TEMPLATE_IDENTITY_IMMUTABLE`), so a real rename would need a migration. That is out of scope. Instead, copying a starter now asks for the name in a dialog, the list has **Duplicate…** (asks for the new name and copies the content into a new template), and the name field says "Names can't change after the first save. To rename, use Duplicate in the template list, then archive this one." |
| TB-23 | Undo for the last block delete: a toast with **Undo**, an "Undo delete (Text)" button above the canvas, and Ctrl/Cmd+Z when focus isn't in a text field. The block goes back to where it was (`restoreBlock`). |
| TB-24 | The preview always lays the email out at the true width (680 / 375 px) and scales it down to fit with a CSS transform. It says "Desktop: 680 pixels wide, shown at 74% to fit." A "Taller preview" toggle is added (the sandboxed iframe can't report its content height). |
| TB-25 (part) | Columns: the "Choose…" select is replaced by an "+ Add block" menu, and child blocks get Duplicate. Child blocks are still edited in nested disclosures (see Skipped). |
| TB-26 | **Send test** is shown disabled, with the reason as a tooltip and screen-reader text ("Test emails aren't available yet…"). No backend was built; the route still answers 501. |
| TB-27 | A **Versions** dialog (`GET /communications/templates/:id/versions`). It lists every version with its status, created and approved dates, and subject, marks "Newest" and "Newest approved", and offers **Open**. An opened frozen version is saved as the newest draft, which is the existing "Save as new version". |
| TB-28 | A collapsible "Details" row with Notes (`description`, already in the payload) and Template language (`locale`, set at the first save; read-only after). |
| TB-29 | Under the palette: "New blocks go below the selected X block" or "…at the end, above the footer". A new block is scrolled into view. |
| TL-01 | The list has a `ListToolbar` (search on name, subject and notes; purpose quick filters), an Updated column, a row menu (Open, Duplicate…, Archive… with confirmation, Restore) and "Show archived (n)". It is loaded with `includeArchived=true` and uses the existing `/archive` route. |
| TL-02 | Plain-text rows link "Plain text · edit in Settings". |
| TL-03 | The three editor buttons became cards with one line each. |

## Skipped or partial, and why

- **TB-15 (rest).** `ColourInput` stays as a native colour input plus a hex field. `ui/color-picker` only offers a fixed palette, so swapping it in would stop people typing brand colours. The checkboxes in `email-preview.tsx` and in the rich-text link form stay native: those components are shared with the campaign preview and with the Send email agent's composer.
- **TB-25 (rest).** Editing child blocks with the canvas row component was optional in the audit (marked "1 d, optional") and was not done.
- **Real rename (TB-22).** It needs a database change (see above). Not done.
- **Unsaved guard in the campaign composer (TB-19, second half), and other Batch D items.** Out of scope (Batch D and the Batch A+B agent's files).
- **Shared code-to-words helper.** `src/lib/communication-copy/` didn't exist while this was built. The builder's maps are self-contained in `builder/issue-copy.ts`; move them there if the shared helper lands.

## Files changed

New:
- `src/components/communications/templates/builder/approval.ts`: approval API wrapper and action rules.
- `src/components/communications/templates/builder/approval-bar.tsx`
- `src/components/communications/templates/builder/version-history.tsx`
- `src/components/communications/templates/builder/insert-field-menu.tsx`: menu, context and caret insert.
- `src/components/communications/templates/builder/variable-insert.ts`: key making, declare on use, labels.
- `src/components/communications/templates/builder/issue-copy.ts`: codes and paths to words; status and blockers; link decisions.
- `src/components/communications/templates/builder/draft.ts`: `BuilderDraft`, `draftFromVersion` and `contentPayload` moved here. They are re-exported from `template-builder.tsx`.

Modified:
- `src/components/communications/templates/builder/template-builder.tsx` (rewritten layout and wiring)
- `src/components/communications/templates/builder/block-canvas.tsx`
- `src/components/communications/templates/builder/block-properties.tsx`
- `src/components/communications/templates/builder/block-model.ts` (`restoreBlock`)
- `src/components/communications/templates/builder/email-preview.tsx` (additive optional prop)
- `src/components/communications/templates/builder/rich-text-editor.tsx`: an additive optional `insertMenu` prop, and Button styling in the link form. The Send email agent's concurrent `linkTracking` change is kept as is.
- `src/components/communications/templates/builder/template-list.tsx`
- `src/components/communications/templates/builder/types.ts` (optional `approvedAt`, `createdBy`, `createdAt`, `usedAt`; `issueText`)
- `src/app/dashboard/communications/templates/page.tsx`
- `src/app/dashboard/communications/templates/[id]/page.tsx`
- `tests/communication-template-builder.test.ts`

## Tests and checks (Node 24)

- `npx tsc --noEmit -p tsconfig.json`: clean.
- `npx eslint` on all changed files: clean. `npm run -s lint:crm`: clean.
- `npx vitest run tests/communication-template-builder.test.ts`: 25 passed (14 new). The new tests cover:
  - new drafts have no undeclared default variable, checked with the real `validateTemplateContent`;
  - the heading hint;
  - Insert field declares the variable, reuses it, keeps keys unique, and the result passes validation;
  - caret insert;
  - mapping codes and paths to sentences, places and block ids, including columns and footer;
  - blocker and link wording;
  - submit, approve and reject call `POST /communications/templates/:id/approval` with the right status, then `GET`;
  - the action rules, including the self-approval rule;
  - the approval bar renders;
  - undo of a delete, including the footer and not restoring twice;
  - the unsaved guard is called with `(dirty, "your template changes")`, plus the Ctrl/Cmd+S marker and the disabled Send test with its reason;
  - preview scale and true-width iframe;
  - the panes and the Edit / Preview switch;
  - list filter, toolbar and row actions.
  - Three older assertions were updated for the new wording.
- `npx vitest run` (full suite): 573 files passed, 8 skipped. 7470 tests passed, 69 skipped.
- No DB-backed test was needed. No database was started.

## Limits

- Tests are static renders plus pure-function tests; the repo has no jsdom. Clicks, keyboard shortcuts, popover menus, the ResizeObserver scaling and the toast Undo were not exercised in a browser. Check them by hand: Ctrl/Cmd+S, Ctrl/Cmd+Z after a delete, Insert field in the rich text (caret position), clicking a problem, the Edit / Preview switch below xl, the scaled preview percentage, and submit then approve with two admins.
- The approval bar reads "Send only approved templates" only to decide whether to hide Approve from the author. If that read fails, Approve is shown and the server still refuses self-approval with a clear message.
- The variable key made from a label can be renamed in Variables. Renaming it doesn't update `{{key}}` already in the text (this was already the case).
- The menu inserts into plain inputs at the caret. The live preview still debounces 1 s, so new problems appear after that delay.
- A read-only `git status` was run once to list changed files; nothing was written to git.
