# Design system: how to build a screen in this CRM

Read this before you add or change any screen, window or shared component. It says which building block to use for each job, the sizes and rules that keep every screen looking and working the same way, and what to check before you call the work done. Status, history and open UI items are in [modules/ui-design-system.md](modules/ui-design-system.md); the findings that led to these rules are in [UI_REVIEW_2_2026-12-23.md](UI_REVIEW_2_2026-12-23.md).

The owner's brief, in short (23 and 24 Dec 2026): compact, little scrolling, nothing cluttered, the same thing done the same way everywhere, one home for each setting, and easy to navigate, understand and use for people who are not technical. The lead page is the reference for a record page and is not to be rearranged without being asked.

## 1. The five rules that decide most questions

1. **Use what exists.** Every job below has a shared component. Do not hand-build a second version, and do not restyle a shared component from a page (no colours, borders, heights or paddings passed in). If a shared component cannot do what you need, change the shared component for everyone.
2. **One topic on screen at a time.** A page that covers several topics uses tabs. It never stacks cards into a long scroll. Aim for one screen at 1440 × 900; a list of 25 rows and a record's own history are the accepted exceptions.
3. **Add and edit open a window.** Never a form at the end of a list, beside a table, in a row that expands, or a panel that appears lower on the page after a click. Nothing the person needs after a click may land below the fold.
4. **Compact, but 40 px for fingers.** Controls are 32 px high on a desktop and 40 px below 768 px. This is built into the shared components; you get it by using them.
5. **Plain words.** Sentence case, short, no internal terms, no raw codes. Say what happens, not how it is built.

## 2. What to use for each job

| Job | Use | Where | Notes |
|---|---|---|---|
| Page title and actions | `PageHeader` | `src/components/layout/page-header.tsx` | `title`, a one-line `description` (shown beside the title), `primaryAction` (one filled button), `secondaryActions`, `menuItems` for the rest, `meta` for pills beside the title, `backHref` on a detail page. No second heading that repeats the title. |
| Page width | `PAGE_WIDE`, `PAGE_NARROW` | `src/components/layout/page-width.ts` | Wide (1680 px) for lists and tables; narrow (1080 px) for forms and reading. Both start at the left. No other widths. |
| A list of records | `DataTable` | `src/components/ui/data-table.tsx` | Sorting, selection, column picker, row height choice, paging and phone cards (`mobileCard`). Pass `storageKey` so choices are remembered. It pages itself (25 rows) unless you pass `onPaginationChange` for paging on the server; it goes back to the first page when the list it shows changes, and offers "Select all N rows" once a page is ticked. Give a column whose heading is not plain text a `meta: { label }` so the column picker reads well. A column with a date and time needs `size: 175`; put what people open the list for (such as the status) within the first 1,000 px. |
| A small or settings table | `Table`, `TableBody` | `src/components/ui/table.tsx` | Plain rows of 32 px. Shows 25 rows at a time by itself. Pass `autoPage={false}` when rows are reordered by dragging, when the table has "Load more", or when the server already pages it (a test, `tests/table-auto-page-exceptions.test.ts`, checks the first). `data-phone-cards` turns rows into cards on a phone (a cell with two lines, a name and a small line under it, needs one `<div className="min-w-0 max-md:text-right">` around both, or they end up side by side and cut off; a width limit on a cell is `md:max-w-…`); `exportName` adds a download. Wrap it in `overflow-hidden rounded-xl border bg-card`. |
| A list of cards or rows that is not a table | `usePagedList` + `ListPager` | `src/components/common/list-pager.tsx` | Ten at a time by default. Printing shows everything. |
| Search, quick filters, filter chips above a list | `ListToolbar` | `src/components/common/list-toolbar.tsx` | One line. Quick filters carry counts. More filters go behind a Filters button, shown as removable chips. |
| Tabs | `PageTabs`, or `Tabs` from `ui/tabs` | `src/components/common/page-tabs.tsx`, `src/components/ui/tabs.tsx` | One look: underlined text, the current tab with the accent line, an optional count pill or icon. Keep the tab in the address with `usePageTab` (`?tab=`). See section 4. |
| Sections of a settings page | `SettingsSections` | `src/components/layout/settings-sections.tsx` | The same tabs, kept in the address as `?section=`; becomes a pick list on a narrow screen. |
| A two-to-five-way view switch | `Segmented` | `src/components/ui/segmented.tsx` | List / Calendar, Board / List, Design / Preview, Light / Dark / System. Not for navigation and not for filters. |
| A window | `StandardDialog` | `src/components/common/standard-dialog.tsx` | `maxWidth` `xs` 444 px (a few boxes), `sm` 600 px (the default), `md` 900 px (two columns or a table). `lg` is not for new work. `title`, optional `subtitle`, `actions` at the bottom right with the main button last. See section 5. |
| A side panel | `StandardSheet` | `src/components/common/standard-sheet.tsx` | Only for long editors, previews and filters that are used beside the page. A short form is a window. |
| Help beside a screen | `HelpPanel` | `src/components/help/help-panel.tsx` | Opened only by the Help button in the header. At 1280 px and up it takes a 400 px column and the screen moves over; what is fixed to the right edge must leave room with `right-[calc(…+var(--help-panel,0px))]`, as the chat button does. |
| A long text to read (help pages) | `HelpBody` | `src/components/help/help-body.tsx` | One card per part with a mark and a count, numbered steps joined by a line, framed and numbered pictures, questions that fold open. |
| A group of settings saved together | `Section` | `src/components/common/section.tsx` | `layout="split"` puts the title and help on the left and the controls on the right. Controls are short (section 6). |
| A labelled form box | `FormField`, `ErrorSummary` | `src/components/common/form-field.tsx` | Label above, help below, error under the box. Around a Radix `Select` the label is not connected by itself: give the trigger an `aria-label` or use the pattern in `src/components/voice-bots/builder/select-field.tsx`. |
| A pick list | `Select` from `ui/select` | `src/components/ui/select.tsx` | Never the browser's own `<select>`. For a long or searchable list use `RecordPicker` (`src/components/common/record-picker.tsx`). |
| Where a lead comes from, in a rule, filter or setting | `SourceValue`, `SourceValues` | `src/components/leads/source-values.tsx` | One or several sources of the workspace's own list. Keeps a value a rule already holds and lets people type a new one. Never a fixed list of sources. |
| What an import would add to dropdowns | `NewOptionsList` | `src/components/imports/new-options-list.tsx` | Shows nothing when it adds none. |
| Dependent choices in a form a person fills in | `useDependentChoices`, `DependentChoiceLines`, `DependentChoicesStatus` | `src/components/forms/use-dependent-choices.tsx` | Used by the published form and the Forms panel: offers only the choices of the earlier answer, clears with a notice, marks a question not needed. Pass `record` (`formOnRecord`) when the form is filled in on an existing record. |
| Unsaved changes on a page | `SaveBar` | `src/components/common/save-bar.tsx` | Appears only when something changed; Save and Discard; warns before leaving. |
| Nothing to show | `EmptyState` | `src/components/common/empty-state.tsx` | One sentence and at most one action (the add button). `kind="no-match"` when filters found nothing. `variant="inline"` inside a section or table. |
| Loading | `TableSkeleton`, `PageSkeleton`; `FormSkeleton` | `src/components/common/skeletons.tsx`; `src/components/communications/shared/form-skeleton.tsx` | A placeholder of the final size, so nothing moves when the data arrives (section 8). |
| A state or status | `StatusBadge` | `src/components/common/status-badge.tsx` | Tinted, sentence case. Green means done or healthy, never "the request was accepted". |
| A call's recording | `RecordingButton` | `src/components/telephony/recording-button.tsx` | The speaker on an answered call, everywhere; it opens the player window. No other way to play or download one, no link to the file, no line for it in the details. |
| A button on a line of the Activity tab | `action` of `FeedRow` | `src/components/record-feed/feed-row.tsx` | Left of the time, beside the line's own button, never inside it. Icons only. |
| A figure tile | `StatCard` | `src/components/dashboard/stat-card.tsx` | Compact; four to a row. |
| Export | `QueueExportButton` | `src/components/exports/queue-export-button.tsx` | Always opens the same box (selected rows when some are ticked, this page, or everything matching; then "Start export"). No second way to export. |
| A question before a risky action | `confirm` from the dialogs context | `src/components/common/dialogs-context.ts`, `dialogs-provider.tsx` | The app's own question, never the browser's. Needs `DialogsProvider` above it: a window mounted outside the dashboard layout must bring its own. |
| Deleting a setting that something else may use | `useConfirmDelete` | `src/components/common/used-by-note.tsx` | Asks like `confirm`, and first lists what is set up with it. A new kind of setting: add it to `DELETABLE_THINGS` and to `src/lib/server/used-by.ts` A view is told by its own address (`/saved-views/[id]/used-by`), also when it is edited: `usedByLines` in one line at the top of the window. |
| A message after an action | `toast` from `sonner` | | Short, past tense: "Rule saved". Errors say what to do next. |
| A date or time | `formatWorkspaceDate`, `formatWorkspaceDateTime` and friends | `src/lib/date-format.ts` | Always the workspace's format and time zone. |
| A phone number | `PhoneText`, `PhoneInput` | `src/components/common/` | Masking for people whose permissions hide numbers happens on the server; never rebuild a number in the browser. |
| Moving an opportunity to another stage | `useStageMove` | `src/components/opportunities/stage-move-dialog.tsx` | Every screen that moves a stage goes through it: it asks what the stage needs and why it was won or lost, and saves it in one go. Answers "plain" when there is nothing to ask. |
| Choosing several from a list | `ChoiceList` | `src/components/targets/choice-list.tsx` | A box that opens a searchable list with ticks; give it a `label`. |
| How much of a target is reached | `TargetBar` | `src/components/targets/progress-bar.tsx` | A thin bar; the words beside it say the same share. |
| Numbers that get no calls or messages | `BlockedNumbers` | `src/components/communications/blocked-numbers.tsx` | One list for calls, SMS and WhatsApp (`channel`), used on their settings pages. Lifting a block asks for a reason. |
| An icon saved by name | `NamedIcon` | `src/components/common/named-icon.tsx` | Never `import * as Icons from "lucide-react"`: it adds the whole icon library to the page. Import icons by name. |
| A window or panel that is rarely opened | `lazyWindow`, `useOpenedOnce` | `src/components/common/lazy-window.tsx` | Loads its code on first open with an instant "Loading…", retries once, and if the code cannot be fetched shows a Reload message while the page stays up. Never plain `next/dynamic` for these: a failed load would take the whole page down (section 8). |
| Ticking rows and doing one thing to all of them | `useRowTicks`, `SelectionBar`, `BulkWindow` | `src/hooks/use-row-ticks.ts`, `src/components/common/selection-bar.tsx`, `src/components/bulk-actions/bulk-window.tsx` | At most about four buttons in the bar, the rest in `more`, Export in `extra`; only buttons the person may use. The window sends the rows a part at a time (at most 1,000 in all), goes on where it stopped after a problem, and lists refused ones by reason. The server does each row with the function of one alone: `runBulk`, and `sendRunAlert` for one alert instead of many (`src/lib/server/bulk-actions.ts`). Used by cases, internal tickets and applications. |
| A chat or a whole record in a window over another page | `useTicketWindow`, `TicketWindow` | `src/components/internal-tickets/use-ticket-window.ts`, `ticket-window.tsx` | The open record is in the address (`?ticket=`), so a link, a refresh and Back work. One view component serves the window and the full page. The hook is a file of its own, so the page behind doesn't load the chat. Full screen on a phone. |
| A record that is a conversation (an internal ticket, a case) | `ConversationPage`, `ConversationShell`, `ConversationHeading`, `DetailBlock`, `DetailRow`; `ConversationMessage`, `ConversationEvent`, `ConversationDay` | `src/components/conversation/record-frame.tsx`, `message.tsx` | One panel as tall as the screen: heading with the actions, the chat with its writing box always in sight, details at the right (320 to 352 px, a switch when narrow). Details looked at now and then go behind tabs there. What only colleagues see is a note: yellow, a line around it and its own words. |
| Somebody's initials | `PersonAvatar` | `src/components/conversation/person-avatar.tsx` | 28 px beside messages, 20 px in a line of facts. Always with the name next to it. |
| A short message with bold, lists, links and @names | `TicketEditor` | `src/components/internal-tickets/ticket-editor.tsx` | Loads the editor when shown. Sends JSON that the server checks again (`src/lib/internal-tickets/message-doc.ts`), never HTML. What only the team may read has the yellow box and its own words on the button. |
| A rule per field (update if empty, overwrite, do not update) | `FieldRulesTable` | `src/components/capture/field-rules-table.tsx` | One row per field with a pick list. With `workspace` it also offers "As in the workspace" and names that rule; `fixed` shows the reason instead of a list for fields that are never updated there. |
| An address or key to copy into another system | `CopyValue`, `copyText` | `src/components/capture/copy-value.tsx` | A read-only box with a copy button. A key is shown once, never again. |
| A file of leads from an agency | `LeadFileWindow` | `src/components/capture/lead-file-window.tsx` | Reads Excel and CSV in the browser and sends the rows in parts; used by staff and on the agency's own page. |
| Somebody to call, in a list worked one by one | `CampaignPerson` | `src/components/telephony/campaign-person.tsx` | Name, attempt and number (hidden when it is). Used by Get next call and by campaigns that go on by themselves. |
| A time to choose | `TimePicker` | `src/components/booking/time-picker.tsx` | A pick list of days with the number of free times, then buttons. Used on booking pages and by staff. |
| A code that proves an email or phone, on a page for visitors | `FormCodeStep` | `src/components/forms/form-code-step.tsx` | Public forms and a portal's enquiry form. The answers stay as they were typed when somebody goes back. The step replaces the form's buttons, never opens a window. |
| The count of a text with a limit, for the AI | `AiTextCount` | `src/components/ai/ai-text-count.tsx` | Shows only from nine tenths of the limit, and says what to do above it. |
| A question for one person with a countdown | the offer window | `src/components/first-call/offer-window.tsx` | At the edge of the screen, never over what somebody is typing. Only first calls use it; don't add a second one. |
| A module or permission check in a screen | `ModuleGate`, `useModuleAccess`, `useRecordAccess` | `src/components/common/module-gate.tsx`, `src/hooks/` | Hide what the person cannot use. The server decides; the screen only reflects it. |

## 3. Sizes, spacing and colour

- **Controls:** buttons, text boxes and pick lists 32 px (`h-8`); buttons inside table rows 28 px; all 40 px below 768 px. These come from `ui/button`, `ui/input`, `ui/select`. Do not add `h-10`, `p-6` or `space-y-6` in a page.
- **Text:** 14 px body; 12 px for help and secondary lines (never smaller than 12 px for something people must read); page title 20 px; section title 14 px semibold.
- **Rows:** 32 px; 36 px when a cell has two lines. One line per cell: put the secondary text beside the name, cut short with the full text in `title`.
- **Spacing:** cards 16 px padding; sections 16 px apart; fields 12 px apart; a label 4 px above its box.
- **Surfaces:** the page is `bg-background`, cards and tables `bg-card`, lines `border-border`. Use the tokens in `src/app/globals.css` (`--background`, `--card`, `--border`, `--muted-foreground`, `--primary`, `--destructive`), never a raw hex colour, so the four palettes and dark mode work.
- **Accent:** green is for the one main action on a screen, links, focus and the current tab. A page has one filled button; the rest are outlined or in a menu.
- **Red:** only for destructive actions and errors. A destructive button is outlined red, not a filled red block, unless it is the emergency stop of its page.
- **Radius and shadow:** as the shared components draw them. No new shadows.

## 4. Tabs, switches and filters

- **Tabs** switch what the page shows. The first row on a page, card or window is the page level. A row inside another tab's panel is drawn one step quieter automatically (it sits inside `role="tabpanel"`). Avoid tabs inside tabs when one row or a window will do.
- Never wrap a tab row. Too many tabs scroll sideways with a fade; on a narrow settings page they become a pick list.
- Keep the chosen tab in the address (`usePageTab`, `SettingsSections`) so Back, reload and links work. A button elsewhere that should open a tab links to `?tab=` or `?section=`.
- A tab's content loads when it is first opened. If one tab changes what another shows, tell that tab to reload when it becomes active again (pass the active id from `onValueChange`), because visited tabs stay mounted.
- **A view switch** (`Segmented`) changes how the same thing is shown. **Quick filters** (the chips in `ListToolbar`) narrow a list. They are three different controls: do not style one as another.

## 5. Windows

- Title says the action ("Add status", "Edit rule"); the main button repeats it ("Add status", "Save changes"). "Add" for something new everywhere; not "Create" in one place and "New" in another.
- One name for one thing (27 Dec 2026): the button that opens a window, the window and its main button say the same ("Create case", "Create application").
- Deleting something other things use: ask the server what uses it first; if anything does, say what and don't offer to delete (`useListActions` in `src/components/lists/use-list-actions.tsx`).
- No IDs, codes or server settings on a screen: a pick list by name, words for codes, and `withArticle` (`src/lib/display/article.ts`) for "a" or "an" before a word that changes.
- Layout: one column in 444 and 600 px windows; two columns only at 900 px. Short boxes side by side when they belong together (name and code, from and to).
- A window must fit a 768 px high screen without a long scroll inside. If it cannot, split it with tabs (as the assignment rule window does) or move rare options under "More options" (as the task window does), opening that part by itself when the record already uses something in it.
- **Typed text is never lost by accident.** A window with text boxes calls `useEditorDismissGuard(dirty, saving)` (`src/hooks/use-editor-dismiss-guard.ts`), or puts `<UnsavedGuard dirty pending />` (`src/app/dashboard/settings/components/unsaved-guard.tsx`) inside its `StandardDialog`, so Escape, a click outside and the close button ask "Discard your unsaved changes?". While a save is pending the window cannot be closed. Cancel asks the same question when something has been typed (owner, 25 Dec 2026: keep asking); with nothing typed it closes at once. The question is the app's own and needs `DialogsProvider`, which the root layout keeps above every provider that can open a window; without one the guard falls back to the browser's question and never traps the person.
- After a save: the window closes, the list behind it refreshes, a toast confirms. An error stays in the window, next to what caused it.
- One save per click: disable the button while saving (`isLoading`). Enter in a find box inside a window must not save the window.
- A draft kept for later (a window left open when the page was left) stores only the boxes the person changed, and is laid over the record as it is now.
- Focus returns to the button that opened the window; when that was a menu item, to the menu's button (`src/components/common/focus-return.ts`).
- An edit sends only what changed when someone else could have changed the record meanwhile (see `src/components/tasks/task-form.ts`).
- Something that goes at once with Undo is "Archive" with the archive icon. "Delete" always asks first.
- A window that would only say "nothing is set up" says what to set up and links there.

## 6. Settings pages

All settings pages follow one layout, so a person who has learned one has learned them all.

1. `PageHeader` with the title, a one-line description and the Add button as `primaryAction` (it follows the current tab when tabs differ).
2. More than one topic: `SettingsSections`. One topic on screen.
3. Lists of things (statuses, types, rules, keys, providers): a plain table, row actions at the right (pencil to edit, bin or archive), Add in the header or at the top right of the tab.
4. Add and edit: a window (section 5).
5. Values saved together: `Section layout="split"`, with short controls (number boxes `w-24` to `w-32`, pick lists about `w-64`), related ones on one line, the unit beside the box ("days", "minutes"). One Save for the page, or a `SaveBar`.
6. Notices are one line. Empty states are compact with the add button.
7. **One home for each setting.** A setting that lives elsewhere is not copied: one line "Set in …" with a link. The menu (`src/lib/settings-pages.ts`) has one entry per subject: email, WhatsApp and SMS each have one page whose parts are tabs. Before adding a menu entry, look for the page it belongs on.
8. A group in the settings menu must fit the screen when open; if a group grows past about eight entries, merge related pages into one page with tabs.
9. When a page moves or merges, its old address redirects to the new place and tab (`src/lib/legacy-routes.ts`), links across the app are updated, and its old name is added to the new page's search keywords.
10. Gates travel with the content: a tab whose module or feature is off **stays in its place** and says what it is for, that it isn't switched on, and where to ask for it (`PartOff`, `settings/messaging/part-off.tsx`); it asks nothing of the API. Never leave a tab out without a word: on 25 Dec 2026 the owner read that as lost functions. Never widen who can see or change something while rearranging.

## 7. Record pages and lists

- A list page: `PageHeader`, `ListToolbar`, `DataTable`. Search, filters, sort and page live in the address (`useUrlState`, `use-url-paging.ts`) so Back returns to the same place.
- A record that is a conversation follows the internal ticket and case pages (`src/components/conversation/`).
- Any other record page follows the lead page: facts in a strip or a narrow column, the work (activity, tasks, messages) in the wide column with page tabs. Long card lists are paged.
- Dashboards and reports: tiles on one row, filters on one line, chart and first table side by side on wide screens. Every table can be exported; a figure that can be drilled into opens its records in a window.
- Every report, inbuilt or made by an AI app, is a `ReportView` (`src/lib/report-presentation.ts`) drawn by `src/components/reports/report-view.tsx`; a new kind of report only makes that view. `links` on a chart make its bars and points open their records, `href` does it for a figure or a row, and `more` on a table adds "See them all" under a list that was cut. A widget that shows part of a report uses the same view (`presentReportPart`).
- Reports respect what the viewer may see. A screen never shows a field the server masked, and never works out a hidden value itself.

## 8. Speed

- **Nothing jumps while loading.** Show a placeholder of the final size (same number of rows, same card heights) until the data is in; keep the old rows on screen during a refresh. The measure is layout shift under 0.1 on every page.
- **Every page pays for what it shows, not more.** Heavy pieces that are rarely shown load on first use: `next/dynamic` or `lazyWindow` for windows and panels, a dynamic `import()` inside the handler for parsing and exporting. The header, the layouts and the providers hold only small shells. Read the lazy-loading guide in `node_modules/next/dist/docs/` first.
- No `import *` from an icon or utility library; no barrel import that drags in a whole package.
- A keyboard shortcut of a page does nothing while a window, menu or pick list is open (`isBehindWindow` in `src/lib/keyboard-shortcuts.tsx`, 27 Dec 2026). Register shortcuts through that file, never with an own key listener.
- A keyboard shortcut that opens something loaded late (search) must keep what is typed while the code arrives (`src/components/layout/search-opening.tsx`).
- A request that every page makes must be worth it. Answers that do not change during a visit are kept per person and dropped on sign-out and impersonation (see `src/lib/session-cache-registry.ts`); never keep one person's answer for another.
- **A list or a record that is opened again is there at once** (2 Jan 2027, release D of the audit). A list of records is read with `useKeptList`, the numbers on its tabs with `useKeptNumbers`, and people, types and statuses for pick lists with `useKeptSetup` (`src/hooks/use-kept-answer.ts`). They show the last answer and ask again behind it. `loading` means there is nothing to show yet; give `isRowWaiting` to `DataTable`, so that a row that was just changed here waits for its new values instead of showing the old ones. What is kept is in memory only, belongs to one person with the access they have now, and is gone on sign-out. No own `useState` and `useEffect` for such a read in a new screen; the screens that still have them move over when they are next touched.
- **After a save**, `apiFetch` itself notes which records were changed (`src/lib/own-changes.ts`). An address whose changes concern records only, not the workspace's setup, goes into `ABOUT_RECORDS` there; any other address drops the kept lists of the setup. One that changes records without naming them (an approval, an undo) goes into `CHANGES_ANY`. An answer that was on its way while the person changed something may hold the old value: read records through the hooks above or through `readUntouched`, which then asks again. A window that is open stays as it is, with what was typed in it, when the page behind is refreshed: let it depend on the record's id, not on the record. A refresh that fails leaves the page there and says so; only a refusal (403, 404) takes it away. A screen that goes back to its old place asks `sinceWentBack()` (`src/lib/went-back.ts`), never a `popstate` listener of its own: Next draws the page before such a listener runs.
- Lists of the setup that nearly every page needs (statuses, fields, types, branding, display settings) are read with `sharedGet` (`src/lib/shared-lists.ts`): this person's tabs share the answer for one minute. Never records, and never what a person may do.
- **The start of a page and the page of a lead or opportunity are one request each.** `/api/start-up` and `/api/leads|opportunities/[id]/page` bring the answers of several addresses (`src/lib/server/page-parts.ts` calls the route of each, so its access rules stay where they are), and the parts of the page go on asking for their own address (`src/lib/handed-answers.ts`). A new part that every visit to such a page needs goes into `start-up-paths.ts` or `record-page-paths.ts`.
- **Links in rows and long lists are `HoverLink`** (`src/components/common/hover-link.tsx`): the page behind is fetched when somebody rests on the link, not for every row that is drawn. Charts are `lazyChart`. Each public area (forms, booking, portal, sign-in) has a small layout of its own; the providers of the dashboard belong to the dashboard.
- **Numbers on tabs come in one request.** `count: null` means not known: no number is shown and its place stays free. Never one list request per tab.
- **A column or list that can be long** loads in steps and says how many there are in all (the opportunity board: 25 cards per stage, more on scrolling; number and amount always of the whole stage).
- **Draw a group of cards in one go** when they answer within moments of each other (My day), and keep the place of what comes later (`ReportFacts`).
- **The size of every page is measured in CI** (`scripts/check-page-size.js`, limits in `scripts/page-size-budget.json`). A page over its limit fails: load the heavy part later, or raise the limit with a reason in the ledger.
- A saved personal choice (row height, theme, open groups) is read before the first paint, not after it.
- When a filter can change while an answer is on its way, only the answer to the latest question is shown (`wanted` in `src/components/capture/agency/agency-app.tsx`).

## 9. Phone, dark mode and access for everyone

- Check 390 px wide: no sideways scroll of the page; tables become cards (`data-phone-cards`, `mobileCard`) or scroll inside their own box; text never runs under the next column (`min-w-0` and `truncate` on the text, not `shrink-0`).
- Check dark mode (set `localStorage.theme = "dark"`): tokens only, no hard-coded colours, enough contrast for text and pills.
- Keyboard: everything reachable with Tab, a visible focus ring, Escape closes, focus returns to the button that opened a window. Tabs and switches move with the arrow keys.
- Every control has a name a screen reader can say: a visible label, or `aria-label` on an icon button ("Edit Admissions head", not "Edit").
- Colour is never the only signal: a status has a word, an error has text.
- Respect reduced motion; only short feedback transitions.

## 10. Words

- Sentence case everywhere: "Add status", "Report limits and working hours".
- The same word for the same thing: Assign (give a ticket or case to a person or team; not "Pass on" or "Reassign"), Add (new), Edit, Save changes, Archive (with Undo), Delete (asks first), Export, Workspace (never "tenant"), Super Admin, Sign in.
- Say the thing, not the mechanism: "Task deadlines", not "SLA policies"; "Left to send", not "Headroom"; "Custom report not found", with the code small underneath when support needs it.
- Help text is one sentence under the box. Long explanations go behind "How to connect" style windows.
- Numbers carry their unit beside the box. Empty means something specific: say what ("Empty: not tracked").
- A linked record the person can't open is never just missing: say "A lead you can't open" (`closedLink` in `src/lib/closed-links.ts`), in muted text without a link. It isn't named, with one exception (owner, 27 Dec 2026): a lead they know through an opportunity they can open shows its name, still without a link. `closedLink` does both.
- Closed to this person is not a failure: `ErrorState kind="permission"` (a lock, "You don't have access", the server's own sentence) and no "Try again", also inside a tab, a window or a dashboard widget (27 Dec 2026).
- Never show key names, ids, enum values or environment variable names to a workspace user.

## 11. Before you call it done

1. Type check, lint and the tests that read your files pass (many tests read source text: search `tests/` for your file names).
2. You have **looked at it in a browser**: the page, every tab, and every Add and Edit window, at 1440 × 900, at 1366 × 768, at 390 px wide and in dark mode. Static checks do not replace this.
3. One screen where it can be; nothing lands below the fold after a click; no sideways scroll; nothing jumps while loading.
4. No window scrolls far inside at 768 px high; typed text survives Escape; a double click saves once.
5. Nothing was lost: every request, field, validation, permission gate and confirmation the old screen had is still there (compare with `git show <commit>:<file>` when you rebuild a screen).
6. Old addresses redirect; links across the app and the smoke scripts under `scripts/ui-*.cjs` use the new names.
7. Wording follows section 10. Dates, numbers and phone numbers use the shared formatters.
8. The help centre is updated: `npx tsx scripts/help/affected.ts` lists the pages and pictures this change touches ([help-centre.md](modules/help-centre.md)).
9. The docs are updated: the module doc under `docs/crm/modules/`, `docs/crm/BACKLOG.md`, a dated entry in `docs/LEDGER.md`, and this file when you add or change a shared pattern.

## 12. Worked examples to copy

| Pattern | Look at |
|---|---|
| A list beside its open record (two panes; one at a time on a phone; list, filters and open record kept in the address) | `src/components/whatsapp/inbox/inbox-page.tsx` |
| Settings page with tabs, tables and windows | `src/app/dashboard/settings/service/desk/` (eight tabs, one file per group of tabs, shared window in `desk-shared.tsx`) |
| Settings page with values in rows | `src/app/dashboard/settings/rewards/payout-cycles/page.tsx`, `src/components/settings/call-report-limits.tsx` |
| Several old pages merged into one with redirects and gates | `src/app/dashboard/settings/messaging/email/page.tsx`, `gates.ts` beside it, `src/lib/legacy-routes.ts` |
| A table with drag to reorder and row actions | `src/app/dashboard/settings/data/opportunity-types/page.tsx` |
| One window for add and edit, with "More options" | `src/components/tasks/create-task-dialog.tsx`, `task-form.ts` |
| A long window split into tabs | `src/app/dashboard/settings/automation/assignment-rules/rule-builder.tsx` |
| A list page | `src/app/dashboard/leads/page.tsx`, `src/app/dashboard/tasks/page.tsx` |
| A record page | `src/app/dashboard/leads/[id]/page.tsx` (the reference) |
| A record that is a conversation | `src/components/internal-tickets/ticket-view.tsx`, `src/app/dashboard/cases/[id]/page.tsx` |
| Placeholders that match the final layout | `src/app/dashboard/exports/page.tsx`, `ReportLibrarySkeleton` in `src/components/reports/report-library.tsx` |
| Late loading with an instant response | `src/components/layout/header.tsx` (Create windows, search), `src/components/whatsapp/chat-provider.tsx` |
| Paged card list | `src/components/detail-shell/record-communications.tsx` |
| Super Admin page in the shared look, codes in words | `src/app/platform-admin/jobs/page.tsx` with `jobs/words.ts` |
