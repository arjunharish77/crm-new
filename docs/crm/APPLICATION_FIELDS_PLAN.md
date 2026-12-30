# Custom fields for applications: plan

Status: **locally tested, reviewed, 30 Dec 2026**; build approved by the owner as part of [PORTALS_2_PLAN.md](PORTALS_2_PLAN.md), which has the answers. Its migration is approved for production (30 Dec 2026).

## Why

Leads, opportunities and activities can have their own fields; applications can't. An answer from a portal, such as "Class 12 percentage", goes to a lead field or stays with the submission. A lead field has one value, so somebody who applies for two programmes has the same value for both.

The request kind of portal has the same gap: its answers can go to lead fields, or to the name and value of the opportunity, but not to the opportunity's own fields (`packs.ts`, `form-panels.tsx`). Fixed in the same build.

## What is there already

- Definitions (`FieldDefinition`) and values (`CustomFieldValue`) are general: a value belongs to an object type and a record. Rules, options, phone and date handling, usage check, permission templates and history work on them.
- `CustomFieldObject` names three objects; many places in `src/lib/server`, the repositories and the screens choose between them. Those are the work, not the storage.
- An application already keeps facts for the eligibility check (highest level, marks, entrance exams), typed in by staff. A portal's answers don't reach them.
- A field can already belong to one type (`entityTypeId`). For an application that is its programme.

## Part 1: fields on the application

1. **Settings › Data model › Objects & fields:** a tab "Applications", with the same types, rules and order as today. Shown when the Product catalog module is on.
2. **For all programmes, or for one:** "Fields" in a programme of the catalogue, as opportunity types have it.
3. **Application page:** a card "Details" with the values, edited in place by people who manage applications. "Create application" asks for the fields that are marked required.
4. **Portal:** "The answer goes to" lists the application's fields, and the opportunity's fields on a request portal. Written when the form is sent in, not while typing. If a section is opened again, only an answer that the person changed is written, so a correction by staff stays. The answers can also fill the facts of the eligibility check, so nobody types the marks again.
5. **List:** columns, filters, export and saved views.
6. **Import from CSV:** columns for the fields; they are checked and shown before saving, and an undo takes them back.
7. **Rights:** permission templates can hide a field or make it read-only, everywhere it could show: page, list, filters, export, history, submissions, AI apps.
8. **History, privacy requests, recycle bin, merges:** the values follow the application; a privacy delete empties them.

## Part 2: using them

9. **Automations:** conditions on the fields and a step that fills one.
10. **AI apps:** read, search and fill, with the same rights.
11. **A stage can ask for fields,** for example "Interview marks" before "Selected". Holds for people, bulk changes, automations and AI apps.
12. **Report builder:** applications as something to report on. They aren't one today, so this is the largest single item.

## Decisions

Answers 6 to 11 in [PORTALS_2_PLAN.md](PORTALS_2_PLAN.md). Everything in parts 1 and 2 is in this release, the report builder included.

## Technical notes

- One small migration (0223): the object "application" for workspaces that exist; new ones get it when they are made (`auth-admin-postgres.ts` writes lead, opportunity and activity today). To check while building: whether an index for the list filters is needed.
- Not planned: moving values from lead fields or older submissions. No portal is live yet, so there is nothing to move.
- Changing the programme isn't possible on an application, so a field of one programme can't lose its place.
- Checks: a new database smoke (values, rights, portal, import and undo, stage rule, privacy delete, two workspaces), unit tests, the portal and application smokes, browser at 1440, 1366, 390 and dark, help pages and pictures.
