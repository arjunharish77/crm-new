# A8 — Truthful forms and screens (U04, U05, U07, U12, U13, U15)

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to carry out this plan task by task. Steps use checkbox (`- [ ]`) syntax. **Don't commit or push:** the owner commits himself.

## Section summary

Twelve tasks, about **5.5–6 developer-days**.

> **Amended after owner A8 decisions 1–3 (2026-12-04):** (1) Min, Max **and** Pattern are enforced; Pattern safely (new Task A8-12, +5 h). (2) Forms recognise a returning person by **the workspace's own duplicate rules** (Settings → Duplicates), with email-then-phone as the fallback when a workspace has none (A8-4 amended, +2 h). (3) Skip **and** Update are noted on the lead's timeline (as planned). Total effort +7 h.

Originally eleven tasks, about 4.5–5 developer-days. Migration used: **0157** (`migrations/0157_form_submission_activity_type.sql`, Task A8-4 only).

The fixes come from the owner's parity audit (`docs/UI_BACKEND_PARITY_AND_ML_AUDIT.md`, sections U04, U05, U07, U12, U13 and U15), with the owner's decisions of 2026-12-03. This section builds **on** A2: it uses A2-5's `writeFormSubmission`, `src/lib/forms/form-answers.ts` and `FormSubmissionLink`, A2-6's `submitContextualForm`, A2-9's `publicFormView`, A2-10's honeypot and limits, A2-8's admin-only editing, A3-1's `bestEffort`, A3-4's `assertWorkflowFieldsWritable` and A1-15's final `useLeadStatuses()`. None of those are repeated here.

| Task | What | Fixes | Effort |
|---|---|---|---|
| A8-1 | One shared, pure module for a form's rules: field kinds, options, conditional visibility, answer checks (`src/lib/forms/form-schema.ts`) | U04 | M (5 h) |
| A8-2 | The server enforces the published form's rules before any write (public submit **and** signed-in contextual fill); 400 with a message per field; public view keeps the phone country | U04 | M (4 h) |
| A8-3 | The public renderer and the contextual panel use the shared module for what they show, require and send; server messages appear beside the fields | U04 | M (4 h) |
| A8-4 | Duplicate handling does what the builder says: Create / Update / Skip, matched by **the workspace's duplicate rules** (fallback: email, then phone when no email); truthful duplicate stats; timeline note (migration 0157) | U05 | M (8 h) |
| A8-5 | "Notification emails" hidden in the builder and ignored by the save API; stored values kept | U07 | S (1 h) |
| A8-6 | Lead quick preview: Edit opens the existing Edit lead dialog; unbuilt opportunity/activity variants removed | U12 | S (1 h) |
| A8-7 | Shared lead-status options (labels, keys, "(archived)"); form builder and CRM placement rules use them; publish refuses unknown status options | U13 | M (4 h) |
| A8-8 | Automation builder uses the workspace's statuses; saving/publishing refuses an update step that sets an unknown status | U13 | S (3 h) |
| A8-9 | Lists, Smart Views and the custom report builder use the workspace's statuses; dead copies removed | U13 | S (3 h) |
| A8-10 | Assignment rules, recommended-action rules, gamification and commission rules use the workspace's statuses | U13 | S (2 h) |
| A8-11 | Next-best-action labels say what really happens ("Create a call task"…); after Accept the panel links to the created task | U15 | S (3 h) |
| A8-12 | A question's Pattern is enforced safely: checked at save/publish (compiles, ≤ 200 characters, no nested repetition, look-arounds or back-references), answers capped at 200 characters, same check in browser and server; Pattern box with help text and an optional message | U04 | M (5 h) |

**Order:** after A1-15, all of A2, A3-1 and A3-4 (see "Risks / notes" for the exact dependencies). Inside this section: A8-1 → A8-2 → A8-3 (**A8-2 and A8-3 release together**, see Risks) → A8-4 → A8-5; A8-12 after A8-3 (it extends A8-1's module and the builder), and ideally in the same release as A8-2/A8-3. A8-6 and A8-11 can go any time. A8-7 → A8-8 → A8-9 → A8-10 (they all use A8-7's helper).

**What customers will notice**
- **Public and in-CRM forms:** a required question can no longer be skipped by posting to the API, and the server's answer to a wrong value (bad email, bad phone, an option that isn't on the form, an over-long answer) appears next to that question. A question hidden by a condition is never required, and an answer to it is never saved. Custom-field dropdowns, multi-selects, yes/no and web-address questions now show the right input on the public form (they were plain text boxes).
- **Duplicate handling:** whether someone is "already a lead" follows the workspace's duplicate rules (Settings → Duplicates); a workspace with none uses the same email, or the same phone when no email is given. "Create a new lead" really creates a new lead (unless a duplicate rule blocks duplicates, then the existing lead is kept); "Keep the existing lead as it is" no longer changes the lead but still creates the form's opportunity/activity/task on it. The form's "Duplicates" figure counts real duplicates (it was always 0). Update/Skip duplicates appear on the existing lead's timeline as "Form submission".
- **Builder:** the "Notification emails" box is gone (it never sent anything). Min, Max and Pattern under Validation now work (decision 1): a pattern must be safe to run (the builder says why when it isn't), answers to a pattern question are limited to 200 characters, and the form can show its own message when an answer doesn't match. Patterns saved before this were never checked; safe ones start applying, unsafe ones are ignored.
- **Statuses:** every status picker (form builder, CRM placement rules, automations, lists, Smart Views, reports, assignment rules, recommended actions, gamification, commission rules) shows the workspace's own statuses by name; an archived status still used by a saved rule shows as "Name (archived)".
- **Leads list:** Edit in the quick preview opens the Edit lead dialog (it did nothing).
- **Recommended actions:** they say "Create a call task" (not "Call this lead"); after Accept the panel links to the task it created.

### Verified state of the findings (read 2026-12-04 against current code)

| Finding | Still open? | Where (current code) |
|---|---|---|
| U04 | **Open.** The public submit route (`src/app/api/public/forms/[identifier]/submit/route.ts`) only checks that a body exists. `submitPublicForm` (`src/lib/repositories/forms-postgres.ts`, `export async function submitPublicForm`) checks nothing of the published schema; the only server check is the shared phone validator (`tenantPhoneForStorage`, `src/lib/server/phone.ts`) applied to `leadData.phone`. Required/email/visibility checks live only in the browser (`public-form-renderer.tsx`, `handleSubmit` and the `isFieldSelfVisible` / `visibleSections` / `visibleTabs` / `visibleFields` block); the contextual panel (`contextual-forms-panel.tsx`, `visibleFields` useMemo) has its own, slightly different copy of the visibility rules. The renderer shows custom-field `DROPDOWN`, `MULTI_SELECT`, `BOOLEAN` and `URL` questions as plain text inputs, so an option check would reject what it lets people type unless the renderer changes too. A2-5 already drops unknown keys and `_context`; A2-9's `publicFormView` (as written) drops `config.defaultPhoneCountry`, which the phone input now needs (`getPublicForm` sets it today). | |
| U05 | **Open.** The existing-lead lookup is exact email (`… and email = $2`). With CREATE a match attaches to the existing lead (no new lead); SKIP behaves the same as CREATE; `FormSubmission` is always written with `isDuplicate: false, duplicateLeadId: null`, so the form's "Duplicates" card (`form-analytics.tsx`, "merged or skipped") is always 0. Builder copy: `form-editor.tsx`, "Always Create New Lead" / "Skip (Don't Create)". The shared identity exists: email indexes `Lead_dup_email_idx` (`lower(btrim(email))`) and phone `Lead_dup_phone_idx` (`regexp_replace(phone, '[^0-9]', '', 'g')`, migration 0117), and `phoneKey()` in `src/lib/phone.ts`. | |
| U07 | **Open.** `form-editor.tsx` (`settingsFromForm` → `notificationEmails`, and the "Notification Emails" input); nothing reads it. `updateFormForTenant` and `formContentOf` (draft/publish) store whatever config keys arrive. | |
| U12 | **Open.** `src/components/common/record-preview.tsx`: the `Edit` button has no handler; `loadData` only loads `lead`; `entityType` also offers `opportunity`/`activity`. Only caller: `src/app/dashboard/leads/page.tsx` (`<RecordPreview entityType="lead" …>`), which already has `EditLeadDialog` and `leadToEdit` state. | |
| U13 | **Open, and wider than listed.** Hard-coded lead statuses: `form-editor.tsx` (`MODULE_FIELDS.lead`), `crm-placement-editor.tsx` (`RECORD_FIELDS` "lead.status"), `automations-v2/[id]/builder-shared.tsx` (`LEAD_FIELDS`), `lists/page.tsx` (`LEAD_FILTER_FIELDS`), `reports/_components/custom-report-builder.tsx` (`STATUS_VALUES`), `components/views/smart-view-fields.ts` (`STATUS_OPTIONS`), `settings/automation/assignment-rules/rule-builder.tsx` (`LEAD_BASE_FIELDS`), `settings/automation/recommended-actions/page.tsx` (`CONDITION_FIELDS.LEAD`), `settings/rewards/gamification/page.tsx` and `settings/rewards/commission-rules/page.tsx` (`conditionFields`). Dead copies: `components/views/view-row-actions.tsx` `LEAD_STATUS_OPTIONS` (exported, imported nowhere) and `components/bulk-actions/bulk-update-status-dialog.tsx` (imported nowhere). Server: every lead **write** already validates (`resolveLeadStatusForWrite` in leads, automations run time, forms); **saved configs** don't: an automation update step with an unknown status fails only when it runs, and a form's status options are never checked. | |
| U15 | **Open.** `src/components/next-best-action/nba-panel.tsx` `ACTION_LABELS` ("Call this lead", "Send an email" …, also imported by `nba-pending-approvals-panel.tsx`); `executeRecommendation` in `src/lib/server/next-best-action.ts` creates a task for `CALL_LEAD`/`SEND_*`; `respondToRecommendation` returns only the recommendation row, so the panel can't link to the task. `/dashboard/tasks?taskId=<id>` already opens a task's editor (tasks page "Deep links" effect). | |

### Conventions

- Repo root for every command: `/Users/arjunh/Documents/crm/crm`. Search with `/usr/bin/grep`.
- Line numbers drift (A2 and the owner's phone work edit the same files): every step quotes the code to find.
- Tests run in node (`vitest.config.ts`: `environment: "node"`, `tests/**/*.test.ts`), with no DOM library. Pure logic is tested directly; screen wiring is tested by reading the component source (the pattern A2-6 uses) plus a manual check.
- No git steps; the owner commits.

---

### Task A8-1: One shared module for a form's rules  (fixes: U04 — part 1)

**Why:** The browser decides what is shown, required and valid; the server checks nothing. Before the server can enforce the rules (A8-2), they must live in one pure module that both run, so the two can't drift. It holds: what kind of input a field is, its options, which fields/sections/tabs are visible, and the check of every answer (required, type, option membership, length, the shared phone validator). One subtle rule makes browser and server agree: **a hidden field's answer doesn't count** for other fields' conditions. The browser keeps answers typed before a field was hidden; the server only receives shown answers. Visibility is therefore worked out repeatedly, ignoring hidden answers, until nothing changes; both sides then reach the same result (proof in the code comment).

**Files:**
- Create `src/lib/forms/form-schema.ts`.
- Test: create `tests/form-schema.test.ts`.

**Interfaces:**
- Consumes: `matchesLogicRule`, `LogicRule` (`src/lib/forms/visibility.ts`); `phoneForStorage`, `PHONE_ERROR`, `DEFAULT_PHONE_COUNTRY`, `CountryCode` (`src/lib/phone.ts`, the shared phone validator).
- Produces (`@/lib/forms/form-schema`):
  - `type FormFieldKind = "text" | "textarea" | "number" | "email" | "phone" | "date" | "url" | "select" | "radio" | "multi" | "boolean" | "hidden" | "readonly" | "file"`
  - `type FormFieldLike`, `type FormLayout = { fields; tabs?; sections? }`, `type FormCheck`
  - `formFieldKind(field): FormFieldKind`; `isPhoneAnswer(field)`; `isEmailAnswer(field)`
  - `formFieldOptions(field): Array<{ value: string; label: string }>`
  - `formVisibility(layout, valuesById): { fieldIds: Set<string>; sectionIds: Set<string>; tabIds: Set<string> }`
  - `formAnswersByFieldId(fields, payload): Record<string, unknown>`
  - `checkFormValues(layout, valuesById, options?: { phoneCountry?: CountryCode }): FormCheck`
  - `checkFormSubmission(layout, payload, options?)` (same, for a payload keyed the way the browser sends it: mapping, else label, else id)
  - `class FormValidationError extends Error { fieldErrors }` (`message === "FORM_VALIDATION"`)
  - `describeFormErrors(fields, fieldErrors): string`
  - `FORM_ANSWER_MAX_LENGTH`, `OPPORTUNITY_TYPE_MAPPING`

- [ ] **Step 1: Write the failing test** — create `tests/form-schema.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  checkFormSubmission,
  checkFormValues,
  describeFormErrors,
  formAnswersByFieldId,
  formFieldKind,
  formFieldOptions,
  formVisibility,
  FormValidationError,
  type FormLayout,
} from "@/lib/forms/form-schema";
import { PHONE_ERROR } from "@/lib/phone";

describe("formFieldKind (one meaning of a field's type, for the renderer and the server)", () => {
  it.each([
    [{ id: "a", type: "TEXT" }, "text"],
    [{ id: "a", type: "TEXTAREA" }, "textarea"],
    [{ id: "a", type: "NUMBER" }, "number"],
    [{ id: "a", type: "CURRENCY" }, "number"],
    [{ id: "a", type: "EMAIL" }, "email"],
    [{ id: "a", type: "PHONE" }, "phone"],
    [{ id: "a", type: "TEXT", mapping: "lead.phone" }, "phone"],
    [{ id: "a", type: "DATE" }, "date"],
    [{ id: "a", type: "DATETIME" }, "date"],
    [{ id: "a", type: "URL" }, "url"],
    [{ id: "a", type: "SELECT", options: ["A"] }, "select"],
    [{ id: "a", type: "DROPDOWN", options: ["A"] }, "select"],
    [{ id: "a", type: "RADIO", options: ["A"] }, "radio"],
    [{ id: "a", type: "CHECKBOX", options: ["A", "B"] }, "multi"],
    [{ id: "a", type: "MULTI_SELECT", options: ["A"] }, "multi"],
    [{ id: "a", type: "CHECKBOX" }, "boolean"],
    [{ id: "a", type: "BOOLEAN" }, "boolean"],
    [{ id: "a", type: "HIDDEN", mapping: "lead.phone" }, "hidden"],
    [{ id: "a", type: "FORMULA" }, "readonly"],
    [{ id: "a", type: "FILE" }, "file"],
    [{ id: "a" }, "text"],
  ])("%j is %s", (field, kind) => {
    expect(formFieldKind(field as any)).toBe(kind);
  });

  it("reads both option shapes", () => {
    expect(formFieldOptions({ id: "a", options: ["MBA", { value: "type-1", label: "PhD" }, ""] })).toEqual([
      { value: "MBA", label: "MBA" },
      { value: "type-1", label: "PhD" },
    ]);
  });
});

describe("formVisibility (U04: the same answer in the browser and on the server)", () => {
  const chain: FormLayout = {
    fields: [
      { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"] },
      { id: "stream", label: "Stream", type: "SELECT", options: ["Science", "Arts"], logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
      { id: "lab", label: "Lab slot", type: "TEXT", logic: { action: "SHOW", fieldId: "stream", operator: "equals", value: "Science" } },
    ],
  };

  it("shows a field whose condition is met", () => {
    expect([...formVisibility(chain, { level: "UG", stream: "Science" }).fieldIds]).toEqual(["level", "stream", "lab"]);
  });

  it("ignores a hidden field's leftover answer: hiding Stream also hides Lab slot", () => {
    // The browser still holds stream = Science from before Level changed to PG.
    expect([...formVisibility(chain, { level: "PG", stream: "Science" }).fieldIds]).toEqual(["level"]);
  });

  it("ignores answers for ids that aren't fields on the form (old drafts)", () => {
    const layout: FormLayout = { fields: [{ id: "a", type: "TEXT", logic: { action: "SHOW", fieldId: "gone", operator: "equals", value: "x" } }] };
    expect(formVisibility(layout, { gone: "x" }).fieldIds.size).toBe(0);
  });

  it("hides fields in a hidden section or tab, and a tab with nothing to show", () => {
    const layout: FormLayout = {
      tabs: [{ id: "t1" }, { id: "t2", logic: { action: "SHOW", fieldId: "q1", operator: "equals", value: "yes" } }],
      sections: [{ id: "s1", tabId: "t1" }, { id: "s2", tabId: "t2" }, { id: "s3", tabId: "t1", logic: { action: "HIDE", fieldId: "q1", operator: "equals", value: "yes" } }],
      fields: [
        { id: "q1", tabId: "t1", sectionId: "s1", type: "TEXT" },
        { id: "q2", tabId: "t2", sectionId: "s2", type: "TEXT" },
        { id: "q3", tabId: "t1", sectionId: "s3", type: "TEXT" },
      ],
    };
    const no = formVisibility(layout, { q1: "no" });
    expect([...no.fieldIds]).toEqual(["q1", "q3"]);
    expect([...no.tabIds]).toEqual(["t1"]);
    const yes = formVisibility(layout, { q1: "yes" });
    expect([...yes.fieldIds]).toEqual(["q1", "q2"]);
    expect([...yes.sectionIds]).toEqual(["s1", "s2"]);
  });

  it("shows an opportunity field tagged with a type only when that type is chosen", () => {
    const layout: FormLayout = {
      fields: [
        { id: "type", mapping: "opportunity.opportunityTypeId", type: "SELECT", options: [{ value: "t-mba", label: "MBA" }, { value: "t-phd", label: "PhD" }] },
        { id: "gmat", sourceModule: "opportunity", opportunityTypeId: "t-mba", type: "NUMBER" },
      ],
    };
    expect(formVisibility(layout, { type: "t-phd" }).fieldIds.has("gmat")).toBe(false);
    expect(formVisibility(layout, { type: "t-mba" }).fieldIds.has("gmat")).toBe(true);
  });
});

describe("checkFormValues (U04)", () => {
  const layout: FormLayout = {
    fields: [
      { id: "name", label: "Name", type: "TEXT", mapping: "lead.name", required: true, validation: { max: 20 } },
      { id: "email", label: "Email", type: "EMAIL", mapping: "lead.email", required: true },
      { id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" },
      { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"], mapping: "lead.level" },
      { id: "college", label: "College", type: "TEXT", mapping: "lead.college", required: true, logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
      { id: "course", label: "Course", type: "SELECT", options: [{ value: "c-mba", label: "MBA" }], mapping: "opportunity.title", sourceModule: "opportunity" },
      { id: "subjects", label: "Subjects", type: "CHECKBOX", options: ["Maths", "Physics"], mapping: "lead.subjects" },
      { id: "marks", label: "Marks", type: "NUMBER", mapping: "lead.marks", validation: { min: 0, max: 100 } },
      { id: "dob", label: "Date of birth", type: "DATE", mapping: "lead.dob" },
      { id: "site", label: "Website", type: "URL", mapping: "lead.site" },
      { id: "consent", label: "I agree", type: "CHECKBOX", required: true, mapping: "lead.consent" },
      { id: "cv", label: "CV", type: "FILE", required: true, mapping: "lead.cv" },
    ],
  };
  const good = { name: "Asha", email: " asha@example.com ", phone: "+91 98765 43210", level: "PG", consent: true };

  it("accepts good answers and cleans them the way the server stores them", () => {
    const result = checkFormValues(layout, { ...good, course: "c-mba", subjects: ["Maths"], marks: "88", dob: "2008-04-01", site: "https://asha.example" });
    expect(result.ok).toBe(true);
    expect(result.fieldErrors).toEqual({});
    expect(result.answers).toEqual({
      "lead.name": "Asha",
      "lead.email": "asha@example.com",
      "lead.phone": "+91-9876543210",
      "lead.level": "PG",
      "opportunity.title": "c-mba",
      "lead.subjects": ["Maths"],
      "lead.marks": 88,
      "lead.dob": "2008-04-01",
      "lead.site": "https://asha.example",
      "lead.consent": true,
    });
  });

  it("requires visible required questions (a FILE question is never required: hosted forms can't take files)", () => {
    const result = checkFormValues(layout, { level: "UG" });
    expect(result.ok).toBe(false);
    expect(result.fieldErrors).toEqual({
      name: "Enter Name.",
      email: "Enter Email.",
      college: "Enter College.",
      consent: 'Tick "I agree" to continue.',
    });
  });

  it("a question hidden by a condition is not required and its answer is dropped", () => {
    const result = checkFormValues(layout, { ...good, college: "Left over" });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.answers)).not.toContain("Left over");
  });

  it.each([
    [{ email: "asha@" }, "email", "Enter a valid email address, like name@example.com."],
    [{ phone: "12ab" }, "phone", PHONE_ERROR],
    [{ level: "Diploma" }, "level", "Choose one of the options."],
    [{ course: "MBA" }, "course", "Choose one of the options."],
    [{ subjects: ["Maths", "Chemistry"] }, "subjects", "Choose from the options shown."],
    [{ marks: "eighty" }, "marks", "Enter a number."],
    [{ marks: "101" }, "marks", "Enter 100 or less."],
    [{ dob: "next tuesday" }, "dob", "Enter a date."],
    [{ site: "javascript:alert(1)" }, "site", "Enter a full web address, like https://example.com."],
    [{ name: "A".repeat(21) }, "name", "Use 20 characters or fewer."],
    [{ name: { first: "A" } }, "name", "Enter text here."],
  ])("refuses %j", (change, fieldId, message) => {
    const result = checkFormValues(layout, { ...good, ...change });
    expect(result.ok).toBe(false);
    expect(result.fieldErrors).toEqual({ [fieldId]: message });
  });

  it("drops answers to unknown keys and to FILE questions", () => {
    const result = checkFormValues(layout, { ...good, status: "WON", cv: "C:/fake.pdf" } as any);
    expect(result.ok).toBe(true);
    expect(Object.keys(result.answers)).not.toContain("status");
    expect(Object.keys(result.answers)).not.toContain("lead.cv");
  });

  it("caps text at the kind's limit even without a builder Max", () => {
    const result = checkFormValues({ fields: [{ id: "t", label: "Note", type: "TEXT" }] }, { t: "x".repeat(501) });
    expect(result.fieldErrors).toEqual({ t: "Use 500 characters or fewer." });
  });
});

describe("checkFormSubmission (payload keyed the way the browser sends it)", () => {
  it("reads answers by mapping, then label, then id", () => {
    const fields = [
      { id: "f1", label: "Email", mapping: "lead.email", type: "EMAIL" },
      { id: "f2", label: "City", type: "TEXT" },
      { id: "f3", type: "TEXT" },
    ];
    expect(formAnswersByFieldId(fields, { "lead.email": "a@b.in", City: "Pune", f3: "x", other: "y" })).toEqual({ f1: "a@b.in", f2: "Pune", f3: "x" });
    expect(checkFormSubmission({ fields }, { "lead.email": "a@b.in", City: "Pune" }).answers).toEqual({ "lead.email": "a@b.in", City: "Pune" });
  });

  it("FormValidationError carries the messages; describeFormErrors names the questions", () => {
    const error = new FormValidationError({ f1: "Enter Email." });
    expect(error.message).toBe("FORM_VALIDATION");
    expect(error.fieldErrors).toEqual({ f1: "Enter Email." });
    expect(describeFormErrors([{ id: "f1", label: "Email" }], error.fieldErrors)).toBe("Email: Enter Email.");
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/form-schema.test.ts`
  Expected: FAIL — `Cannot find module '@/lib/forms/form-schema'`.

- [ ] **Step 3: Implementation** — create `src/lib/forms/form-schema.ts`:

```ts
// U04 (owner decision, 2026-12-03): the rules of a published form, in one place. The public
// renderer, the in-CRM contextual panel and the server (public submit and signed-in fills, in
// lib/repositories/forms-postgres.ts) all call these functions, so what the browser shows, hides,
// requires and accepts is exactly what the server enforces. No server imports: this file runs in
// the browser too.
import { matchesLogicRule, type LogicRule } from "@/lib/forms/visibility";
import { DEFAULT_PHONE_COUNTRY, PHONE_ERROR, phoneForStorage, type CountryCode } from "@/lib/phone";

export type FormFieldKind =
  | "text" | "textarea" | "number" | "email" | "phone" | "date" | "url"
  | "select" | "radio" | "multi" | "boolean" | "hidden" | "readonly" | "file";

export type FormOption = string | { value?: unknown; label?: unknown };

export type FormFieldLike = {
  id: string;
  label?: string;
  type?: string;
  mapping?: string;
  key?: string;
  mappingKey?: string;
  required?: boolean;
  options?: FormOption[];
  tabId?: string;
  sectionId?: string;
  sourceModule?: string;
  opportunityTypeId?: string;
  logic?: LogicRule | null;
  validation?: { min?: number | null; max?: number | null; pattern?: string | null } | null;
  [key: string]: unknown;
};

export type FormLayout = {
  fields: FormFieldLike[];
  tabs?: Array<{ id: string; logic?: LogicRule | null; [key: string]: unknown }> | null;
  sections?: Array<{ id: string; tabId?: string; logic?: LogicRule | null; [key: string]: unknown }> | null;
};

export type FormCheck = {
  ok: boolean;
  // Field id -> what to fix, written for the visitor.
  fieldErrors: Record<string, string>;
  // The cleaned answers, keyed the way the browser sends them (mapping, else label, else id).
  answers: Record<string, unknown>;
  // The same answers keyed by field id.
  values: Record<string, unknown>;
};

export const OPPORTUNITY_TYPE_MAPPING = "opportunity.opportunityTypeId";

// The longest answer accepted, by kind (characters). A field's own "Max" in the builder can only
// lower it (for a number, Min/Max are the allowed range instead).
export const FORM_ANSWER_MAX_LENGTH: Record<FormFieldKind, number> = {
  text: 500, textarea: 5000, email: 254, url: 2048, phone: 80, hidden: 1000, readonly: 1000,
  number: 50, date: 40, select: 500, radio: 500, multi: 500, boolean: 10, file: 0,
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

// The lead's phone is always checked and stored the CRM's way (the shared phone validator),
// whatever input type the builder gave the field.
export function isPhoneAnswer(field: FormFieldLike) {
  return String(field.type ?? "").toUpperCase() === "PHONE" || field.mapping === "lead.phone" || field.key === "phone" || field.mappingKey === "lead.phone";
}

// Same for the lead's email: it is how a returning person is recognised (A8-4).
export function isEmailAnswer(field: FormFieldLike) {
  return String(field.type ?? "").toUpperCase() === "EMAIL" || field.mapping === "lead.email";
}

export function formFieldOptions(field: FormFieldLike): Array<{ value: string; label: string }> {
  if (!Array.isArray(field.options)) return [];
  return field.options
    .map((option) =>
      typeof option === "string"
        ? { value: option, label: option }
        : { value: String(option?.value ?? ""), label: String(option?.label ?? option?.value ?? "") },
    )
    .filter((option) => option.value !== "");
}

// What input a field is. The renderer draws by this, and the server checks by it.
export function formFieldKind(field: FormFieldLike): FormFieldKind {
  const type = String(field.type ?? "").toUpperCase();
  if (type === "HIDDEN") return "hidden";
  if (type === "FORMULA") return "readonly";
  if (type === "FILE") return "file";
  if (isPhoneAnswer(field)) return "phone";
  switch (type) {
    case "TEXTAREA": case "LONG_TEXT": return "textarea";
    case "NUMBER": case "CURRENCY": case "PERCENT": case "DECIMAL": return "number";
    case "EMAIL": return "email";
    case "DATE": case "DATETIME": return "date";
    case "URL": return "url";
    case "SELECT": case "DROPDOWN": case "PICKLIST": return "select";
    case "RADIO": return "radio";
    case "MULTI_SELECT": case "MULTISELECT": return "multi";
    case "CHECKBOX": return formFieldOptions(field).length ? "multi" : "boolean";
    case "BOOLEAN": return "boolean";
    default: return "text";
  }
}

type LayoutParts = {
  fields: FormFieldLike[];
  tabs: Array<{ id: string; logic?: LogicRule | null }>;
  sections: Array<{ id: string; tabId?: string; logic?: LogicRule | null }>;
};

function layoutParts(layout: FormLayout): LayoutParts {
  const fields = Array.isArray(layout.fields) ? layout.fields.filter((field) => field && typeof field.id === "string") : [];
  const tabs = layout.tabs?.length ? layout.tabs : [{ id: "tab_1" }];
  const sections = layout.sections?.length ? layout.sections : [{ id: "section_1", tabId: tabs[0].id }];
  return { fields, tabs, sections };
}

function onlyFor(values: Record<string, unknown>, ids: Set<string>) {
  const out: Record<string, unknown> = {};
  for (const id of ids) if (Object.prototype.hasOwnProperty.call(values, id)) out[id] = values[id];
  return out;
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((item) => b.has(item));

type Visibility = { fieldIds: Set<string>; sectionIds: Set<string>; tabIds: Set<string> };

// One pass, exactly the rules the public renderer has always used: a field needs its own
// condition (and, for an opportunity field tagged with a type, that type chosen); a section needs
// its condition and at least one such field; a tab needs its condition and a visible section; a
// field also needs its tab and section visible.
function visibilityOnce(parts: LayoutParts, values: Record<string, unknown>): Visibility {
  const { fields, tabs, sections } = parts;
  const selector = fields.find((field) => field.mapping === OPPORTUNITY_TYPE_MAPPING);
  const selectedType = selector ? values[selector.id] : undefined;
  const selfVisible = (field: FormFieldLike) => {
    if (field.sourceModule === "opportunity" && field.opportunityTypeId && field.opportunityTypeId !== selectedType) return false;
    return matchesLogicRule(values as Record<string, any>, field.logic);
  };
  const tabOf = (field: FormFieldLike) => field.tabId || tabs[0]?.id;
  const sectionOf = (field: FormFieldLike) => field.sectionId || sections.find((section) => section.tabId === tabOf(field))?.id;
  const sectionIds = new Set(
    sections
      .filter((section) => matchesLogicRule(values as Record<string, any>, section.logic) && fields.some((field) => selfVisible(field) && sectionOf(field) === section.id))
      .map((section) => section.id),
  );
  const tabIds = new Set(
    tabs
      .filter((tab) => matchesLogicRule(values as Record<string, any>, tab.logic) && sections.some((section) => section.tabId === tab.id && sectionIds.has(section.id)))
      .map((tab) => tab.id),
  );
  const fieldIds = new Set(
    fields
      .filter((field) => {
        if (!selfVisible(field)) return false;
        const tabId = tabOf(field);
        if (tabId !== undefined && !tabIds.has(tabId)) return false;
        const sectionId = sectionOf(field);
        if (sectionId !== undefined && !sectionIds.has(sectionId)) return false;
        return true;
      })
      .map((field) => field.id),
  );
  return { fieldIds, sectionIds, tabIds };
}

// Which fields, sections and tabs are shown for these answers (keyed by field id).
// A hidden field's answer doesn't count: a condition that depends on it sees it as unanswered.
// So the pass is repeated with only the shown fields' answers until nothing changes. Why browser
// and server agree: the browser ends at a set V with V = shown(answers to V). It sends exactly the
// answers to V; on the server the first pass uses those answers and so returns V again, and stops.
export function formVisibility(layout: FormLayout, valuesById: Record<string, unknown>): Visibility {
  const parts = layoutParts(layout);
  let shown = new Set(parts.fields.map((field) => field.id));
  // Only answers to fields on this form (an old draft can hold answers to deleted fields).
  const values = onlyFor(valuesById ?? {}, shown);
  let result = visibilityOnce(parts, values);
  for (let round = 0; round <= parts.fields.length; round++) {
    if (sameSet(result.fieldIds, shown)) return result;
    shown = result.fieldIds;
    result = visibilityOnce(parts, onlyFor(values, shown));
  }
  // Only a form whose conditions contradict each other gets here; use the last pass.
  return result;
}

// A payload keyed the way the browser sends it (the field's mapping, else its label, else its id)
// turned into answers keyed by field id. Keys that aren't a field are left out.
export function formAnswersByFieldId(fields: FormFieldLike[], payload: Record<string, unknown>) {
  const values: Record<string, unknown> = {};
  for (const field of Array.isArray(fields) ? fields : []) {
    for (const key of [field.mapping, field.label, field.id]) {
      if (key && Object.prototype.hasOwnProperty.call(payload ?? {}, key) && payload[key] !== undefined) {
        values[field.id] = payload[key];
        break;
      }
    }
  }
  return values;
}

const finite = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number.isFinite(Number(value)) ? Number(value) : null);

function isWebAddress(text: string) {
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && !!url.hostname;
  } catch {
    return false;
  }
}

function requiredMessage(field: FormFieldLike, kind: FormFieldKind) {
  const label = field.label || "an answer";
  if (kind === "boolean") return `Tick "${label}" to continue.`;
  if (kind === "select" || kind === "radio" || kind === "multi") return `Choose ${label}.`;
  return `Enter ${label}.`;
}

type Cleaned = { value: unknown; error?: undefined } | { error: string; value?: undefined };

function cleanAnswer(field: FormFieldLike, kind: FormFieldKind, raw: unknown, phoneCountry: CountryCode): Cleaned {
  if (isPhoneAnswer(field)) {
    // The shared phone validator (lib/phone.ts) -- the same one the server's lead writes use.
    if (typeof raw !== "string") return { error: PHONE_ERROR };
    try {
      return { value: phoneForStorage(raw, phoneCountry) };
    } catch {
      return { error: PHONE_ERROR };
    }
  }
  if (kind === "select" || kind === "radio") {
    const value = typeof raw === "string" || typeof raw === "number" ? String(raw) : null;
    return value !== null && formFieldOptions(field).some((option) => option.value === value) ? { value } : { error: "Choose one of the options." };
  }
  if (kind === "multi") {
    const allowed = new Set(formFieldOptions(field).map((option) => option.value));
    const list = (Array.isArray(raw) ? raw : [raw]).map((item) => (typeof item === "string" || typeof item === "number" ? String(item) : "\u0000"));
    const values = [...new Set(list)];
    return values.every((value) => allowed.has(value)) ? { value: values } : { error: "Choose from the options shown." };
  }
  if (kind === "boolean") {
    if (raw === true || raw === "true" || raw === "on" || raw === 1 || raw === "1") return { value: true };
    if (raw === false || raw === "false" || raw === 0 || raw === "0") return { value: false };
    return { error: "Tick the box or leave it empty." };
  }
  if (kind === "number") {
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    const number = text && text.length <= FORM_ANSWER_MAX_LENGTH.number ? Number(text) : Number.NaN;
    if (!Number.isFinite(number)) return { error: "Enter a number." };
    const min = finite(field.validation?.min);
    const max = finite(field.validation?.max);
    if (min !== null && number < min) return { error: `Enter ${min} or more.` };
    if (max !== null && number > max) return { error: `Enter ${max} or less.` };
    return { value: number };
  }
  if (typeof raw !== "string" && typeof raw !== "number") return { error: "Enter text here." };
  const text = String(raw).trim();
  const ownMax = finite(field.validation?.max);
  const ownMin = finite(field.validation?.min);
  const max = ownMax !== null && ownMax > 0 ? Math.min(ownMax, FORM_ANSWER_MAX_LENGTH[kind]) : FORM_ANSWER_MAX_LENGTH[kind];
  if (text.length > max) return { error: `Use ${max} characters or fewer.` };
  if (ownMin !== null && ownMin > 0 && text.length < ownMin) return { error: `Use at least ${ownMin} characters.` };
  if (isEmailAnswer(field) && !EMAIL_PATTERN.test(text)) return { error: "Enter a valid email address, like name@example.com." };
  if (kind === "date" && !(DATE_PATTERN.test(text) && !Number.isNaN(Date.parse(text)))) return { error: "Enter a date." };
  if (kind === "url" && !isWebAddress(text)) return { error: "Enter a full web address, like https://example.com." };
  return { value: text };
}

const isEmpty = (value: unknown) =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);

// Checks answers keyed by field id against the form's rules. Only the fields shown for these
// answers count: a hidden one is never required and its answer is dropped. A FILE question is
// never required and never saved (hosted forms can't take files yet). Unknown keys are dropped.
export function checkFormValues(layout: FormLayout, valuesById: Record<string, unknown>, options: { phoneCountry?: CountryCode } = {}): FormCheck {
  const phoneCountry = options.phoneCountry ?? DEFAULT_PHONE_COUNTRY;
  const { fieldIds } = formVisibility(layout, valuesById);
  const fieldErrors: Record<string, string> = {};
  const answers: Record<string, unknown> = {};
  const values: Record<string, unknown> = {};
  for (const field of layoutParts(layout).fields) {
    if (!fieldIds.has(field.id)) continue;
    const kind = formFieldKind(field);
    if (kind === "file") continue;
    const raw = valuesById?.[field.id];
    // An unticked required box ("I agree") counts as unanswered; an unticked optional one is an answer.
    if (isEmpty(raw) || (raw === false && field.required)) {
      if (field.required && kind !== "readonly") fieldErrors[field.id] = requiredMessage(field, kind);
      continue;
    }
    const cleaned = cleanAnswer(field, kind, raw, phoneCountry);
    if (cleaned.error !== undefined) {
      fieldErrors[field.id] = cleaned.error;
      continue;
    }
    values[field.id] = cleaned.value;
    answers[field.mapping || field.label || field.id] = cleaned.value;
  }
  return { ok: Object.keys(fieldErrors).length === 0, fieldErrors, answers, values };
}

// The same check for a payload keyed the way the browser sends it.
export function checkFormSubmission(layout: FormLayout, payload: Record<string, unknown>, options: { phoneCountry?: CountryCode } = {}): FormCheck {
  return checkFormValues(layout, formAnswersByFieldId(layout.fields, payload ?? {}), options);
}

// Thrown by the server when answers break the published form's rules. Routes turn it into a 400
// carrying `fieldErrors` (lib/server/http.ts serverError), which the renderer shows by each question.
export class FormValidationError extends Error {
  readonly fieldErrors: Record<string, string>;
  constructor(fieldErrors: Record<string, string>) {
    super("FORM_VALIDATION");
    this.name = "FormValidationError";
    this.fieldErrors = fieldErrors;
  }
}

// "Email: Enter Email.; Phone: …" -- for places that can only show one message (a toast).
export function describeFormErrors(fields: FormFieldLike[], fieldErrors: Record<string, string>) {
  return Object.entries(fieldErrors ?? {})
    .map(([id, message]) => `${fields.find((field) => field.id === id)?.label || "A question"}: ${message}`)
    .join("; ");
}
```

- [ ] **Step 4: Run it, expected pass**
  `npx vitest run tests/form-schema.test.ts` → all pass.
  If the phone case fails because `+91 98765 43210` is stored differently, read `phoneForStorage` in `src/lib/phone.ts` (DASHED format `+<code>-<national>`) and fix the **test's** expected value to what the shared validator returns; never change the validator.

- [ ] **Step 5: Verify**
  - `npx vitest run tests/form-schema.test.ts tests/form-answers.test.ts` → pass (A2-5's module is untouched).
  - `npx tsc --noEmit -p .` → no errors. `npm run lint:crm` → clean.
  - `/usr/bin/grep -n "from \"@/lib/server\|from \"@/lib/db\|from \"@/lib/repositories" src/lib/forms/form-schema.ts` → no output (the module stays browser-safe).

---
### Task A8-2: The server enforces the published form's rules before any write  (fixes: U04 — part 2)

**Why:** Anyone can post to `/api/public/forms/<id>/submit` and skip required questions, answer hidden ones, send an option that isn't on the form or a 50 kB "name". After this task both write paths (A2-5's public `submitPublicForm` and A2-6's signed-in `submitContextualForm`) run A8-1's check **before** the transaction starts, and only the cleaned answers (plus UTM tags) reach `writeFormSubmission`. A failure is a 400 whose body carries a message per field, which A8-3 shows by each question. The phone is cleaned by the shared phone validator inside the check, which also restores the phone normalisation that A2-5's rewrite of the write path would otherwise drop (see Risks). A2-9's public view as written drops `config.defaultPhoneCountry`, which the phone input needs; this task puts it back.

**Files:**
- Modify `src/lib/repositories/forms-postgres.ts`:
  - imports;
  - add `validatedFormAnswers` just above `writeFormSubmission` (A2-5);
  - `submitPublicForm` (the A2-10 version): one line after `const opportunityModuleEnabled = …`, and `payload` → `payload: answers` in its `writeFormSubmission({…})` call;
  - `submitContextualForm` (A2-6): the same two changes;
  - `publicFormView` / `getPublicForm` (A2-9): carry `defaultPhoneCountry`.
- Modify `src/lib/server/http.ts` (`serverError`, next to the `PhoneValidationError` line).
- Tests: append to `tests/forms-public-submit.test.ts` (A2-3's file) and `tests/forms-postgres.test.ts`; create `tests/form-validation-response.test.ts`.

**Interfaces:**
- Consumes: `checkFormSubmission`, `FormValidationError`, `FormLayout` (A8-1); `writeFormSubmission`, `submitPublicForm`, `submitContextualForm` (A2-5, A2-6, A2-10); `publicFormView`, `getPublicForm` (A2-9); `getTenantPhoneCountry` (`src/lib/server/phone.ts`, already imported by forms-postgres).
- Produces: internal `validatedFormAnswers(form, payload, tenantId, opportunityModuleEnabled): Promise<Record<string, unknown>>`. HTTP: `FormValidationError` → 400 `{ code: "USER_MESSAGE", message: "Some answers need fixing.", fieldErrors: { [fieldId]: message } }` from every route that ends in `serverError` (the public submit route and `POST /api/form-fills` both do). `PublicFormView.config.defaultPhoneCountry: string`.

- [ ] **Step 1: Write the failing tests**

Append to `tests/forms-public-submit.test.ts` (it already has `db`, `events`, `mocks`, `FORM`, `routeDb` from A2-3):

```ts
describe("the published form's rules are enforced on the server (U04)", () => {
  const RULES_FORM = {
    ...FORM,
    fields: [
      { id: "name", label: "Name", type: "TEXT", mapping: "lead.name", required: true },
      { id: "email", label: "Email", type: "EMAIL", mapping: "lead.email", required: true },
      { id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" },
      { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"], mapping: "lead.level" },
      { id: "college", label: "College", type: "TEXT", mapping: "lead.college", required: true, logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
      { id: "course", label: "Course", type: "SELECT", options: ["MBA", "MCA"], mapping: "opportunity.title", sourceModule: "opportunity" },
    ],
  };
  const good = { "lead.name": "Asha", "lead.email": "asha@example.com", "lead.level": "PG" };
  const allValuesText = () =>
    [...db.query.mock.calls, ...db.queryOne.mock.calls, ...db.execute.mock.calls]
      .flatMap((call) => (Array.isArray(call[1]) ? call[1] : []))
      .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join("\n");
  const failureOf = async (promise: Promise<unknown>) => promise.then(() => null, (error) => error);

  it("refuses a missing required answer, with a message for that question, before anything is written", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const { FormValidationError } = await import("@/lib/forms/form-schema");
    const error: any = await failureOf(submitPublicForm("form-1", { "lead.name": "Asha" }));
    expect(error).toBeInstanceOf(FormValidationError);
    expect(error.fieldErrors).toEqual({ email: "Enter Email." });
    expect(events).not.toContain("begin");
  });

  it("a question hidden by a condition isn't required, and an answer sent for it is not saved", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", { ...good, "lead.college": "Hidden college" });
    expect(result.leadId).toBe("lead-1");
    expect(allValuesText()).not.toContain("Hidden college");
  });

  it("the same question is required once its condition shows it", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const error: any = await failureOf(submitPublicForm("form-1", { ...good, "lead.level": "UG" }));
    expect(error.fieldErrors).toEqual({ college: "Enter College." });
  });

  it("refuses an option that isn't on the form, a bad email and a bad phone", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const { PHONE_ERROR } = await import("@/lib/phone");
    const error: any = await failureOf(submitPublicForm("form-1", { ...good, "lead.email": "asha@", "lead.phone": "12ab", "opportunity.title": "PhD" }));
    expect(error.fieldErrors).toEqual({ email: "Enter a valid email address, like name@example.com.", phone: PHONE_ERROR, course: "Choose one of the options." });
    expect(events).not.toContain("begin");
  });

  it("stores the phone the shared phone validator's way", async () => {
    routeDb({ form: RULES_FORM });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { ...good, "lead.phone": "+91 98765 43210" });
    const leadInsert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Lead"'))!;
    expect(leadInsert[1]).toContain("+91-9876543210");
  });

  it("with Opportunities off, opportunity questions are neither required nor saved (as on the public page)", async () => {
    const entitlements = await import("@/lib/server/entitlements");
    vi.mocked(entitlements.isFeatureEnabledForTenant).mockImplementation(async (_tenantId: unknown, flag: unknown) => flag !== "opportunityEnabled");
    try {
      routeDb({ form: { ...RULES_FORM, fields: RULES_FORM.fields.map((field) => (field.id === "course" ? { ...field, required: true } : field)) } });
      const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
      const result = await submitPublicForm("form-1", { ...good, "opportunity.title": "MBA" });
      expect(result.opportunityId).toBeNull();
      expect(db.queryOne.mock.calls.some((call) => String(call[0]).includes('insert into "Opportunity"'))).toBe(false);
    } finally {
      vi.mocked(entitlements.isFeatureEnabledForTenant).mockImplementation(async () => true);
    }
  });

  it("the signed-in contextual fill is checked the same way", async () => {
    routeDb({ form: { ...FORM, fields: [{ id: "task", label: "Follow-up", type: "TEXT", mapping: "task.title", sourceModule: "task", required: true }, { id: "notes", label: "Notes", type: "TEXT", mapping: "activity.notes", sourceModule: "activity" }] } });
    const { submitContextualForm } = await import("@/lib/repositories/forms-postgres");
    const error: any = await failureOf(submitContextualForm({ id: "rep-9", tenantId: "tenant-1" }, "form-1", { "activity.notes": "Called" }, { leadId: "lead-7", opportunityId: null, activityId: null }));
    expect(error.fieldErrors).toEqual({ task: "Enter Follow-up." });
    expect(events).not.toContain("begin");
  });
});
```

In the same file, A2-5's test **"UPDATE mode fills in a phone the existing lead doesn't have yet"** now gets the phone in the stored format: change its last line to `expect(updates[0][1]).toContain("+91-9999999999");`.

Create `tests/form-validation-response.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { FormValidationError } from "@/lib/forms/form-schema";
import { serverError } from "@/lib/server/http";

describe("form answers that break the form's rules (U04)", () => {
  it("are a 400 the renderer can show question by question", async () => {
    const response = serverError("Failed to submit form", new FormValidationError({ email: "Enter Email." }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "Some answers need fixing.", fieldErrors: { email: "Enter Email." } });
  });
});
```

Append inside the top-level `describe` of `tests/forms-postgres.test.ts`:

```ts
  it("the public form view tells the phone input the workspace's phone country", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "Form" where id')) return { id: "form-1", tenantId: "tenant-1", name: "Admissions", fields: [{ id: "p", label: "Phone", type: "PHONE", mapping: "lead.phone" }], config: {}, isActive: true, deletedAt: null };
      if (text.includes("defaultPhoneCountry")) return { country: "AE" }; // getTenantPhoneCountry's query
      return null;
    });
    queryMock.mockResolvedValue([]);
    const { getPublicForm } = await import("@/lib/repositories/forms-postgres");
    const view: any = await getPublicForm("form-1");
    expect(view.config.defaultPhoneCountry).toBe("AE");
  });
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/forms-public-submit.test.ts tests/form-validation-response.test.ts tests/forms-postgres.test.ts`
  Expected: the U04 cases resolve instead of rejecting (and `Hidden college` appears in the saved values); the UPDATE phone case finds `+919999999999`, not `+91-9999999999`; the response test gets 500; the public view has no `defaultPhoneCountry` (A2-9's `publicFormView` dropped it).

- [ ] **Step 3: Implementation**

(a) `src/lib/repositories/forms-postgres.ts` imports — add:

```ts
import { checkFormSubmission, FormValidationError, type FormLayout } from "@/lib/forms/form-schema";
```
The file already imports `getTenantPhoneCountry` from `@/lib/server/phone`. If `tenantPhoneForStorage` is no longer used after A2-5 (`/usr/bin/grep -n "tenantPhoneForStorage" src/lib/repositories/forms-postgres.ts` shows only the import), remove it from that import.

(b) Just above `async function writeFormSubmission(` add:

```ts
// U04 (owner decision 2026-12-03): what reaches writeFormSubmission is the published form's
// answers, checked with the same rules the browser uses (lib/forms/form-schema.ts): required
// answers present, types and options right, lengths within limits, the phone in the CRM's format.
// A question hidden by a condition -- or by a module that is off, exactly as getPublicForm hides
// it -- is neither required nor saved. UTM tags are kept for attribution; every other key is
// dropped. Runs before the transaction (it reads the workspace's phone country).
async function validatedFormAnswers(
  form: ReturnType<typeof formatFormRecord>,
  payload: Record<string, unknown>,
  tenantId: string,
  opportunityModuleEnabled: boolean,
) {
  const config = (form.config ?? {}) as Record<string, any>;
  const fields = (Array.isArray(config.fields) ? config.fields : []).filter((field: any) => opportunityModuleEnabled || field?.sourceModule !== "opportunity");
  const layout: FormLayout = { fields, tabs: config.tabs, sections: config.sections };
  const checked = checkFormSubmission(layout, payload, { phoneCountry: await getTenantPhoneCountry(tenantId) });
  if (!checked.ok) throw new FormValidationError(checked.fieldErrors);
  const utm = Object.fromEntries(Object.entries(payload).filter(([key, value]) => key.startsWith("utm_") && typeof value === "string"));
  return { ...checked.answers, ...utm };
}
```

(c) `submitPublicForm` (A2-10 version). The honeypot block (A2-10) stays first, on the raw payload, so a bot still gets a normal success. Directly after

```ts
  const opportunityModuleEnabled = await isFeatureEnabledForTenant(tenantId, "opportunityEnabled");
```
add

```ts
  // U04: checked against the published form before anything is written.
  const answers = await validatedFormAnswers(form, payload, tenantId, opportunityModuleEnabled);
```
and in the `writeFormSubmission({ … })` call inside the transaction replace the line `payload,` with `payload: answers,`.

(d) `submitContextualForm` (A2-6): directly after its `const opportunityModuleEnabled = await isFeatureEnabledForTenant(user.tenantId, "opportunityEnabled");` add

```ts
  // U04: the same check as the public form (the panel runs it too, A8-3).
  const answers = await validatedFormAnswers(form, payload, user.tenantId, opportunityModuleEnabled);
```
and in its `writeFormSubmission({ … })` call replace `payload,` with `payload: answers,`.

(e) A2-9's public view: change the signature `function publicFormView(form: ReturnType<typeof formatFormRecord>, fields: unknown[])` to

```ts
function publicFormView(form: ReturnType<typeof formatFormRecord>, fields: unknown[], defaultPhoneCountry: string) {
```
add `defaultPhoneCountry,` as the last key of its `config: { … }`, and in `getPublicForm` change `return publicFormView(formatted, fields);` to

```ts
  // The phone input's default country (the owner's phone work; A8-1's check uses the same one).
  return publicFormView(formatted, fields, await getTenantPhoneCountry(form.tenantId));
```
Remove the old line `formatted.config = { ...formatted.config, defaultPhoneCountry: … }` if A2-9 left it.

(f) `src/lib/server/http.ts`: add `import { FormValidationError } from "@/lib/forms/form-schema";` and, in `serverError`, directly after the `PhoneValidationError` line:

```ts
  // Forms (U04): answers that break the published form's rules. The renderer shows each message
  // beside its question.
  if (error instanceof FormValidationError) return NextResponse.json({ code: "USER_MESSAGE", message: "Some answers need fixing.", fieldErrors: error.fieldErrors }, { status: 400 });
```

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/forms-public-submit.test.ts tests/form-validation-response.test.ts tests/forms-postgres.test.ts tests/form-fills.test.ts tests/form-schema.test.ts` → all pass (A2's earlier cases still pass: their forms have no required fields, and their payload keys are the fields' mappings).

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean.
  - `npx tsx scripts/form-submit-side-effects-smoke.ts` → passes (its answers satisfy its form).
  - `curl -s -X POST localhost:3000/api/public/forms/<id>/submit -H 'content-type: application/json' -d '{}' -w ' %{http_code}'` on a form with a required Email → `{"code":"USER_MESSAGE","message":"Some answers need fixing.","fieldErrors":{"<field id>":"Enter Email."}} 400`.

---

### Task A8-3: The renderer and the contextual panel use the shared rules  (fixes: U04 — part 3)

**Why:** For the server's check (A8-2) never to refuse what the page let through, the page must decide what is shown, required and sent with the same functions. The public renderer also draws each question by A8-1's `formFieldKind`, so custom-field dropdowns, multi-selects, yes/no boxes and web addresses get the right input (an option check on a free-text box would fail people). Server messages appear beside their question (27_UI_DESIGN_STANDARD: persistent field-level errors; answers kept after a failed submit).

**Files:**
- Modify `src/components/forms/public-form-renderer.tsx` (imports; the local `normalizeOptions`; the visibility block from `const opportunityTypeSelector = …` through the `visibleFields` useMemo; `isMissingRequiredValue`; `handleSubmit`; the field-rendering branches).
- Modify `src/components/forms/contextual-forms-panel.tsx` (imports; the `visibleFields` useMemo; the `missing` check in `handleSubmit`; its `catch`).
- Modify `src/components/forms/form-editor.tsx` (one help line under Min/Max; the Pattern box is A8-12's).
- Test: create `tests/form-renderers-share-rules.test.ts`.

**Interfaces:**
- Consumes: `formVisibility`, `checkFormValues`, `checkFormSubmission`, `formFieldKind`, `formFieldOptions`, `describeFormErrors`, `FormLayout` (A8-1); the 400 body from A8-2 (`error.body.fieldErrors`; `apiFetch` already puts the JSON body on `error.body`, `src/lib/api.ts`).
- Produces: nothing new.

- [ ] **Step 1: Write the failing test** — create `tests/form-renderers-share-rules.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFormSubmission, checkFormValues, type FormLayout } from "@/lib/forms/form-schema";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("browser and server use one set of form rules (U04)", () => {
  it("the public renderer works out visibility, checks and payload with the shared module", () => {
    const source = read("src/components/forms/public-form-renderer.tsx");
    expect(source).toContain('from "@/lib/forms/form-schema"');
    expect(source).toMatch(/formVisibility\(/);
    expect(source).toMatch(/checkFormValues\(/);
    expect(source).toMatch(/formFieldKind\(/);
    expect(source).not.toMatch(/isFieldSelfVisible|isMissingRequiredValue|function normalizeOptions|matchesLogicRule\(/);
    // A server refusal is shown question by question.
    expect(source).toContain("body?.fieldErrors");
  });

  it("the contextual panel uses the same visibility and checks", () => {
    const source = read("src/components/forms/contextual-forms-panel.tsx");
    expect(source).toMatch(/formVisibility\(/);
    expect(source).toMatch(/checkFormValues\(/);
    expect(source).not.toContain("matchesLogicRule(");
  });

  it("what the browser sends after its own check passes the server's check unchanged", () => {
    const layout: FormLayout = {
      fields: [
        { id: "level", label: "Level", type: "RADIO", options: ["UG", "PG"], mapping: "lead.level" },
        { id: "stream", label: "Stream", type: "SELECT", options: ["Science"], required: true, logic: { action: "SHOW", fieldId: "level", operator: "equals", value: "UG" } },
        { id: "lab", label: "Lab slot", type: "TEXT", required: true, logic: { action: "SHOW", fieldId: "stream", operator: "equals", value: "Science" } },
        { id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" },
      ],
    };
    // The browser still holds answers typed before Level changed to PG.
    const browser = checkFormValues(layout, { level: "PG", stream: "Science", lab: "", phone: "+91 98765 43210" });
    expect(browser.ok).toBe(true);
    const server = checkFormSubmission(layout, browser.answers);
    expect(server.ok).toBe(true);
    expect(server.answers).toEqual(browser.answers);
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/form-renderers-share-rules.test.ts` → the two source tests fail (no `form-schema` import; `isFieldSelfVisible` still present); the third passes already (it pins A8-1's contract).

- [ ] **Step 3: Implementation**

(a) `src/components/forms/public-form-renderer.tsx`

- Imports: change `import { matchesLogicRule, type LogicRule } from "@/lib/forms/visibility";` to `import { type LogicRule } from "@/lib/forms/visibility";` and add

```tsx
import { checkFormValues, formFieldKind, formFieldOptions, formVisibility, type FormLayout } from "@/lib/forms/form-schema";
```
- Delete the local `function normalizeOptions(…) { … }` and its comment (A8-1's `formFieldOptions` replaces it).
- Replace everything from the comment above `const opportunityTypeSelector = fields.find(…)` through the end of the `visibleFields` useMemo (`}, [fields, formData, visibleTabs, visibleSections, tabs, sections]);`) with:

```tsx
    // U04: what is shown is worked out by the same code the server uses to check the answers
    // (lib/forms/form-schema.ts) -- fields, sections and tabs, conditions and Opportunity Type
    // scoping included. A section or tab with nothing left to show is hidden too.
    const layout = useMemo<FormLayout>(() => ({ fields, tabs, sections }), [fields, tabs, sections]);
    const visibility = useMemo(() => formVisibility(layout, formData), [layout, formData]);
    const visibleSections = sections.filter((section) => visibility.sectionIds.has(section.id));
    const visibleTabs = useMemo(() => tabs.filter((tab) => visibility.tabIds.has(tab.id)), [tabs, visibility]);
    const visibleFields = fields.filter((field) => visibility.fieldIds.has(field.id));
```
- Delete `const isMissingRequiredValue = (value: unknown) => { … };`.
- In `handleSubmit`, replace from the comment `// Check the visible fields only: …` through the line `visibleFields.forEach(f => { … });` (the payload-mapping loop, inclusive) with:

```tsx
        // U04: the same checks the server makes. Answers to hidden questions are left out.
        const checked = checkFormValues(layout, formData, { phoneCountry: phoneCountry(config.defaultPhoneCountry) });
        setErrors(checked.fieldErrors);
        setSubmitError(null);
        const firstInvalid = visibleFields.find((field) => checked.fieldErrors[field.id]);
        if (firstInvalid) {
            focusField(firstInvalid);
            return;
        }

        setSubmitting(true);
        try {
            // Only answers to the questions shown, cleaned as the server cleans them.
            const payload: Record<string, any> = { ...checked.answers };
```
  (The UTM loop, A2-10's honeypot line and `payload._metadata` stay as they are after it.)
- Replace the `catch` of `handleSubmit` with:

```tsx
        } catch (error: any) {
            // A refusal from the server's check (A8-2) is shown by each question, like the page's own.
            const fieldErrors = error?.body?.fieldErrors;
            if (fieldErrors && typeof fieldErrors === "object") {
                setErrors(fieldErrors);
                const first = visibleFields.find((field) => fieldErrors[field.id]);
                if (first) focusField(first);
            }
            setSubmitError(error?.message || "Your answers couldn't be sent. Try again.");
            setSubmitting(false);
        }
```
- Rendering by kind. Change `{sectionFields.map((field) => (` to `{sectionFields.map((field) => { const kind = formFieldKind(field); return (` and its closing `))}` to `); })}`. Then, inside it:
  - both `field.type !== 'HIDDEN'` → `kind !== 'hidden'`; `field.type === 'HIDDEN'` → `kind === 'hidden'`;
  - `field.type === 'TEXTAREA'` → `kind === 'textarea'`;
  - `field.type === 'SELECT'` → `kind === 'select'`, and `normalizeOptions(field.options)` → `formFieldOptions(field)`;
  - `field.type === 'CHECKBOX'` → `(kind === 'multi' || kind === 'boolean')`; inside it `field.options && field.options.length > 0` → `kind === 'multi'`, and `normalizeOptions(field.options)` → `formFieldOptions(field)`;
  - `field.type === 'RADIO'` → `kind === 'radio'`, `normalizeOptions(field.options)` → `formFieldOptions(field)`;
  - `field.type === 'PHONE' || field.key === 'phone' || field.mappingKey === 'lead.phone'` → `kind === 'phone'`;
  - `field.type === 'FILE'` → `kind === 'file'`; `field.type === 'FORMULA'` → `kind === 'readonly'`;
  - the last `<Input … type={…}>` → `type={kind === 'number' ? 'number' : kind === 'email' ? 'email' : kind === 'date' ? 'date' : kind === 'url' ? 'url' : 'text'}`.
- `/usr/bin/grep -n "matchesLogicRule\|normalizeOptions\|field.type ===" src/components/forms/public-form-renderer.tsx` → no output.

(b) `src/components/forms/contextual-forms-panel.tsx`

- Imports: remove `import { matchesLogicRule } from "@/lib/forms/visibility";` and add `import { checkFormValues, describeFormErrors, formVisibility } from "@/lib/forms/form-schema";` (`phoneCountry` is already imported from `@/lib/phone`).
- Replace the whole `visibleFields` useMemo (from `const visibleFields = useMemo(() => {` through `}, [fields, formData, sections, tabs]);`) with:

```tsx
    // U04: the same visibility the public form and the server use (lib/forms/form-schema.ts).
    // This panel shows one flat form, but a field in a hidden section or tab is still hidden.
    const visibleFields = useMemo(() => {
        const shown = formVisibility({ fields, tabs, sections }, formData).fieldIds;
        return fields.filter((field) => shown.has(field.id));
    }, [fields, formData, sections, tabs]);
```
- In `handleSubmit`, replace the `const missing = visibleFields.filter(…)` block and its `if (missing.length > 0) { … }` with:

```tsx
        // U04: the checks the server makes for this fill (POST /api/form-fills).
        const checked = checkFormValues({ fields, tabs, sections }, formData, { phoneCountry: phoneCountry(defaultPhoneCountry) });
        if (!checked.ok) {
            toast.error(`Please fix: ${describeFormErrors(fields, checked.fieldErrors)}`);
            return;
        }
```
- In its `catch`, replace `toast.error(error.message || "Failed to save");` with:

```tsx
            const fieldErrors = error?.body?.fieldErrors;
            toast.error(fieldErrors ? `Please fix: ${describeFormErrors(fields, fieldErrors)}` : error.message || "Failed to save");
```
- If `isMissing` is now unused, delete it (lint reports it).

(c) `src/components/forms/form-editor.tsx` — under the Min/Max row of the field inspector's "Validation" section add:

```tsx
                                        <p className="mt-1.5 text-xs text-muted-foreground">For a number: the lowest and highest value accepted. For text: the fewest and most characters.</p>
```

> **Amended after owner A8 decision 1:** Pattern is **enforced**, not hidden. Leave the Pattern box where it is in this task; Task A8-12 adds the safe-pattern checks, the help text and the optional error-message box.

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/form-renderers-share-rules.test.ts tests/form-schema.test.ts tests/form-fills.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean.
  - Manual (dev server), on a published form with: a required Email; a Radio "Level" (UG/PG) and a required "College" shown only for UG; a custom-field Dropdown; a Phone:
    1. Choose UG, type a college, switch to PG → College disappears; submit → succeeds; the submission (Forms → Submissions) has no College.
    2. Leave Email empty → "Enter Email." under Email, focus moves there, the summary at the top lists it.
    3. The custom-field dropdown is a real dropdown (it was a text box).
    4. In DevTools, re-send the request with Email removed (Network → Copy as fetch) → 400; reload and submit via the page → the message appears under Email.
  - On a lead page, open a contextual form with a required task question; leave it empty → toast "Please fix: <question>: Enter <question>."; fill it → saved.

---
### Task A8-4: Duplicate handling does what the builder says  (fixes: U05)

**Why:** Today a form finds an existing lead by exact email and then: "Always Create New Lead" attaches to it instead of creating one; "Skip" does the same as Create; every submission is saved as not-a-duplicate, so the form's Duplicates figure is always 0. Owner decision (2026-12-03):
- **Create:** always create a new lead, even when the person is already a lead; the submission is marked as a duplicate (`isDuplicate`, `duplicateLeadId`).
- **Update:** A2-5's safe-fields update (owner decision 9); marked as a duplicate.
- **Skip:** skip **lead changes only**: no new lead, no change to the existing one; the submission is saved as a duplicate linked to that lead, noted on its timeline, and the form's opportunity/activity/task are still created, linked to it.
- The builder copy says exactly this; the duplicate figures are true.

> **Amended after owner A8 decision 2:** a returning person is recognised by **the workspace's own duplicate rules** (Settings → Duplicates, table `DuplicateRule`, entity `Lead`, enabled rules), the same rules the `lead_duplicate_rules` trigger (migrations 0116/0117) applies to every lead write, with the same normalisation: text trimmed and lower-cased, phone digits only, every field of a rule present and equal, merged and deleted leads ignored. Admins decide per workspace. The first rule that finds a lead wins (BLOCK rules first, then by id, as the trigger reads them); the oldest matching lead is used.
> - **No enabled rules:** the fallback is the email (trimmed, lower-cased); the phone (shared phone key) only when the submission has no email. Siblings often share a parent's phone, so phone alone must not merge them.
> - **"Create a new lead" and a BLOCK rule:** the trigger would refuse the insert, so the form keeps the existing lead instead (like "Keep the existing lead as it is") and still counts a duplicate; under a WARN rule the new lead is created and carries the trigger's duplicate warning.
> - **"Update the existing lead":** the update runs in a savepoint, so a BLOCK rule refusing it (the update would make the lead a duplicate of a third one) skips the update without losing the submission.
> - The builder's help text says which rules apply.
>
> This replaces the fixed email-then-phone rule of the first draft. Effort +2 h.

> **Amended after owner A8 decision 3:** Skip **and** Update are noted on the timeline (as planned).

Update is noted on the timeline too, because an anonymous visitor changed that lead. The timeline note is an activity of a new CRM-made type "Form submission" (`systemKey` `FORM_SUBMISSION`), created on first use like Call and Page Visit; migration 0157 extends the unique index that keeps one such type per workspace.

**Files:**
- Create `src/lib/lead-identity.ts`.
- Modify `src/lib/repositories/forms-postgres.ts`: imports; add `FORM_DUPLICATE_ACTIONS`, `formDuplicateAction`, `findFormDuplicateLead` above `writeFormSubmission`; in `writeFormSubmission` (A2-5, with A8-2) the existing-lead block and the `FormSubmission` insert; `getFormSubmissionsForTenant` select list.
- Modify `src/lib/repositories/activities-postgres.ts`: `SYSTEM_ACTIVITY_TYPES` (one entry); add `logFormSubmissionOnLead` after `createMessageActivity`.
- Create `migrations/0157_form_submission_activity_type.sql`.
- Modify `src/components/forms/form-editor.tsx` (the "Duplicate Handling" block), `src/components/forms/form-analytics.tsx` (Duplicates card subtitle), `src/components/forms/submissions-table.tsx` (status cell).
- Tests: create `tests/lead-identity.test.ts`, `tests/form-submission-activity.test.ts`; append to `tests/forms-public-submit.test.ts` (and, amended after owner A8 decision 2, let its `routeDb` return duplicate rules).

**Interfaces:**
- Consumes: `writeFormSubmission` (A2-5), `bestEffort(client, label, fn)` (A3-1, `src/lib/db/transaction-safety.ts`; A2-3 already imports it in forms-postgres), `phoneKey` (`src/lib/phone.ts`), `DUPLICATE_FIELDS` (`src/lib/duplicate-rules.ts`), the `DuplicateRule` table and the trigger's normalisation (`crm_duplicate_key` / `crm_duplicate_field_sql`, migrations 0116/0117) with its expression indexes (`Lead_dup_email_idx`, `Lead_dup_phone_idx`, `Lead_dup_name_idx`, `Lead_dup_company_idx`), `ensureSystemActivityType` (activities-postgres), `resolveLeadStatusForWrite`, A8-2's cleaned phone.
- Produces (**amended after owner A8 decision 2**):
  - `@/lib/lead-identity`: `type LeadDuplicateField`; `duplicateFieldValue(field, value): string | null`; `duplicateRuleKey(record, fields): string[] | null` (same result as SQL `crm_duplicate_key`); `duplicateFieldSql(field): string` (same expression as SQL `crm_duplicate_field_sql`, only for the six allowed lead fields); `formLeadIdentity({ email, phone })` (the no-rules fallback);
  - `FORM_DUPLICATE_ACTIONS = ["CREATE", "UPDATE", "SKIP"]`, `formDuplicateAction(value): "CREATE" | "UPDATE" | "SKIP"` (unknown → `CREATE`), internal `findFormDuplicateLead(tenantId, candidate, client): Promise<FormDuplicate | null>` with `type FormDuplicate = { id: string; matchedBy: string; blocking: boolean }` (forms-postgres);
  - `logFormSubmissionOnLead(input: { tenantId; leadId; actorId: string | null; formName: string; action: "UPDATE" | "SKIP"; matchedBy: string }, client?): Promise<string | null>` (activities-postgres);
  - `SystemActivityKey` gains `"FORM_SUBMISSION"`;
  - `getFormSubmissionsForTenant` rows gain `isDuplicate`, `duplicateLeadId`.

- [ ] **Step 1: Write the failing tests**

Create `tests/lead-identity.test.ts` (**amended after owner A8 decision 2**):

```ts
import { describe, expect, it } from "vitest";
import { duplicateFieldSql, duplicateFieldValue, duplicateRuleKey, formLeadIdentity } from "@/lib/lead-identity";

describe("lead identity for forms (U05)", () => {
  it("normalises each rule field exactly like the duplicate-rules trigger (crm_duplicate_key)", () => {
    expect(duplicateFieldValue("email", "  Asha@Example.COM ")).toBe("asha@example.com");
    expect(duplicateFieldValue("name", " Asha  R ")).toBe("asha  r");
    expect(duplicateFieldValue("phone", "+91-9876543210")).toBe("919876543210");
    expect(duplicateFieldValue("company", "")).toBeNull();
    expect(duplicateFieldValue("phone", "--")).toBeNull();
  });

  it("a rule's key needs every one of its fields", () => {
    const record = { email: "A@x.in", name: "Asha", phone: null };
    expect(duplicateRuleKey(record, ["email", "name"])).toEqual(["a@x.in", "asha"]);
    expect(duplicateRuleKey(record, ["email", "phone"])).toBeNull();
  });

  it("builds the trigger's indexed SQL expression, and only for the allowed lead fields", () => {
    expect(duplicateFieldSql("email")).toBe('lower(btrim(t."email"))');
    expect(duplicateFieldSql("phone")).toBe(`regexp_replace(t."phone", '[^0-9]', '', 'g')`);
    expect(() => duplicateFieldSql('email") or true --')).toThrow("DUPLICATE_FIELD_UNSUPPORTED");
  });

  it("the no-rules fallback: email, and the shared phone key only when there is no email", () => {
    expect(formLeadIdentity({ email: "  Asha@Example.COM ", phone: "+91-9876543210" })).toEqual({ emailKey: "asha@example.com", phoneDigits: "919876543210" });
    expect(formLeadIdentity({ email: null, phone: "98765 43210" })).toEqual({ emailKey: null, phoneDigits: "919876543210" });
    expect(formLeadIdentity({ email: " ", phone: "12" })).toEqual({ emailKey: null, phoneDigits: null });
  });
});
```

Create `tests/form-submission-activity.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: db.execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) }));

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  db.queryOne.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('"systemKey" = $2')) return { id: "type-form-submission" };
    if (text.includes('from "ObjectDefinition"')) return { id: "object-activity" };
    if (text.includes('insert into "Activity"')) return { id: "activity-log-1" };
    return null;
  });
});

describe("logFormSubmissionOnLead (U05: a repeat submission on the existing lead's timeline)", () => {
  it("adds a completed 'Form submission' activity to the lead, by the form's actor", async () => {
    const { logFormSubmissionOnLead } = await import("@/lib/repositories/activities-postgres");
    const id = await logFormSubmissionOnLead({ tenantId: "tenant-1", leadId: "lead-7", actorId: "owner-1", formName: "Admissions enquiry", action: "SKIP", matchedBy: "email" });
    expect(id).toBe("activity-log-1");
    const lookup = db.queryOne.mock.calls.find((call) => String(call[0]).includes('"systemKey" = $2'))!;
    expect(lookup[1]).toEqual(["tenant-1", "FORM_SUBMISSION"]);
    const insert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(insert[1]).toEqual(expect.arrayContaining(["tenant-1", "type-form-submission", "lead-7", "owner-1"]));
    expect(insert[1].find((value: unknown) => typeof value === "string" && value.startsWith("Submitted"))).toBe(
      'Submitted the form "Admissions enquiry" again (matched by email). The lead wasn\'t changed: this form keeps existing leads as they are.',
    );
  });

  it("says when a duplicate rule stopped a second lead (amended after owner A8 decision 2)", async () => {
    const { logFormSubmissionOnLead } = await import("@/lib/repositories/activities-postgres");
    await logFormSubmissionOnLead({ tenantId: "tenant-1", leadId: "lead-7", actorId: "owner-1", formName: "Admissions enquiry", action: "CREATE_BLOCKED", matchedBy: 'the duplicate rule "Same email"' });
    const insert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(insert[1].find((value: unknown) => typeof value === "string" && value.startsWith("Submitted"))).toBe(
      'Submitted the form "Admissions enquiry" again (matched by the duplicate rule "Same email"). No second lead was created, because that duplicate rule blocks duplicates; the submission was linked to this lead.',
    );
  });

  it("logs nothing when there is nobody to attribute it to", async () => {
    const { logFormSubmissionOnLead } = await import("@/lib/repositories/activities-postgres");
    await expect(logFormSubmissionOnLead({ tenantId: "tenant-1", leadId: "lead-7", actorId: null, formName: "F", action: "UPDATE", matchedBy: "phone" })).resolves.toBeNull();
    expect(db.queryOne).not.toHaveBeenCalled();
  });
});
```

`tests/forms-public-submit.test.ts` — three edits:
1. Next to the other `vi.mock(…)` lines at the top add:

```ts
const timeline = vi.hoisted(() => ({ logFormSubmissionOnLead: vi.fn() }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ logFormSubmissionOnLead: timeline.logFormSubmissionOnLead }));
```
2. In `routeDb`, the existing-lead lookup changes shape: replace the line
   `if (text.includes('from "Lead" where "tenantId" = $1 and email')) return overrides.existingLead ?? null;`
   with
   `if (text.includes("form-duplicate-match")) return overrides.existingLead ?? null;`
   and (**amended after owner A8 decision 2**) let tests give the workspace's duplicate rules: add `duplicateRules?: unknown[]` to `routeDb`'s `overrides` type, and change its `db.query.mockImplementation` to

```ts
  db.query.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('from "DuplicateRule"')) return overrides.duplicateRules ?? [];
    return text.includes('from "OpportunityType"') ? [{ id: "type-1", stages: [{ id: "stage-1", name: "New" }] }] : [];
  });
```
3. Append:

```ts
describe("duplicate handling does what the builder says (U05)", () => {
  const insertedRow = (table: string) => {
    const call = db.queryOne.mock.calls.find((item) => String(item[0]).includes(`insert into "${table}"`));
    if (!call) return null;
    const columns = String(call[0]).match(/\(([^)]*)\) values/)![1].split(",").map((column) => column.trim().replace(/"/g, ""));
    return Object.fromEntries(columns.map((column, index) => [column, (call[1] as unknown[])[index]]));
  };
  const leadUpdates = () => db.queryOne.mock.calls.filter((call) => String(call[0]).startsWith('update "Lead"'));
  const duplicateLookups = () => db.queryOne.mock.calls.filter((call) => String(call[0]).includes("form-duplicate-match"));
  const formWith = (duplicateAction: string, extraFields: unknown[] = []) => ({
    ...FORM,
    config: { duplicateAction },
    duplicateAction,
    fields: [...FORM.fields, { id: "name", label: "Name", mapping: "lead.name" }, ...extraFields],
  });
  const answers = { "lead.email": " Student@Example.COM ", "lead.name": "Asha R", "opportunity.title": "MBA", "activity.notes": "Asked about fees", "task.title": "Call back" };

  beforeEach(() => {
    timeline.logFormSubmissionOnLead.mockReset().mockResolvedValue("activity-log-1");
  });

  it("no duplicate rules in the workspace: matches by the normalised email", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: null });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", answers);
    expect(duplicateLookups()).toHaveLength(1);
    expect(duplicateLookups()[0][1]).toEqual(["tenant-1", "student@example.com"]);
  });

  it("no duplicate rules and no email: matches by the shared phone key", async () => {
    routeDb({ form: formWith("CREATE", [{ id: "phone", label: "Phone", type: "PHONE", mapping: "lead.phone" }]), existingLead: null });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.name": "Asha", "lead.phone": "98765 43210" });
    expect(duplicateLookups()[0][1]).toEqual(["tenant-1", "919876543210"]);
  });

  // Amended after owner A8 decision 2: the workspace's duplicate rules decide.
  it("uses the workspace's duplicate rules when it has any (Settings → Duplicates)", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: null, duplicateRules: [{ id: "r1", name: "Same email and name", fields: ["email", "name"], action: "WARN" }] });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", answers);
    expect(duplicateLookups()).toHaveLength(1);
    expect(String(duplicateLookups()[0][0])).toContain('lower(btrim(t."email")) = $2 and lower(btrim(t."name")) = $3');
    expect(duplicateLookups()[0][1]).toEqual(["tenant-1", "student@example.com", "asha r"]);
  });

  it("a rule applies only when the submission has all its fields (and then there is no fallback)", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: { id: "lead-existing" }, duplicateRules: [{ id: "r1", name: "Same phone", fields: ["phone"], action: "WARN" }] });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(duplicateLookups()).toHaveLength(0);
    expect(result.leadId).toBe("lead-1");
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: false });
  });

  it("Create under a BLOCK rule keeps the existing lead (the rule forbids a second one) and counts the duplicate", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: { id: "lead-existing" }, duplicateRules: [{ id: "r1", name: "Same email", fields: ["email"], action: "BLOCK" }] });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-existing");
    expect(insertedRow("Lead")).toBeNull();
    expect(leadUpdates()).toHaveLength(0);
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-existing", isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(timeline.logFormSubmissionOnLead).toHaveBeenCalledWith(
      expect.objectContaining({ action: "CREATE_BLOCKED", matchedBy: 'the duplicate rule "Same email"' }),
      fakeClient,
    );
  });

  it("Update: a BLOCK rule refusing the lead update skips that update but keeps the submission", async () => {
    routeDb({ form: formWith("UPDATE"), existingLead: { id: "lead-existing" } });
    const base = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string, values?: unknown[]) =>
      String(sql).startsWith('update "Lead"') ? Promise.reject(new Error("DUPLICATE_RULE_BLOCK: Same name")) : base(sql, values),
    );
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await expect(submitPublicForm("form-1", answers)).resolves.toMatchObject({ leadId: "lead-existing" });
    expect(fakeClient.query.mock.calls.map((call) => String(call[0])).some((sql) => sql.startsWith("rollback to savepoint"))).toBe(true);
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: true });
  });

  it("Create: makes a new lead anyway and marks the submission as a duplicate of the existing one", async () => {
    routeDb({ form: formWith("CREATE"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-1");
    expect(insertedRow("Lead")).not.toBeNull();
    expect(leadUpdates()).toHaveLength(0);
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-1", isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(timeline.logFormSubmissionOnLead).not.toHaveBeenCalled();
  });

  it("Skip: leaves the lead alone, but still creates the form's opportunity, activity and task on it", async () => {
    routeDb({ form: formWith("SKIP"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-existing");
    expect(insertedRow("Lead")).toBeNull();
    expect(leadUpdates()).toHaveLength(0);
    expect(insertedRow("Opportunity")).toMatchObject({ leadId: "lead-existing" });
    expect(insertedRow("Activity")).toMatchObject({ leadId: "lead-existing" });
    expect(insertedRow("Task")).toMatchObject({ leadId: "lead-existing" });
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-existing", isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(timeline.logFormSubmissionOnLead).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-1", leadId: "lead-existing", formName: "Admissions enquiry", action: "SKIP", matchedBy: "email" }),
      fakeClient,
    );
  });

  it("Update: the safe-fields update, marked as a duplicate and noted on the lead", async () => {
    routeDb({ form: formWith("UPDATE"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    const result = await submitPublicForm("form-1", answers);
    expect(result.leadId).toBe("lead-existing");
    expect(leadUpdates()).toHaveLength(1);
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: true, duplicateLeadId: "lead-existing" });
    expect(timeline.logFormSubmissionOnLead).toHaveBeenCalledWith(expect.objectContaining({ action: "UPDATE" }), fakeClient);
  });

  it("a timeline note that fails never loses the submission", async () => {
    timeline.logFormSubmissionOnLead.mockRejectedValue(new Error("activity type insert failed"));
    routeDb({ form: formWith("SKIP"), existingLead: { id: "lead-existing" } });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await expect(submitPublicForm("form-1", answers)).resolves.toMatchObject({ leadId: "lead-existing" });
    expect(insertedRow("FormSubmission")).toMatchObject({ isDuplicate: true });
  });

  it("no match: a new lead, not a duplicate", async () => {
    routeDb({ form: formWith("SKIP"), existingLead: null });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", answers);
    expect(insertedRow("FormSubmission")).toMatchObject({ leadId: "lead-1", isDuplicate: false, duplicateLeadId: null });
  });

  it("the builder and the analytics say what happens", async () => {
    const { readFileSync } = await import("node:fs");
    const editor = readFileSync(`${process.cwd()}/src/components/forms/form-editor.tsx`, "utf8");
    expect(editor).toContain("Keep the existing lead as it is");
    expect(editor).toContain("Settings, Duplicates");
    expect(editor).not.toContain("Always Create New Lead");
    expect(editor).not.toContain("Skip (Don&apos;t Create)");
    const analytics = readFileSync(`${process.cwd()}/src/components/forms/form-analytics.tsx`, "utf8");
    expect(analytics).not.toContain("merged or skipped");
  });
});
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/lead-identity.test.ts tests/form-submission-activity.test.ts tests/forms-public-submit.test.ts`
  Expected: `@/lib/lead-identity` not found; `logFormSubmissionOnLead is not a function`; in the U05 block no `form-duplicate-match` lookup happens (the old exact-email query runs), Create attaches to `lead-existing`, Skip creates a lead, every submission has `isDuplicate: false`; the copy test finds "Always Create New Lead". The A2-5 UPDATE-mode tests also fail until Step 3 (the routeDb matcher now expects the new query).

- [ ] **Step 3: Implementation**

(a) Create `src/lib/lead-identity.ts` (**amended after owner A8 decision 2**):

```ts
import { DUPLICATE_FIELDS } from "@/lib/duplicate-rules";
import { phoneKey } from "@/lib/phone";

// U05 (owner A8 decision 2): a person who is already a lead is recognised by the workspace's
// duplicate rules (Settings, Duplicates). These helpers reproduce, in TypeScript, exactly what the
// lead_duplicate_rules trigger does in SQL (migrations 0116/0117): crm_duplicate_key's
// normalisation (text trimmed and lower-cased; phone digits only; every field of a rule present)
// and crm_duplicate_field_sql's column expressions, which the 0117 expression indexes cover.
// Keep the two in step: a change to the trigger's normalisation must change these too.
export type LeadDuplicateField = (typeof DUPLICATE_FIELDS.Lead)[number];

const LEAD_FIELDS: readonly string[] = DUPLICATE_FIELDS.Lead;

export function duplicateFieldValue(field: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = field === "phone" ? String(value).replace(/[^0-9]/g, "") : String(value).trim().toLowerCase();
  return text === "" ? null : text;
}

// A rule's key for one record, or null when the record lacks one of the rule's fields (the rule
// then doesn't apply, as in the trigger).
export function duplicateRuleKey(record: Record<string, unknown>, fields: readonly string[]): string[] | null {
  const key: string[] = [];
  for (const field of fields) {
    const value = duplicateFieldValue(field, record[field]);
    if (value === null) return null;
    key.push(value);
  }
  return key;
}

// The SQL for one field of lead `t`. Only the six fields a lead rule may use (the DuplicateRule
// table's check constraint); anything else is refused, so a rule can never inject SQL.
export function duplicateFieldSql(field: string): string {
  if (!LEAD_FIELDS.includes(field)) throw new Error("DUPLICATE_FIELD_UNSUPPORTED");
  return field === "phone" ? `regexp_replace(t."phone", '[^0-9]', '', 'g')` : `lower(btrim(t."${field}"))`;
}

// The fallback when the workspace has no enabled lead rule: the email; the shared phone key only
// when there is no email (siblings often share a parent's phone).
export function formLeadIdentity(input: { email?: string | null; phone?: string | null }) {
  const emailKey = typeof input.email === "string" && input.email.trim() ? input.email.trim().toLowerCase() : null;
  const key = typeof input.phone === "string" && input.phone.trim() ? phoneKey(input.phone) : null;
  return { emailKey, phoneDigits: key ? key.replace(/\D/g, "") : null };
}
```

(b) `src/lib/repositories/forms-postgres.ts`
- Import: `import { duplicateFieldSql, duplicateRuleKey, formLeadIdentity } from "@/lib/lead-identity";` and `import { logFormSubmissionOnLead } from "@/lib/repositories/activities-postgres";`.
- Above `async function writeFormSubmission(` add (**amended after owner A8 decision 2**):

```ts
// U05 (owner decision 2026-12-03): what a form does when the person is already a lead.
export const FORM_DUPLICATE_ACTIONS = ["CREATE", "UPDATE", "SKIP"] as const;
export type FormDuplicateAction = (typeof FORM_DUPLICATE_ACTIONS)[number];
export function formDuplicateAction(value: unknown): FormDuplicateAction {
  return FORM_DUPLICATE_ACTIONS.find((action) => action === value) ?? "CREATE";
}

// `matchedBy` is written for people ("email", or `the duplicate rule "Same email"`). `blocking`:
// the matching rule is a BLOCK rule, so the trigger would refuse a second lead.
type FormDuplicate = { id: string; matchedBy: string; blocking: boolean };

// The lead a submission duplicates (owner A8 decision 2). The workspace's enabled lead rules
// (Settings, Duplicates) decide, read and matched exactly as the lead_duplicate_rules trigger does:
// BLOCK rules first, then by id; a rule applies only if the submission has all its fields; merged
// and deleted leads never match; the oldest matching lead wins. With no enabled rule: the email,
// and the phone only when there is no email (a phone still waiting for review never matches).
// Every query uses the expression indexes of migration 0117.
async function findFormDuplicateLead(tenantId: string, candidate: Record<string, unknown>, client: Queryable): Promise<FormDuplicate | null> {
  const rules = await query<{ id: string; name: string; fields: string[]; action: string }>(
    `select id, name, fields, action from "DuplicateRule"
      where "tenantId" = $1 and entity = 'Lead' and enabled
      order by (action = 'BLOCK') desc, id`,
    [tenantId],
    client,
  );
  const oldestMatch = async (conditions: string[], values: unknown[], extra = "") =>
    queryOne<{ id: string }>(
      `select t.id from "Lead" t /* form-duplicate-match */
        where t."tenantId" = $1 and t."mergedIntoId" is null and t."deletedAt" is null and ${conditions.join(" and ")}${extra}
        order by t."createdAt" asc limit 1`,
      [tenantId, ...values],
      client,
    );
  if (rules.length) {
    for (const rule of rules) {
      const key = duplicateRuleKey(candidate, rule.fields);
      if (!key) continue;
      const row = await oldestMatch(rule.fields.map((field, index) => `${duplicateFieldSql(field)} = $${index + 2}`), key);
      if (row?.id) return { id: row.id, matchedBy: `the duplicate rule "${rule.name}"`, blocking: rule.action === "BLOCK" };
    }
    return null;
  }
  const identity = formLeadIdentity({ email: candidate.email as string | null, phone: candidate.phone as string | null });
  if (identity.emailKey) {
    const row = await oldestMatch([`${duplicateFieldSql("email")} = $2`], [identity.emailKey]);
    return row?.id ? { id: row.id, matchedBy: "email", blocking: false } : null;
  }
  if (identity.phoneDigits) {
    const row = await oldestMatch([`${duplicateFieldSql("phone")} = $2`], [identity.phoneDigits], ` and t."phoneReviewReason" is null`);
    return row?.id ? { id: row.id, matchedBy: "phone", blocking: false } : null;
  }
  return null;
}
```
- In `writeFormSubmission`, replace from `let leadId: string | null = link.leadId;` through the end of the `if (mayCreateLead && email) { … }` block (A2-5's exact-email lookup, which sets `matchedByEmail`) with:

```ts
  let leadId: string | null = link.leadId;
  // A fill on an existing opportunity or activity never makes a new lead.
  const mayCreateLead = !link.leadId && !link.opportunityId && !link.activityId;
  // U05 (owner decision 2026-12-03), when the answers match an existing lead:
  //   CREATE -- a new lead anyway; the submission is marked as a duplicate of the existing one.
  //   UPDATE -- the existing lead gets this form's safe fields (A2-5, owner decision 9).
  //   SKIP   -- the existing lead is left exactly as it is; the submission and anything else the
  //             form creates (opportunity, activity, task) are attached to it.
  // UPDATE and SKIP also note the submission on the existing lead's timeline.
  // Amended after owner A8 decision 2: the workspace's duplicate rules decide what "already a
  // lead" means. They see the lead this submission would create -- the same values the
  // lead_duplicate_rules trigger would check on insert (source FORM, the first open status).
  const duplicateAction = formDuplicateAction(form.config?.duplicateAction);
  const newLeadName = text(leadData.name) ?? text(leadData.Name) ?? "Website Lead";
  const newLeadStatus = mayCreateLead ? await resolveLeadStatusForWrite(tenantId, null, null, client) : null;
  const duplicate = mayCreateLead
    ? await findFormDuplicateLead(tenantId, { name: newLeadName, email, phone, company: text(leadData.company), source: "FORM", status: newLeadStatus }, client)
    : null;
  // "Create a new lead" can't create one that a BLOCK rule forbids (the trigger would refuse the
  // insert and lose the enquiry): the existing lead is kept instead, as with Skip.
  const createBlocked = duplicateAction === "CREATE" && duplicate?.blocking === true;
  if (duplicate && (duplicateAction !== "CREATE" || createBlocked)) leadId = duplicate.id;
```
  Keep the `const email = …` / `const phone = …` lines above it (after A8-2 the phone is already in the stored format). In the create branch's `insertReturning("Lead", { … })`, use the values just computed: `name: newLeadName,` and `status: newLeadStatus,` (instead of resolving the status a second time).
- Change the UPDATE branch's condition from `} else if (leadId && matchedByEmail && form.config?.duplicateAction === "UPDATE") {` to `} else if (duplicate && duplicateAction === "UPDATE") {`. Its body is unchanged except that **the lead update itself runs in a savepoint** (amended after owner A8 decision 2): replace its `await updateReturning("Lead", updatePayload, 'where "tenantId" = $1 and id = $2', [tenantId, leadId], "id", client);` with

```ts
      // A BLOCK duplicate rule can refuse this update (it would make the lead a duplicate of
      // another one); the lead then stays as it was and the submission is still saved.
      const updateLeadId = leadId;
      await bestEffort(client, "form_duplicate_update", (c) => updateReturning("Lead", updatePayload, 'where "tenantId" = $1 and id = $2', [tenantId, updateLeadId], "id", c));
```
- Directly after that `if (!leadId && mayCreateLead) { … } else if (…) { … }` statement add:

```ts
  if (duplicate && (duplicateAction !== "CREATE" || createBlocked)) {
    // On the existing lead's timeline. Best effort: a failure never loses the submission.
    const action = createBlocked ? "CREATE_BLOCKED" : (duplicateAction as "UPDATE" | "SKIP");
    const note = { tenantId, leadId: duplicate.id, actorId: input.actorId, formName: String(form.name ?? "Form"), action, matchedBy: duplicate.matchedBy };
    await bestEffort(client, "form_duplicate_timeline", (c) => logFormSubmissionOnLead(note, c));
  }
```
- In the `insertReturning("FormSubmission", { … })` call replace `isDuplicate: false,` and `duplicateLeadId: null,` with

```ts
    // U05: true whenever the person was already a lead, whatever the form then did.
    isDuplicate: duplicate !== null,
    duplicateLeadId: duplicate?.id ?? null,
```
- `/usr/bin/grep -n "matchedByEmail" src/lib/repositories/forms-postgres.ts` → no output.
- `getFormSubmissionsForTenant`: change `select id, "createdAt", status, "spamScore", data, "leadId"` to `select id, "createdAt", status, "spamScore", data, "leadId", "isDuplicate", "duplicateLeadId"`.

(c) `src/lib/repositories/activities-postgres.ts`
- In `SYSTEM_ACTIVITY_TYPES` add after `PAGE_VISIT`:

```ts
  // U05 (plan A8-4): a form submitted again by someone who is already a lead.
  FORM_SUBMISSION: { name: "Form submission", icon: "FileCheck", color: "#22c55e" },
```
- After `createMessageActivity` add:

```ts
// U05 (plan A8-4): a form submitted again by someone who is already a lead, when the form updates
// or keeps that lead (duplicate handling Update or Skip), is noted on the lead's timeline. It is
// "by" the form's actor (its default owner or an active user); with nobody to attribute it to,
// nothing is logged. No automations run for it: it is a note, like a page visit.
export async function logFormSubmissionOnLead(
  // matchedBy: "email", "phone" or `the duplicate rule "<name>"` (amended after owner A8 decision 2).
  input: { tenantId: string; leadId: string; actorId: string | null; formName: string; action: "UPDATE" | "SKIP" | "CREATE_BLOCKED"; matchedBy: string },
  client?: Queryable,
) {
  if (!input.actorId) return null;
  const actor = { id: input.actorId, tenantId: input.tenantId };
  const typeId = await ensureSystemActivityType(actor, "FORM_SUBMISSION", client);
  const outcome = input.action === "SKIP"
    ? "The lead wasn't changed: this form keeps existing leads as they are."
    : input.action === "CREATE_BLOCKED"
      ? "No second lead was created, because that duplicate rule blocks duplicates; the submission was linked to this lead."
      : "This form updates existing leads: its answers were saved to this lead (status, source and an existing phone never change).";
  const notes = `Submitted the form "${input.formName}" again (matched by ${input.matchedBy}). ${outcome}`;
  const activity = await queryOne<{ id: string }>(
    `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule", "seriesId", "createdBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, null, 'SUCCESS', $6, null, now(), 'PENDING', null, false, null, null, $7, now(), now())
     returning id`,
    [randomUUID(), input.tenantId, await getObjectId(actor, client), typeId, input.leadId, notes, input.actorId],
    client,
  );
  return activity?.id ?? null;
}
```

(d) Create `migrations/0157_form_submission_activity_type.sql`:

```sql
-- U05 (plan A8-4): a form submitted again by someone who is already a lead is noted on that lead's
-- timeline with a CRM-made activity type "Form submission" (systemKey FORM_SUBMISSION), created
-- on first use like the other system types (migration 0141). The partial unique index that stops
-- two requests creating the same system type twice now covers the new key. Voice bot types
-- (VOICE_BOT, one per bot) stay outside it, as before.
drop index if exists "ActivityType_tenant_systemKey_key";
create unique index "ActivityType_tenant_systemKey_key" on "ActivityType" ("tenantId", "systemKey")
  where "systemKey" in ('CALL', 'EMAIL', 'WHATSAPP', 'SMS', 'PAGE_VISIT', 'FORM_SUBMISSION');
```

(e) `src/components/forms/form-editor.tsx` — above `export function FormEditor` add:

```tsx
// U05: what each duplicate setting really does (lib/repositories/forms-postgres.ts writeFormSubmission).
// Amended after owner A8 decision 2: "already a lead" follows the workspace's duplicate rules.
const DUPLICATE_MATCH_HELP = "Someone counts as already a lead when your workspace's duplicate rules for leads match (Settings, Duplicates). With no rules, it's the same email, or the same phone when no email is given.";
const DUPLICATE_ACTION_HELP: Record<string, string> = {
    CREATE: "A new lead is created even when this person is already a lead, and the submission is counted as a duplicate. If a duplicate rule is set to block duplicates, the existing lead is kept instead.",
    UPDATE: "The existing lead gets this form's name, company and custom-field answers, and a phone if it has none. Its status, source and existing phone never change. Anything else the form creates is linked to that lead, and the submission appears on its timeline.",
    SKIP: "The existing lead isn't changed. The submission is linked to it and appears on its timeline, and anything else the form creates (opportunity, activity, task) is still created on that lead.",
};
```
Replace the "Duplicate Handling" block (from `<p className="mb-2 text-sm font-semibold">Duplicate Handling</p>` through its `</Select>`) with:

```tsx
                                    <Label htmlFor="settings-duplicate-action" className="mb-2 block text-sm font-semibold">When the person is already a lead</Label>
                                    <Select value={settings.duplicateAction} onValueChange={value => setSettings({ ...settings, duplicateAction: value })}>
                                        <SelectTrigger id="settings-duplicate-action" className="w-full" aria-describedby="settings-duplicate-action-help">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="CREATE">Create a new lead</SelectItem>
                                            <SelectItem value="UPDATE">Update the existing lead</SelectItem>
                                            <SelectItem value="SKIP">Keep the existing lead as it is</SelectItem>
                                        </SelectContent>
                                    </Select>
                                    <p id="settings-duplicate-action-help" className="mt-1.5 text-xs text-muted-foreground">
                                        {DUPLICATE_ACTION_HELP[settings.duplicateAction] ?? DUPLICATE_ACTION_HELP.CREATE} {DUPLICATE_MATCH_HELP}
                                    </p>
```

(f) `src/components/forms/form-analytics.tsx`: `` subtitle={`${duplicatePercent}% merged or skipped`} `` → `` subtitle={`${duplicatePercent}% from people already in your leads`} ``.

(g) `src/components/forms/submissions-table.tsx`: add `isDuplicate?: boolean;` to the `Submission` type, and in the `status` column's cell, after the status `</Badge>`, add `{row.original.isDuplicate ? <Badge variant="outline" className="ml-1 text-xs font-semibold">Duplicate</Badge> : null}` (wrap both in a fragment).

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/lead-identity.test.ts tests/form-submission-activity.test.ts tests/forms-public-submit.test.ts tests/forms-postgres.test.ts` → all pass (A2-5's UPDATE tests pass again with the new matcher).

- [ ] **Step 5: Verify**
  - `npm run db:migrate:local` → applies `0157_form_submission_activity_type.sql`; `psql "$DATABASE_URL" -c "\d \"ActivityType\""` shows the index with `FORM_SUBMISSION` in its condition.
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean. `npx tsx scripts/form-submit-side-effects-smoke.ts` → passes (new emails, no duplicates).
  - Manual (dev server): a form in **Keep the existing lead as it is** with a task question; submit twice with the same email in different case (`Asha@x.in`, `asha@x.in `) → one lead; its name unchanged after the second; the second task is on it; its timeline shows "Form submission … wasn't changed"; the form's Analytics shows Duplicates 1. Switch to **Create a new lead**, submit again → a second lead; Submissions shows the row with a "Duplicate" badge.
  - Manual, **amended after owner A8 decision 2** (workspace with no duplicate rules for the steps above). Then in Settings → Duplicates add a lead rule "Same phone" (fields: phone, WARN): a submission with a new email but a known phone now counts as a duplicate, and the timeline says `matched by the duplicate rule "Same phone"`; a submission with no phone doesn't match (and the email isn't used as a fallback while a rule exists). Switch the rule to BLOCK and the form to **Create a new lead**: a submission with that phone keeps the existing lead, saves the submission and notes "No second lead was created …". Before this change, the same submission failed with a server error.

---

### Task A8-5: "Notification emails" is hidden and ignored  (fixes: U07)

**Why:** The builder asks for notification emails, but nothing ever sends them. Owner decision: hide the field for now, keep what is stored, and stop accepting it on save (a future feature: see Risks).

**Files:**
- Modify `src/components/forms/form-editor.tsx` (`settingsFromForm`; the "Notification Emails" block).
- Modify `src/lib/repositories/forms-postgres.ts` (`updateFormForTenant`'s `if (hasConfig) {` block; `formContentOf`).
- Test: append to `tests/forms-postgres.test.ts`.

**Interfaces:**
- Produces: `FORM_IGNORED_CONFIG_KEYS = ["notificationEmails"]` (forms-postgres, internal).
- Consumes: A2-8's admin-only `updateFormForTenant` / `saveFormDraftForTenant` (the tests use an admin).

- [ ] **Step 1: Write the failing test** — append inside the top-level `describe` of `tests/forms-postgres.test.ts` (if its `@/lib/db/query` mock has no `jsonbParam`, add `jsonbParam: (value: unknown) => JSON.stringify(value ?? null),` to it; A2-7's tests need it too):

```ts
  describe("notification emails are not a setting yet (U07)", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }],
      config: { notificationEmails: "kept@school.edu" }, isActive: true, submitButtonText: "Submit", successMessage: "Thanks",
      redirectUrl: null, spamProtection: true, rateLimit: 10, duplicateAction: "CREATE", theme: "default",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, draft: null, publishedVersion: 1, createdBy: "admin-1",
    };
    const writtenJson = (fragment: string) =>
      queryOneMock.mock.calls.filter((call) => String(call[0]).startsWith(fragment)).flatMap((call) => call[1]).filter((value: unknown) => typeof value === "string").join("\n");

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it("a save ignores notificationEmails and keeps the stored value", async () => {
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await updateFormForTenant(admin, "form-1", { config: { notificationEmails: "attacker@evil.example", successMessage: "Hi" } });
      const written = writtenJson('update "Form"');
      expect(written).toContain("kept@school.edu");
      expect(written).not.toContain("attacker@evil.example");
    });

    it("a draft doesn't carry it either", async () => {
      const { saveFormDraftForTenant } = await import("@/lib/repositories/forms-postgres");
      await saveFormDraftForTenant(admin, "form-1", { fields: [{ id: "f1", label: "Name" }], config: { notificationEmails: "x@y.in", successMessage: "Hi" } });
      expect(writtenJson('update "Form" set draft')).not.toContain("x@y.in");
    });

    it("the builder no longer shows it", async () => {
      const { readFileSync } = await import("node:fs");
      expect(readFileSync(`${process.cwd()}/src/components/forms/form-editor.tsx`, "utf8")).not.toContain("notificationEmails");
    });
  });
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/forms-postgres.test.ts -t "U07"` → the save writes `attacker@evil.example`; the draft contains `x@y.in`; the editor contains `notificationEmails`.

- [ ] **Step 3: Implementation**

(a) `forms-postgres.ts`, next to `FORM_LIVE_CONFIG_KEYS`:

```ts
// U07 (owner decision 2026-12-03): "Notification emails" never sent anything, so it is not a
// setting for now. Saves and drafts ignore it; a value already stored is kept untouched.
const FORM_IGNORED_CONFIG_KEYS = ["notificationEmails"];
```
In `updateFormForTenant`, inside `if (hasConfig) {`, directly after `const { fields: _ignoredFields, ...formConfig } = config;` add `for (const key of FORM_IGNORED_CONFIG_KEYS) delete (formConfig as Record<string, unknown>)[key];`.
In `formContentOf`, change the filter to `([key]) => !FORM_LIVE_CONFIG_KEYS.includes(key) && !FORM_IGNORED_CONFIG_KEYS.includes(key)`. (Publish merges `{ ...stored, ...content.config }`, so the stored value survives publishing.)

(b) `form-editor.tsx`: delete `notificationEmails: form.config?.notificationEmails || "",` from `settingsFromForm`, and delete the whole `<div className="space-y-1.5">` block whose label is "Notification Emails".

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/forms-postgres.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean. `npx tsx scripts/form-save-smoke.ts`, `npx tsx scripts/form-drafts-smoke.ts` → pass.
  - Manual: the form builder's Settings panel has no "Notification Emails" box; publishing a form that had one stored leaves `config.notificationEmails` in the database unchanged (`psql … -c "select config->>'notificationEmails' from \"Form\" where id = '<id>'"`).

---
### Task A8-6: Lead quick preview — Edit opens the Edit lead dialog  (fixes: U12)

**Why:** On the Leads list, the quick preview's Edit button has no handler. The list already has the Edit lead dialog (`EditLeadDialog`, `leadToEdit` state), so wiring is possible (owner: prefer wiring). The component also offers `opportunity`/`activity` variants that load nothing; nobody uses them, so they go.

**Files:**
- Modify `src/components/common/record-preview.tsx` (props, `RESOURCE_PATHS`, `loadData`, the header link, the Edit / Full Details buttons).
- Modify `src/app/dashboard/leads/page.tsx` (the `<RecordPreview … />` line).
- Test: create `tests/lead-quick-preview.test.ts`.

**Interfaces:**
- Produces: `RecordPreview({ isOpen, onClose, entityId, onEdit? }: { isOpen: boolean; onClose: () => void; entityId: string | null; onEdit?: (lead: Lead) => void })`. The `entityType` prop is removed (lead only).
- Consumes: `EditLeadDialog` and `setLeadToEdit` in the Leads list page (unchanged; the dialog loads the full lead itself).

- [ ] **Step 1: Write the failing test** — create `tests/lead-quick-preview.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("lead quick preview (U12)", () => {
  it("Edit calls onEdit, and only appears when the page can edit", () => {
    const source = read("src/components/common/record-preview.tsx");
    expect(source).toMatch(/onEdit\?: \(lead/);
    expect(source).toMatch(/onClick=\{\(\) => onEdit\(data\)\}/);
    expect(source).toMatch(/\{onEdit \? \(/);
  });

  it("offers no unbuilt opportunity/activity variants", () => {
    const source = read("src/components/common/record-preview.tsx");
    expect(source).not.toMatch(/'opportunity'|'activity'|"opportunity"|"activity"|RESOURCE_PATHS/);
  });

  it("the Leads list opens its Edit lead dialog from the preview", () => {
    const page = read("src/app/dashboard/leads/page.tsx");
    expect(page).toMatch(/<RecordPreview[^>]*onEdit=\{\(lead\) => \{ setQuickViewLeadId\(null\); setLeadToEdit\(lead\); \}\}/);
    expect(page).not.toMatch(/<RecordPreview[^>]*entityType=/);
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/lead-quick-preview.test.ts` → all three fail (no `onEdit`; `RESOURCE_PATHS` and the variants are there; the page passes `entityType`).

- [ ] **Step 3: Implementation**

(a) `src/components/common/record-preview.tsx`
- Add `import type { Lead } from '@/types/leads';`.
- Replace the `RecordPreviewProps` interface and the `RESOURCE_PATHS` constant with:

```tsx
// The Leads list's quick preview (U12). Lead only: the opportunity/activity variants it used to
// offer were never built and nothing used them.
interface RecordPreviewProps {
    isOpen: boolean;
    onClose: () => void;
    entityId: string | null;
    // Opens the page's own Edit lead dialog. Without it there is no Edit button.
    onEdit?: (lead: Lead) => void;
}
```
- Signature: `export function RecordPreview({ isOpen, onClose, entityId, onEdit }: RecordPreviewProps) {`.
- In `loadData`, remove the `if (entityType === 'lead') {` wrapper (keep its body).
- Both `` `${RESOURCE_PATHS[entityType]}/${data.id}` `` → `` `/dashboard/leads/${data.id}` ``.
- Replace the Edit button (`<Button variant="outline">` … `Edit` … `</Button>`) with:

```tsx
                                    {onEdit ? (
                                        <Button variant="outline" onClick={() => onEdit(data)}>
                                            <Pencil className="size-4" />
                                            Edit
                                        </Button>
                                    ) : null}
```

(b) `src/app/dashboard/leads/page.tsx` — replace the `<RecordPreview entityType="lead" … />` line with:

```tsx
            <RecordPreview entityId={quickViewLeadId} isOpen={!!quickViewLeadId} onClose={() => setQuickViewLeadId(null)} onEdit={(lead) => { setQuickViewLeadId(null); setLeadToEdit(lead); }} />
```
(The preview closes first, so only one dialog is open; the Edit dialog reloads the lead.)

- [ ] **Step 4: Run it, expected pass**
  `npx vitest run tests/lead-quick-preview.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .` (no other caller passes `entityType`: `/usr/bin/grep -rn "<RecordPreview " src` → only the Leads list), `npm run lint:crm` → clean.
  - Manual: Leads → the eye icon on a row → Edit → the preview closes and "Edit lead" opens with that lead; save → the list refreshes.

---

### Task A8-7: The workspace's lead statuses in form builders, with a publish check  (fixes: U13 — part 1)

**Why:** A workspace can rename statuses or add its own ("Counselled", "Application started"), but the form builder and the CRM placement rules offer the built-in NEW/CONTACTED/QUALIFIED/LOST, shown as raw keys. This task adds the one helper every status picker uses: the workspace's active statuses by label (the key is what's stored), plus any **archived** status the config being edited still uses, as "Name (archived)", so a saved choice still shows. The form builder's status question takes its options from it, and publishing refuses a status option that isn't one of the workspace's statuses.

**Files:**
- Create `src/lib/lead-status-options.ts` (pure) and `src/hooks/use-lead-status-options.ts`.
- Modify `src/components/forms/form-editor.tsx` (`MODULE_FIELDS.lead`, `fieldsForModule`, the field-options panel).
- Modify `src/components/forms/crm-placement-editor.tsx` (`RECORD_FIELDS` "lead.status", `recordFieldsForPlacement` and its call).
- Modify `src/lib/repositories/forms-postgres.ts` (`publishFormForTenant`; new `assertFormStatusOptionsKnown`).
- Modify `src/lib/server/http.ts` (`serverError`, one mapping).
- Tests: create `tests/lead-status-options.test.ts`; append to `tests/forms-postgres.test.ts`.

**Interfaces:**
- Consumes: A1-15's final `useLeadStatuses()` → `{ statuses, active, loaded, error, display, refresh }` (`statuses` includes archived ones, `isActive: false`); `leadStatusKey` (`src/lib/repositories/lead-statuses-postgres.ts`); A8-1's `formFieldOptions`.
- Produces:
  - `type LeadStatusOption = { value: string; label: string }`; `leadStatusOptions(statuses, inUse?: unknown): LeadStatusOption[]`; `leadStatusOptionLabel(statuses, value): string`; `stringsIn(value): Set<string>` (`@/lib/lead-status-options`);
  - `useLeadStatusOptions(inUse?: unknown): LeadStatusOption[]` (`@/hooks/use-lead-status-options`);
  - error `FORM_STATUS_OPTION_UNKNOWN:<value>` → 400 `USER_MESSAGE`.

- [ ] **Step 1: Write the failing tests**

Create `tests/lead-status-options.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { leadStatusOptionLabel, leadStatusOptions } from "@/lib/lead-status-options";

const STATUSES = [
  { key: "NEW", label: "New", isActive: true, order: 10 },
  { key: "COUNSELLED", label: "Counselled", isActive: true, order: 20 },
  { key: "QUALIFIED", label: "Qualified", isActive: false, order: 30 },
  { key: "LOST", label: "Lost", isActive: true, order: 50 },
];
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("lead status options (U13)", () => {
  it("offers the workspace's active statuses by label, in order; the key is the value", () => {
    expect(leadStatusOptions(STATUSES)).toEqual([
      { value: "NEW", label: "New" },
      { value: "COUNSELLED", label: "Counselled" },
      { value: "LOST", label: "Lost" },
    ]);
  });

  it("adds an archived status only when the saved config still uses it, marked (archived)", () => {
    const savedRule = { conditions: [{ field: "status", operator: "equals", value: ["QUALIFIED"] }] };
    expect(leadStatusOptions(STATUSES, savedRule)).toContainEqual({ value: "QUALIFIED", label: "Qualified (archived)" });
    expect(leadStatusOptions(STATUSES, { conditions: [] }).map((option) => option.value)).not.toContain("QUALIFIED");
  });

  it("labels any stored value", () => {
    expect(leadStatusOptionLabel(STATUSES, "COUNSELLED")).toBe("Counselled");
    expect(leadStatusOptionLabel(STATUSES, "QUALIFIED")).toBe("Qualified (archived)");
    expect(leadStatusOptionLabel(STATUSES, "CONTACTED")).toBe("CONTACTED (not a status in this workspace)");
  });

  it("the form builder and the CRM placement rules use the workspace's statuses", () => {
    for (const path of ["src/components/forms/form-editor.tsx", "src/components/forms/crm-placement-editor.tsx"]) {
      const source = read(path);
      expect(source, path).toContain("useLeadStatusOptions(");
      expect(source, path).not.toMatch(/"QUALIFIED"|"CONTACTED"/);
    }
  });
});
```

Append inside the top-level `describe` of `tests/forms-postgres.test.ts`:

```ts
  describe("a lead-status question offers only the workspace's statuses (U13)", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
    const rowWithStatusOptions = (options: unknown[]) => ({
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [], config: {}, isActive: true,
      submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10, duplicateAction: "CREATE",
      theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, publishedVersion: 1, createdBy: "admin-1",
      draft: { fields: [{ id: "s", label: "Status", type: "SELECT", mapping: "lead.status", sourceModule: "lead", options }], config: {} },
    });
    const route = (options: unknown[]) => {
      queryOneMock.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("for update")) return rowWithStatusOptions(options);
        if (text.startsWith('update "Form"')) return { ...rowWithStatusOptions(options), draft: null, publishedVersion: 2 };
        return null;
      });
      queryMock.mockImplementation(async (sql: string) =>
        String(sql).includes('from "LeadStatusDefinition"') ? [{ key: "NEW" }, { key: "COUNSELLED" }, { key: "QUALIFIED" }] : [],
      );
      executeMock.mockResolvedValue(1);
    };

    it("refuses to publish an option that isn't one of them", async () => {
      route(["NEW", "ENQUIRY"]);
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).rejects.toThrow("FORM_STATUS_OPTION_UNKNOWN:ENQUIRY");
    });

    it("publishes workspace statuses, archived ones included (an old form can be republished)", async () => {
      route([{ value: "NEW", label: "New" }, { value: "COUNSELLED", label: "Counselled" }, "QUALIFIED"]);
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).resolves.toBeDefined();
    });
  });
```
(The `LeadStatusDefinition` query reads archived rows too, so `QUALIFIED` passes even if archived.)

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/lead-status-options.test.ts tests/forms-postgres.test.ts -t "U13"` → `@/lib/lead-status-options` not found; the source test finds `"QUALIFIED"`; publish with `ENQUIRY` resolves.

- [ ] **Step 3: Implementation**

(a) Create `src/lib/lead-status-options.ts`:

```ts
// U13: the workspace's lead statuses as picker options, for every builder that picks one (forms,
// CRM placement rules, automations, lists, Smart Views, reports, assignment rules, recommended
// actions, gamification, commission rules). The label is shown; the key is what is stored. An
// archived status is offered only when the config being edited already uses it, as
// "Name (archived)", so a saved choice still shows and can be changed. Pure: no React, no fetch.
export type LeadStatusLike = { key: string; label: string; isActive: boolean; order?: number };
export type LeadStatusOption = { value: string; label: string };

// Every string anywhere in a saved config (conditions, workflow nodes, filters, a form's fields).
export function stringsIn(value: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (value === null || value === undefined || depth > 12) return out;
  if (typeof value === "string") {
    out.add(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) stringsIn(item, out, depth + 1);
    return out;
  }
  if (typeof value === "object") for (const item of Object.values(value as Record<string, unknown>)) stringsIn(item, out, depth + 1);
  return out;
}

const byOrder = (a: LeadStatusLike, b: LeadStatusLike) => (a.order ?? 0) - (b.order ?? 0);

export function leadStatusOptions(statuses: LeadStatusLike[], inUse?: unknown): LeadStatusOption[] {
  const used = stringsIn(inUse);
  const ordered = [...(statuses ?? [])].sort(byOrder);
  return [
    ...ordered.filter((status) => status.isActive).map((status) => ({ value: status.key, label: status.label })),
    ...ordered.filter((status) => !status.isActive && used.has(status.key)).map((status) => ({ value: status.key, label: `${status.label} (archived)` })),
  ];
}

// How a stored status value reads, whatever it is.
export function leadStatusOptionLabel(statuses: LeadStatusLike[], value: string): string {
  const status = (statuses ?? []).find((item) => item.key === value);
  if (!status) return `${value} (not a status in this workspace)`;
  return status.isActive ? status.label : `${status.label} (archived)`;
}
```

(b) Create `src/hooks/use-lead-status-options.ts`:

```ts
"use client";

import { useMemo } from "react";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { leadStatusOptions } from "@/lib/lead-status-options";

// U13: the workspace's lead statuses as picker options (A1-15's store, scoped to the signed-in
// workspace). Pass the saved config being edited as `inUse` so an archived status it still uses
// is offered as "Name (archived)".
export function useLeadStatusOptions(inUse?: unknown) {
  const { statuses } = useLeadStatuses();
  return useMemo(() => leadStatusOptions(statuses, inUse), [statuses, inUse]);
}
```

(c) `src/components/forms/form-editor.tsx`
- Imports: `import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";`, `import { useLeadStatuses } from "@/hooks/use-lead-statuses";`, `import { leadStatusOptionLabel, leadStatusOptions } from "@/lib/lead-status-options";`.
- `MODULE_FIELDS.lead`: `{ key: "status", label: "Status", type: "SELECT", options: ["NEW", "CONTACTED", "QUALIFIED", "LOST"] }` → `{ key: "status", label: "Status", type: "SELECT" }` (its options come from the workspace, below).
- Next to `isOpportunityTypeField` add:

```tsx
// U13: the lead-status question's options are the workspace's lead statuses, not free text.
function isLeadStatusField(field: Pick<FormField, "mapping"> | null | undefined) {
    return field?.mapping === "lead.status";
}
```
- In `FormEditor`, after `const [settings, setSettings] = …`:

```tsx
    const { statuses: leadStatuses } = useLeadStatuses();
    // Archived statuses this form's status question already offers stay visible, marked.
    const statusOptions = useLeadStatusOptions(fields);
```
- In `fieldsForModule`, replace `...MODULE_FIELDS[module],` with

```tsx
            ...MODULE_FIELDS[module].map((field: any) => (module === "lead" && field.key === "status" ? { ...field, options: statusOptions } : field)),
```
  and add `statusOptions` to the `moduleFields` useMemo dependency list.
- Options panel: in the condition of the free-text "Options (comma separated)" block, change `!isOpportunityTypeField(selectedField)` to `!isOpportunityTypeField(selectedField) && !isLeadStatusField(selectedField)`, and add after that block:

```tsx
                                    {['SELECT', 'CHECKBOX', 'RADIO'].includes(selectedField.type) && isLeadStatusField(selectedField) && (
                                        <div>
                                            <p className="mb-2 text-sm font-semibold">Options</p>
                                            <p className="text-xs text-muted-foreground">
                                                This question offers your workspace&apos;s lead statuses (Settings, Lead statuses).
                                            </p>
                                            <ul className="mt-2 space-y-0.5 text-sm">
                                                {normalizeOptions(selectedField.options).map((option) => (
                                                    <li key={option.value} className="break-words">{leadStatusOptionLabel(leadStatuses, option.value)}</li>
                                                ))}
                                            </ul>
                                            <Button type="button" size="sm" variant="outline" className="mt-2" onClick={() => updateField(selectedField.id, { options: leadStatusOptions(leadStatuses) })}>
                                                Use the current statuses
                                            </Button>
                                        </div>
                                    )}
```

(d) `src/components/forms/crm-placement-editor.tsx`
- Import `useLeadStatusOptions` and `type LeadStatusOption` (from `@/lib/lead-status-options`).
- In `RECORD_FIELDS`, the `lead.status` entry's `options: [ … ]` → `options: []` (filled below).
- `function recordFieldsForPlacement(placement: string, opportunityTypes: any[], activityTypes: any[])` → add a 4th parameter `statusOptions: LeadStatusOption[]`, and as the first branch inside its `RECORD_FIELDS.map`:

```tsx
        if (field.key === "lead.status") return { ...field, options: statusOptions };
```
- In the component, after the `useState` lines: `const statusOptions = useLeadStatusOptions(config.placementRules);`, and the call becomes `recordFieldsForPlacement(placement.value, opportunityTypes, activityTypes, statusOptions)`.

(e) `src/lib/repositories/forms-postgres.ts`
- Imports: add `leadStatusKey` to the existing `@/lib/repositories/lead-statuses-postgres` import, and `formFieldOptions` to A8-2's `@/lib/forms/form-schema` import.
- Above `publishFormForTenant` add:

```ts
// U13: a lead-status question may offer only this workspace's statuses. Archived ones count, so a
// form published before a status was archived can still be republished (the builder marks them).
// A workspace that has no status rows yet uses the built-in ones and isn't checked.
async function assertFormStatusOptionsKnown(tenantId: string | null, fields: unknown[], client?: Queryable) {
  const statusFields = (fields as any[]).filter((field) => field?.mapping === "lead.status");
  if (!tenantId || !statusFields.length) return;
  const keys = new Set((await query<{ key: string }>(`select key from "LeadStatusDefinition" where "tenantId" = $1`, [tenantId], client)).map((row) => row.key));
  if (!keys.size) return;
  for (const field of statusFields) {
    for (const option of formFieldOptions(field)) {
      if (!keys.has(option.value) && !keys.has(leadStatusKey(option.value))) throw new Error(`FORM_STATUS_OPTION_UNKNOWN:${option.value}`);
    }
  }
}
```
- In `publishFormForTenant`, directly after `if (!content.fields.length) throw new Error("FORM_HAS_NO_FIELDS");` add `await assertFormStatusOptionsKnown(user.tenantId, content.fields, client);`.

(f) `src/lib/server/http.ts`, in `serverError` next to the other form lines:

```ts
  // Forms (U13): a lead-status question offering a status this workspace doesn't have.
  if (error instanceof Error && error.message.startsWith("FORM_STATUS_OPTION_UNKNOWN:")) {
    return userMessage(`The status question offers "${error.message.slice("FORM_STATUS_OPTION_UNKNOWN:".length)}", which isn't one of this workspace's lead statuses. Choose "Use the current statuses" on that question, then publish again.`, 400);
  }
```

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/lead-status-options.test.ts tests/forms-postgres.test.ts tests/lead-statuses-store.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean. `npx tsx scripts/form-save-smoke.ts`, `npx tsx scripts/form-drafts-smoke.ts` → pass.
  - Manual: Settings → Lead statuses: add "Counselled", archive "Qualified". Form builder → Lead → drag Status: its options read New, Contacted, Counselled, Converted, Lost (labels). An older form whose status question offers QUALIFIED shows "Qualified (archived)"; "Use the current statuses" replaces the list. Type a bogus option via an old draft (or the API) → Publish → the message above. CRM placement rules → "Lead Status" condition lists the workspace's statuses.

---

### Task A8-8: The workspace's statuses in the automation builder, checked on save  (fixes: U13 — part 2)

**Why:** The automation builder offers NEW/CONTACTED/QUALIFIED/LOST for lead-status conditions and "Update field: Status". An update step with a status the workspace doesn't have is saved and then fails every run (`LEAD_STATUS_UNKNOWN`, automations-postgres `updateTable`). After this task the builder offers the workspace's statuses, and creating, updating or publishing an automation whose update step sets an unknown (or archived) lead status is refused with a clear message, next to A3-4's field check.

**Files:**
- Modify `src/app/dashboard/automations-v2/[id]/builder-shared.tsx` (`LEAD_FIELDS` "status").
- Modify `src/app/dashboard/automations-v2/[id]/use-automation-builder.tsx` (`leadConditionFields`).
- Create `src/lib/server/automation-status-check.ts`.
- Modify `src/lib/repositories/automations-postgres.ts` (next to each of A3-4's three `assertWorkflowFieldsWritable` calls).
- Modify `src/lib/server/automation-route-errors.ts` (one mapping).
- Test: create `tests/automation-status-check.test.ts`.

**Interfaces:**
- Consumes: `resolveLeadStatusForWrite(tenantId, requested, current, client)` (matches an **active** status by key or label, else throws `LEAD_STATUS_UNKNOWN`); A3-4's call sites and `automationRouteError`; A8-7's `useLeadStatusOptions`.
- Produces: `leadStatusValuesInWorkflow(trigger, workflow): string[]`; `assertWorkflowLeadStatusesKnown(tenantId, trigger, workflow, client?): Promise<void>` (throws `AUTOMATION_LEAD_STATUS_UNKNOWN:<value>`); route mapping → 400 `USER_MESSAGE`.

- [ ] **Step 1: Write the failing test** — create `tests/automation-status-check.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: db.execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) }));

const DEFINITIONS = [
  { key: "NEW", label: "New", category: "OPEN", isActive: true },
  { key: "COUNSELLED", label: "Counselled", category: "OPEN", isActive: true },
  { key: "QUALIFIED", label: "Qualified", category: "OPEN", isActive: false },
];
const update = (type: string, field: string, value: unknown) => ({ id: `n-${field}`, data: { type, updates: [{ field, value }] } });
const workflow = (...nodes: unknown[]) => ({ nodes: [{ id: "t", data: { type: "trigger" } }, ...nodes], edges: [] });

beforeEach(() => {
  db.query.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('"LeadStatusDefinition"') ? DEFINITIONS : []));
});

describe("automation update steps set only the workspace's lead statuses (U13)", () => {
  it("finds the lead-status values an automation would write", async () => {
    const { leadStatusValuesInWorkflow } = await import("@/lib/server/automation-status-check");
    expect(leadStatusValuesInWorkflow({ type: "LEAD_CREATED" }, workflow(
      update("update_lead", "status", "COUNSELLED"),
      update("update_field", "lead.status", "New"),
      update("update_field", "status", "NEW"),
      update("update_lead", "name", "X"),
      update("update_lead", "status", "{{trigger.status}}"),
      { id: "legacy", data: { type: "update_lead", field: "status", value: "LOST" } },
    ))).toEqual(["COUNSELLED", "New", "NEW", "LOST"]);
    // On an opportunity trigger a bare "status" belongs to the opportunity.
    expect(leadStatusValuesInWorkflow({ type: "OPPORTUNITY_CREATED" }, workflow(update("update_field", "status", "WON")))).toEqual([]);
  });

  it("accepts active statuses by key or label", async () => {
    const { assertWorkflowLeadStatusesKnown } = await import("@/lib/server/automation-status-check");
    await expect(assertWorkflowLeadStatusesKnown("tenant-1", { type: "LEAD_CREATED" }, workflow(update("update_lead", "status", "Counselled")))).resolves.toBeUndefined();
  });

  it.each(["CONTACTED", "QUALIFIED"])("refuses %s (unknown, or archived)", async (value) => {
    const { assertWorkflowLeadStatusesKnown } = await import("@/lib/server/automation-status-check");
    await expect(assertWorkflowLeadStatusesKnown("tenant-1", { type: "LEAD_CREATED" }, workflow(update("update_lead", "status", value)))).rejects.toThrow(`AUTOMATION_LEAD_STATUS_UNKNOWN:${value}`);
  });

  it("the routes explain it, and saving, updating and publishing all check it", async () => {
    const { automationRouteError } = await import("@/lib/server/automation-route-errors");
    const response = automationRouteError(new Error("AUTOMATION_LEAD_STATUS_UNKNOWN:QUALIFIED"), "x");
    expect(response.status).toBe(400);
    expect((await response.json()).message).toBe('An update step sets the lead status to "QUALIFIED", which isn\'t an active status in this workspace. Choose one of your statuses, then save again.');
    const repo = readFileSync(join(process.cwd(), "src/lib/repositories/automations-postgres.ts"), "utf8");
    expect((repo.match(/assertWorkflowLeadStatusesKnown\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("the builder offers the workspace's statuses", () => {
    const shared = readFileSync(join(process.cwd(), "src/app/dashboard/automations-v2/[id]/builder-shared.tsx"), "utf8");
    expect(shared).not.toMatch(/"QUALIFIED"|"CONTACTED"/);
    const builder = readFileSync(join(process.cwd(), "src/app/dashboard/automations-v2/[id]/use-automation-builder.tsx"), "utf8");
    expect(builder).toContain("useLeadStatusOptions(");
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/automation-status-check.test.ts` → `Cannot find module '@/lib/server/automation-status-check'`; the source tests fail.

- [ ] **Step 3: Implementation**

(a) Create `src/lib/server/automation-status-check.ts`:

```ts
import type { Queryable } from "@/lib/db/query";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";

// U13: an automation's update step may set a lead's status only to one of the workspace's active
// statuses (by key or label). The run would refuse anything else (LEAD_STATUS_UNKNOWN) and fail
// every time, so it is refused when the workflow goes live instead -- next to A3-4's field check.
// Values made from template tokens ("{{…}}") are only known at run time and aren't checked here.

type Node = { data?: Record<string, unknown> | null };

const stripLead = (field: string) => field.replace(/^lead\./, "");

export function leadStatusValuesInWorkflow(trigger: unknown, workflow: unknown): string[] {
  const triggerType = String((trigger as any)?.type ?? "");
  const nodes: Node[] = Array.isArray((workflow as any)?.nodes) ? (workflow as any).nodes : [];
  const values: string[] = [];
  for (const node of nodes) {
    const data = node?.data ?? {};
    const type = String(data.type ?? "");
    if (type !== "update_lead" && type !== "update_field") continue;
    const updates = Array.isArray(data.updates) ? (data.updates as Array<Record<string, unknown>>) : data.field ? [{ field: data.field, value: data.value }] : [];
    for (const item of updates) {
      const field = String(item.field ?? "");
      // update_field writes the run's own record: a bare "status" on an opportunity trigger is the
      // opportunity's.
      const isLeadStatus = type === "update_lead" ? stripLead(field) === "status" : field === "lead.status" || (field === "status" && !triggerType.startsWith("OPPORTUNITY"));
      const value = typeof item.value === "string" ? item.value.trim() : "";
      if (isLeadStatus && value && !value.includes("{{")) values.push(value);
    }
  }
  return values;
}

export async function assertWorkflowLeadStatusesKnown(tenantId: string | null, trigger: unknown, workflow: unknown, client?: Queryable) {
  for (const value of leadStatusValuesInWorkflow(trigger, workflow)) {
    try {
      await resolveLeadStatusForWrite(tenantId, value, null, client);
    } catch (error) {
      if (error instanceof Error && error.message === "LEAD_STATUS_UNKNOWN") throw new Error(`AUTOMATION_LEAD_STATUS_UNKNOWN:${value}`);
      throw error;
    }
  }
}
```

(b) `src/lib/repositories/automations-postgres.ts` — import `assertWorkflowLeadStatusesKnown` from `@/lib/server/automation-status-check`, and directly after each of A3-4's three calls add the matching line:
- in `createAutomationForTenant`, after `if (!asDraft) await assertWorkflowFieldsWritable(user.tenantId, definition.workflow, client);` → `if (!asDraft) await assertWorkflowLeadStatusesKnown(user.tenantId, definition.trigger, definition.workflow, client);`
- in `publishAutomationForTenant`, after `await assertWorkflowFieldsWritable(user.tenantId, definition.workflow, client);` → `await assertWorkflowLeadStatusesKnown(user.tenantId, definition.trigger, definition.workflow, client);`
- in `updateAutomationForTenant`, after A3-4's call, the same line under the same condition A3-4 uses.
(Draft autosave stays unchecked, as in A3-4.)

(c) `src/lib/server/automation-route-errors.ts`, before the final `return serverError(…)`:

```ts
  if (message.startsWith("AUTOMATION_LEAD_STATUS_UNKNOWN:")) {
    return userMessage(`An update step sets the lead status to "${message.slice("AUTOMATION_LEAD_STATUS_UNKNOWN:".length)}", which isn't an active status in this workspace. Choose one of your statuses, then save again.`);
  }
```

(d) `builder-shared.tsx`: in `LEAD_FIELDS`, `{ key: "status", label: "Status", type: "SELECT", options: ["NEW", "CONTACTED", "QUALIFIED", "LOST"] }` → `{ key: "status", label: "Status", type: "SELECT" }`.

(e) `use-automation-builder.tsx`: import `useLeadStatusOptions`; next to the other state add `const statusOptions = useLeadStatusOptions(nodes);` (the trigger's conditions and every step live in `nodes`). In `leadConditionFields`, change the `options:` line to

```tsx
            options: field.key === "ownerId" ? users.map((user) => ({ label: user.name || user.email, value: user.id })) : field.key === "status" ? statusOptions : field.options,
```
(`fieldOptionsForNode` for update steps derives from `leadConditionFields`, so "Update field: Status" gets the same list.)

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/automation-status-check.test.ts tests/automations-postgres.test.ts tests/automation-route-errors.test.ts` → pass. If an existing `automations-postgres` test publishes a workflow with an update step setting `CONTACTED` and its query mock returns no `LeadStatusDefinition` rows, it still passes (`resolveLeadStatusForWrite` accepts anything when the workspace has no rows).

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean. `npx tsx scripts/automation-*-smoke.ts` (each) → pass.
  - Manual: in an automation, add "Update field → Status" → the list shows the workspace's statuses; via the API publish one with `"value": "QUALIFIED"` after archiving Qualified → 400 with the message above.

---
### Task A8-9: The workspace's statuses in lists, Smart Views and reports  (fixes: U13 — part 3)

**Why:** Smart-list filters, Smart View filters and the custom report builder's status filter offer the built-in statuses (the report builder mixes lead, task and user statuses in one list). Two more copies are dead code. Filters with an unknown status simply match nothing, so no server check is added for them (see Risks); the pickers just have to offer the right statuses.

**Files:**
- Modify `src/app/dashboard/lists/page.tsx` (`LEAD_FILTER_FIELDS`; the `AdvancedFilterDrawer` `fields` prop).
- Modify `src/components/views/smart-view-fields.ts` (`STATUS_OPTIONS`; `SmartViewReferenceOptions`; the LEADS "status" field).
- Modify `src/app/dashboard/views/page.tsx` (the `columnsForTab(activeTab, { … })` call) and `src/components/views/save-view-dialog.tsx` (the `getSmartViewFields(activeTab.module, { … })` call).
- Modify `src/app/dashboard/reports/_components/custom-report-builder.tsx` (`STATUS_VALUES`; `valueOptionsForFilter`).
- Modify `src/components/views/view-row-actions.tsx` (delete `LEAD_STATUS_OPTIONS` and its export).
- Delete `src/components/bulk-actions/bulk-update-status-dialog.tsx` (imported nowhere; the real bulk status change is `POST /api/leads/bulk/status`, which already validates).
- Test: create `tests/lead-status-pickers.test.ts`.

**Interfaces:**
- Consumes: A8-7's `useLeadStatusOptions`, `LeadStatusOption`.
- Produces: `SmartViewReferenceOptions.leadStatuses?: Array<{ label: string; value: string }>`.

- [ ] **Step 1: Write the failing test** — create `tests/lead-status-pickers.test.ts`:

```ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getSmartViewFields } from "@/components/views/smart-view-fields";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const HARD_CODED = /"QUALIFIED"|"CONTACTED"|'QUALIFIED'|'CONTACTED'/;

describe("status pickers use the workspace's statuses (U13)", () => {
  it.each([
    "src/app/dashboard/lists/page.tsx",
    "src/app/dashboard/views/page.tsx",
    "src/components/views/save-view-dialog.tsx",
    "src/app/dashboard/reports/_components/custom-report-builder.tsx",
  ])("%s", (path) => {
    const source = read(path);
    expect(source).toContain("useLeadStatusOptions(");
    expect(source).not.toMatch(HARD_CODED);
  });

  it("Smart View lead fields take the statuses they're given", () => {
    const fields = getSmartViewFields("LEADS", { leadStatuses: [{ label: "Counselled", value: "COUNSELLED" }] });
    expect(fields.find((field) => field.key === "status")?.options).toEqual([{ label: "Counselled", value: "COUNSELLED" }]);
    expect(read("src/components/views/smart-view-fields.ts")).not.toMatch(HARD_CODED);
  });

  it("dead copies are gone", () => {
    expect(read("src/components/views/view-row-actions.tsx")).not.toContain("LEAD_STATUS_OPTIONS");
    expect(existsSync(join(process.cwd(), "src/components/bulk-actions/bulk-update-status-dialog.tsx"))).toBe(false);
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/lead-status-pickers.test.ts` → every source test fails (hard-coded statuses, no hook); Smart View status options are the built-in five.

- [ ] **Step 3: Implementation**

(a) `lists/page.tsx`: import `useMemo` (if not yet) and `useLeadStatusOptions`. In `LEAD_FILTER_FIELDS` replace the Status entry's `options: [ … ]` with `options: []`. In the component, after `const [filters, setFilters] = useState<FilterGroup[]>([]);`:

```tsx
    // U13: the workspace's statuses; an archived one this list still filters on stays, marked.
    const statusOptions = useLeadStatusOptions(filters);
    const leadFilterFields = useMemo(() => LEAD_FILTER_FIELDS.map((field) => (field.key === "status" ? { ...field, options: statusOptions } : field)), [statusOptions]);
```
and `fields={LEAD_FILTER_FIELDS}` → `fields={leadFilterFields}`.

(b) `smart-view-fields.ts`: delete `const STATUS_OPTIONS = [ … ];`; add to `SmartViewReferenceOptions`:

```ts
    // U13: the workspace's lead statuses (useLeadStatusOptions), for the Leads "Status" filter.
    leadStatuses?: Array<{ label: string; value: string }>;
```
and change the LEADS status field to `{ key: "status", label: "Status", type: "select", options: references.leadStatuses ?? [] },`. (`/usr/bin/grep -n "STATUS_OPTIONS" src/components/views/smart-view-fields.ts` → no output.)

(c) `views/page.tsx`: import `useLeadStatusOptions`; before the `const columns = useMemo(() => activeTab ? columnsForTab(activeTab, {` line add `const statusOptions = useLeadStatusOptions(activeTab);`, add `leadStatuses: statusOptions,` to the object passed to `columnsForTab`, and add `statusOptions` to that useMemo's dependencies.

(d) `save-view-dialog.tsx`: import `useLeadStatusOptions`; after `const [tabs, setTabs] = useState<SmartViewTab[]>([]);` add `const statusOptions = useLeadStatusOptions(tabs);`, and add `leadStatuses: statusOptions,` to the object passed to `getSmartViewFields(activeTab.module, { … })`.

(e) `custom-report-builder.tsx`: import `useLeadStatusOptions`; replace `const STATUS_VALUES = [ … ];` with

```tsx
// Statuses of the report's other records (tasks, users, opportunities). A lead's status comes from
// the workspace's own list (U13).
const OTHER_STATUS_VALUES = ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED", "ACTIVE", "INACTIVE", "WON", "LOST"];
```
In the component, before `valueOptionsForFilter`: `const statusOptions = useLeadStatusOptions(filters);`. In `valueOptionsForFilter` replace the `status` line with

```tsx
        if (filter.field === "status") return filter.object === "lead" ? statusOptions : OTHER_STATUS_VALUES.map((status) => ({ label: status.replace(/_/g, " "), value: status }));
```

(f) `view-row-actions.tsx`: delete `const LEAD_STATUS_OPTIONS = ["NEW", "CONTACTED", "QUALIFIED", "LOST"];` and the line `export { LEAD_STATUS_OPTIONS };`.

(g) Delete `src/components/bulk-actions/bulk-update-status-dialog.tsx` (`/usr/bin/grep -rn "bulk-update-status-dialog\|BulkUpdateStatusDialog" src tests` → no output, before and after).

- [ ] **Step 4: Run it, expected pass**
  `npx vitest run tests/lead-status-pickers.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean.
  - Manual: Lists → new smart list → Configure filters → Status shows the workspace's statuses by name; an existing list filtering on an archived status shows "Name (archived)". Smart Views → a Leads view → Status filter likewise. Reports → custom report on Leads → filter Lead · Status → the workspace's statuses; a Task status filter still shows Open/In progress/….

---

### Task A8-10: The workspace's statuses in rule settings  (fixes: U13 — part 4)

**Why:** Assignment rules, recommended-action rules, gamification rules and commission rules offer NEW/QUALIFIED/LOST/WON (WON isn't even a default lead status). They get the same picker, and a last check makes sure no hard-coded lead-status list is left in the screens.

**Files:**
- Modify `src/app/dashboard/settings/automation/assignment-rules/rule-builder.tsx` (`LEAD_BASE_FIELDS`; `baseFields`).
- Modify `src/app/dashboard/settings/automation/recommended-actions/page.tsx` (`CONDITION_FIELDS.LEAD`; the two `fields={CONDITION_FIELDS[module]}` props).
- Modify `src/app/dashboard/settings/rewards/gamification/page.tsx` and `src/app/dashboard/settings/rewards/commission-rules/page.tsx` (`conditionFields`).
- Test: append to `tests/lead-status-pickers.test.ts`.

**Interfaces:** Consumes A8-7's `useLeadStatusOptions`. Produces nothing new.

- [ ] **Step 1: Write the failing test** — append to `tests/lead-status-pickers.test.ts`:

```ts
describe("rule settings use the workspace's statuses (U13)", () => {
  it.each([
    "src/app/dashboard/settings/automation/assignment-rules/rule-builder.tsx",
    "src/app/dashboard/settings/automation/recommended-actions/page.tsx",
    "src/app/dashboard/settings/rewards/gamification/page.tsx",
    "src/app/dashboard/settings/rewards/commission-rules/page.tsx",
  ])("%s", (path) => {
    const source = read(path);
    expect(source).toContain("useLeadStatusOptions(");
    expect(source).not.toMatch(/options: \["NEW"/);
  });

  it("no screen keeps its own list of lead statuses", async () => {
    // spawnSync, not execFileSync: grep exits 1 when nothing matches, which is the passing case.
    const { spawnSync } = await import("node:child_process");
    const result = spawnSync("/usr/bin/grep", ["-rlE", `"(QUALIFIED|CONTACTED)"`, "src/app", "src/components"], { cwd: process.cwd(), encoding: "utf8" });
    expect(result.stdout.trim()).toBe("");
  });
});
```

- [ ] **Step 2: Run it, expected failure**
  `npx vitest run tests/lead-status-pickers.test.ts -t "rule settings"` → the four files fail; the grep test lists them.

- [ ] **Step 3: Implementation** — in each file import `useLeadStatusOptions` from `@/hooks/use-lead-status-options`, then:

(a) `rule-builder.tsx`: in `LEAD_BASE_FIELDS` change the status entry's `options: ["NEW", "QUALIFIED", "LOST", "WON"]` to `options: []`. In `RuleBuilder`, after `const [form, setForm] = useState<any>({ … });` add `const statusOptions = useLeadStatusOptions(form.conditions);`, and change `const baseFields = form.entityType === "OPPORTUNITY" ? OPPORTUNITY_BASE_FIELDS : LEAD_BASE_FIELDS;` to

```tsx
    const baseFields = form.entityType === "OPPORTUNITY"
        ? OPPORTUNITY_BASE_FIELDS
        : LEAD_BASE_FIELDS.map((field) => (field.key === "status" ? { ...field, options: statusOptions } : field));
```

(b) `recommended-actions/page.tsx`: in `CONDITION_FIELDS.LEAD` change the status entry's options to `options: []`. In the component that has `const [form, setForm] = useState(EMPTY_RULE_FORM);` add

```tsx
    const statusOptions = useLeadStatusOptions(form);
    const conditionFields = (module: Module) => CONDITION_FIELDS[module].map((field) => (module === "LEAD" && field.key === "status" ? { ...field, options: statusOptions } : field));
```
and change both `fields={CONDITION_FIELDS[module]}` to `fields={conditionFields(module)}`. (If the two `ConditionBuilder`s sit in different components, add the two lines to each, using that component's rule state as `inUse`.)

(c) `gamification/page.tsx`: after `const [settings, setSettings] = useState<GamificationSettings>(…);` add `const statusOptions = useLeadStatusOptions({ settings, rules });`; in `conditionFields` the `lead.status` entry becomes `{ key: "lead.status", label: "Lead: Status", type: "select", options: statusOptions },`.

(d) `commission-rules/page.tsx`: after `const [form, setForm] = useState(emptyForm);` add `const statusOptions = useLeadStatusOptions(form);`; in `conditionFields` the `lead.status` entry becomes `{ key: "lead.status", label: "Lead Status", type: "select", options: statusOptions },`.

- [ ] **Step 4: Run it, expected pass**
  `npx vitest run tests/lead-status-pickers.test.ts tests/lead-status-options.test.ts tests/automation-status-check.test.ts` → pass.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean.
  - `/usr/bin/grep -rnE '"(QUALIFIED|CONTACTED)"' src/app src/components src/hooks` → only `src/hooks/use-lead-statuses.ts` / `src/lib/lead-statuses-store.ts` (A1-15's built-in fallback, shown only until the workspace's list loads).
  - Manual: each of the four settings screens → add a condition on Lead status → the workspace's statuses by name; a saved rule on an archived status shows "Name (archived)".

---

### Task A8-11: Recommended actions say what they do and link to what they created  (fixes: U15)

**Why:** The panel offers "Call this lead", "Send an email/WhatsApp/SMS", but Accept creates a task for the owner (deliberately: no message is sent by a click). The labels must say that, and after Accept the panel shows a link to the task (27_UI_DESIGN_STANDARD: never a toast alone for essential information). The server returns what it created so the panel can link to it; `/dashboard/tasks?taskId=<id>` already opens a task.

**Files:**
- Create `src/lib/next-best-action-labels.ts` (pure, shared by the panel and the server).
- Modify `src/lib/server/next-best-action.ts` (`respondToRecommendation`: keep `executeRecommendation`'s result; return `outcome`).
- Modify `src/components/next-best-action/nba-panel.tsx` (labels; after-accept status line with link).
- Tests: create `tests/next-best-action-labels.test.ts`; append to `tests/next-best-action.test.ts`.

**Interfaces:**
- Produces (`@/lib/next-best-action-labels`): `NBA_ACTION_LABELS: Record<string, string>`; `type NbaOutcome = { kind: "TASK" | "ACTIVITY" | "RECORD" | "NONE"; id: string | null; message: string; href: string | null; linkLabel: string | null }`; `nbaOutcomeFor(actionType: string, result: unknown): NbaOutcome`.
- `respondToRecommendation(…)` now returns the recommendation row plus `outcome?: NbaOutcome` (only for `ACCEPTED`). `ACTION_LABELS` stays exported from `nba-panel.tsx` (re-export) for `nba-pending-approvals-panel.tsx`.

- [ ] **Step 1: Write the failing tests**

Create `tests/next-best-action-labels.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NBA_ACTION_LABELS, nbaOutcomeFor } from "@/lib/next-best-action-labels";

describe("recommended actions say what really happens (U15)", () => {
  it("labels channel actions as the task they create", () => {
    expect(NBA_ACTION_LABELS.CALL_LEAD).toBe("Create a call task");
    expect(NBA_ACTION_LABELS.SEND_EMAIL).toBe("Create an email task");
    expect(NBA_ACTION_LABELS.SEND_WHATSAPP).toBe("Create a WhatsApp task");
    expect(NBA_ACTION_LABELS.SEND_SMS).toBe("Create an SMS task");
    expect(NBA_ACTION_LABELS.ESCALATE_TO_MANAGER).toBe("Create a task for the manager");
    expect(Object.values(NBA_ACTION_LABELS).join(" ")).not.toMatch(/Call this lead|Send an email|Send a WhatsApp|Send an SMS/);
  });

  it("describes a created task with a link to it", () => {
    expect(nbaOutcomeFor("CALL_LEAD", { id: "task-9", title: "Call Asha" })).toEqual({
      kind: "TASK", id: "task-9", message: 'Task created: "Call Asha".', href: "/dashboard/tasks?taskId=task-9", linkLabel: "Open task",
    });
  });

  it("describes other outcomes without a link", () => {
    expect(nbaOutcomeFor("SCHEDULE_ACTIVITY", { id: "act-1" })).toMatchObject({ kind: "ACTIVITY", href: null, message: "Activity scheduled." });
    expect(nbaOutcomeFor("ASSIGN_OWNER", { id: "lead-1" })).toMatchObject({ kind: "RECORD", href: null, message: "Owner changed." });
    expect(nbaOutcomeFor("DO_NOTHING", null)).toMatchObject({ kind: "NONE", href: null });
  });

  it("the panel uses these labels and shows the link after Accept", () => {
    const panel = readFileSync(join(process.cwd(), "src/components/next-best-action/nba-panel.tsx"), "utf8");
    expect(panel).toContain('from "@/lib/next-best-action-labels"');
    expect(panel).not.toContain("Call this lead");
    expect(panel).toMatch(/lastOutcome\.href/);
    expect(panel).toMatch(/role="status"/);
  });
});
```

Append to `tests/next-best-action.test.ts` (inside the `describe` that holds "executes CREATE_TASK, writes feedback…"):

```ts
  it("returns what accepting created, so the panel can link to the task (U15)", async () => {
    state.recommendations.push({
      id: "rec-call", tenantId: "tenant-1", recordType: "LEAD", recordId: "lead-1", ownerId: "rep-1",
      actionType: "CALL_LEAD", actionConfig: {}, status: "PENDING", reason: "No contact for 2 days",
    });
    const { respondToRecommendation } = await import("@/lib/server/next-best-action");
    const updated: any = await respondToRecommendation(TENANT_USER, "rec-call", { status: "ACCEPTED" });
    expect(updated.outcome).toEqual({
      kind: "TASK", id: "task-1", message: 'Task created: "Call Test Lead".', href: "/dashboard/tasks?taskId=task-1", linkLabel: "Open task",
    });
  });

  it("returns no outcome for a dismissal", async () => {
    state.recommendations.push({ id: "rec-d", tenantId: "tenant-1", recordType: "LEAD", recordId: "lead-1", ownerId: "rep-1", actionType: "CALL_LEAD", actionConfig: {}, status: "PENDING" });
    const { respondToRecommendation } = await import("@/lib/server/next-best-action");
    const updated: any = await respondToRecommendation(TENANT_USER, "rec-d", { status: "DISMISSED" });
    expect(updated.outcome).toBeUndefined();
  });
```
(The file's `createTaskForTenant` mock returns `{ id: "task-1", ...input }`, and the lead fixture is named "Test Lead".)

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/next-best-action-labels.test.ts tests/next-best-action.test.ts -t "U15|outcome|dismissal|really happens"` → module not found; `updated.outcome` is undefined for the accept.

- [ ] **Step 3: Implementation**

(a) Create `src/lib/next-best-action-labels.ts`:

```ts
// U15: what each recommended action really does when accepted (lib/server/next-best-action.ts
// executeRecommendation). Channel actions create a task for the owner -- the CRM never calls or
// messages a customer because a recommendation was clicked -- so they are labelled as tasks.
export const NBA_ACTION_LABELS: Record<string, string> = {
  CREATE_TASK: "Create a follow-up task",
  CALL_LEAD: "Create a call task",
  SEND_EMAIL: "Create an email task",
  SEND_WHATSAPP: "Create a WhatsApp task",
  SEND_SMS: "Create an SMS task",
  ASSIGN_OWNER: "Reassign the owner",
  ADD_TO_LIST: "Add to a list",
  UPDATE_FIELD: "Update a field",
  SCHEDULE_ACTIVITY: "Schedule an activity",
  ESCALATE_TO_MANAGER: "Create a task for the manager",
  DO_NOTHING: "No action needed",
};

export type NbaOutcome = {
  kind: "TASK" | "ACTIVITY" | "RECORD" | "NONE";
  id: string | null;
  message: string;
  href: string | null;
  linkLabel: string | null;
};

const TASK_ACTIONS = new Set(["CREATE_TASK", "CALL_LEAD", "SEND_EMAIL", "SEND_WHATSAPP", "SEND_SMS", "ESCALATE_TO_MANAGER"]);

// What accepting created or changed, for the panel's confirmation and its link.
export function nbaOutcomeFor(actionType: string, result: unknown): NbaOutcome {
  const row = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  const id = typeof row?.id === "string" ? row.id : null;
  if (TASK_ACTIONS.has(actionType) && id) {
    const title = typeof row?.title === "string" && row.title ? row.title : "Follow up";
    return { kind: "TASK", id, message: `Task created: "${title}".`, href: `/dashboard/tasks?taskId=${encodeURIComponent(id)}`, linkLabel: "Open task" };
  }
  if (actionType === "SCHEDULE_ACTIVITY") return { kind: "ACTIVITY", id, message: "Activity scheduled.", href: null, linkLabel: null };
  if (actionType === "ASSIGN_OWNER") return { kind: "RECORD", id, message: "Owner changed.", href: null, linkLabel: null };
  if (actionType === "UPDATE_FIELD") return { kind: "RECORD", id, message: "Field updated.", href: null, linkLabel: null };
  if (actionType === "ADD_TO_LIST") return { kind: "RECORD", id, message: "Added to the list.", href: null, linkLabel: null };
  return { kind: "NONE", id: null, message: "Marked as done.", href: null, linkLabel: null };
}
```

(b) `src/lib/server/next-best-action.ts`: import `nbaOutcomeFor, type NbaOutcome` from `@/lib/next-best-action-labels`. In `respondToRecommendation`:
- change `const data = claimed;` to `const data: Record<string, unknown> & { outcome?: NbaOutcome } = { ...claimed };`
- inside `if (input.status === "ACCEPTED") { try {`, change `await executeRecommendation(user, existing, record);` to

```ts
      // U15: what was created, so the panel can say so and link to it.
      data.outcome = nbaOutcomeFor(existing.actionType, await executeRecommendation(user, existing, record));
```
- the audit call keeps using `claimed` for its "after" value: change `createAuditLog(user as any, "UPDATE", "NBA_RECOMMENDATION", recommendationId, existing, data, …)` to pass `claimed` instead of `data`.

(c) `src/components/next-best-action/nba-panel.tsx`
- Replace the whole `export const ACTION_LABELS: Record<string, string> = { … };` with

```tsx
import { NBA_ACTION_LABELS, type NbaOutcome } from "@/lib/next-best-action-labels";
import Link from "next/link";

// U15: labels say what Accept really does (shared with the server's outcome text).
export const ACTION_LABELS = NBA_ACTION_LABELS;
```
  (move the two imports up with the others).
- State: `const [lastOutcome, setLastOutcome] = useState<NbaOutcome | null>(null);`
- In `respond`, replace the `await apiFetch(…respond…)` call and the `messages`/`toast.success` lines with:

```tsx
            const updated = await apiFetch<{ outcome?: NbaOutcome }>(`/next-best-action/recommendations/${id}/respond`, {
                method: "POST",
                body: JSON.stringify({ status, snoozedUntil }),
            });
            const messages: Record<string, string> = {
                SNOOZED: "Recommendation snoozed",
                DISMISSED: "Recommendation dismissed",
                NOT_USEFUL: "Thanks, we'll factor that in",
            };
            // After Accept, say what was created and keep a link to it on the panel.
            setLastOutcome(status === "ACCEPTED" ? updated?.outcome ?? null : null);
            toast.success(status === "ACCEPTED" ? updated?.outcome?.message ?? "Done" : messages[status]);
```
- Change `if (!moduleEnabled || loading || recommendations.length === 0) return null;` to `if (!moduleEnabled || loading || (recommendations.length === 0 && !lastOutcome)) return null;`
- Directly after the title row (`</div>` closing `mb-2 flex items-center gap-2`) add:

```tsx
            {lastOutcome ? (
                <p role="status" className="mb-2 rounded-md bg-muted px-2.5 py-1.5 text-xs">
                    {lastOutcome.message}{" "}
                    {lastOutcome.href ? <Link href={lastOutcome.href} className="font-semibold text-primary underline underline-offset-2">{lastOutcome.linkLabel}</Link> : null}
                </p>
            ) : null}
```
- `{ACTION_LABELS[rec.actionType] ?? rec.actionType}` stays (now the truthful labels).

- [ ] **Step 4: Run them, expected pass**
  `npx vitest run tests/next-best-action-labels.test.ts tests/next-best-action.test.ts` → pass (the existing "executes CREATE_TASK…" test still sees `status: "ACCEPTED"`).

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean (`nba-pending-approvals-panel.tsx` still imports `ACTION_LABELS`).
  - Manual: a lead with a "Call" recommendation shows "Create a call task"; Accept → toast `Task created: "Call <name>".` and the panel line with "Open task" → opens that task's editor on the Tasks page. Accepting the last recommendation leaves the panel showing the line (it doesn't vanish with the link).

---
### Task A8-12: A question's Pattern is enforced, safely  (fixes: U04 — part 4)

> **Amended after owner A8 decision 1** (new task): Min, Max **and Pattern** are enforced. Min/Max are already in A8-1. This task adds Pattern safely: the admin's pattern is checked when the form is saved or published (it must compile, be at most 200 characters, and avoid constructs that can make matching extremely slow); answers are checked on the server and in the browser by the same code; the Pattern box comes back with plain help text and an optional "message when it doesn't match".

**Why:** A pattern is a regular expression typed by a form editor and run on the server for every public submission. JavaScript's regex engine backtracks, so a pattern like `(a+)+$` on a 30-character answer can keep the server busy for minutes (ReDoS). Checked 2026-12-04: there is **no** linear-time engine in `node_modules` (no `re2`, no `re2-wasm`; `safe-regex-test` is an unrelated helper). `re2` is a native module, so it isn't added here (see Risks). Node 24's own linear engine needs the process flag `--enable-experimental-regexp-engine` on both web and worker, and is experimental, so it isn't used either. Instead, three limits together keep every accepted pattern fast:
1. **Pattern shape**, checked at save and publish and again before every use: at most 200 characters; it must compile; no back-references (`\1`, `\k<name>`) or look-arounds (`(?=`, `(?!`, `(?<=`, `(?<!`); **no nested repetition**: a repeated group may not contain a variable repeat (`*`, `+`, `?`, `{m,n}`) or a choice (`|`), and no group containing an open-ended repeat may be repeated at all (`(a+)+`, `(a|aa)*`, `(\d{1,3})+`, `(.*a){5}` are refused; `(\d{3}-){2}` and `(Mr|Mrs)\.?` are fine); at most 3 open-ended repeats in total; no repeat count above 100.
2. **Answer length**: a question with a pattern accepts at most 200 characters, checked before the pattern runs.
3. The pattern is matched against the **whole** answer (`^(?:pattern)$`, as an HTML `pattern` attribute does), compiled once and cached.

With no nested repetition and at most three open-ended repeats over at most 200 characters, the worst case is a few million simple steps (milliseconds). A stored pattern that fails the shape check (saved before this task) is **ignored**, the same way in the browser and on the server, never run.

**Files:**
- Modify `src/lib/forms/form-schema.ts` (A8-1): pattern constants, `formPatternProblem`, `formFieldsPatternProblem`, pattern check in `cleanAnswer`, `patternMessage` on `FormFieldLike.validation`.
- Modify `src/lib/repositories/forms-postgres.ts`: `updateFormForTenant` (when fields are saved) and `publishFormForTenant` (A2-7/A8-7 version).
- Modify `src/lib/server/http.ts` (`serverError`, one mapping).
- Modify `src/components/forms/form-editor.tsx`: `FormField.validation` type; the Pattern block of the field inspector.
- Tests: create `tests/form-pattern.test.ts`; append to `tests/forms-postgres.test.ts`.

**Interfaces:**
- Consumes: A8-1's `checkFormValues` / `cleanAnswer`; A2-8's admin-only saves (tests use an admin).
- Produces (`@/lib/forms/form-schema`): `FORM_PATTERN_MAX_LENGTH = 200`, `FORM_PATTERN_ANSWER_MAX_LENGTH = 200`, `FORM_PATTERN_MESSAGE_MAX_LENGTH = 150`; `formPatternProblem(pattern: unknown): string | null` (null = safe or empty); `formFieldsPatternProblem(fields): { fieldId: string; label: string; problem: string } | null`. Error `FORM_PATTERN_INVALID:<label>` with `userMessage` `Pattern on "<label>": <problem>` → 400 `USER_MESSAGE`.

- [ ] **Step 1: Write the failing tests**

Create `tests/form-pattern.test.ts`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFormValues, formFieldsPatternProblem, formPatternProblem } from "@/lib/forms/form-schema";

describe("safe patterns (owner A8 decision 1)", () => {
  it.each([
    "[A-Z]{5}[0-9]{4}[A-Z]",
    "\\d{6}",
    "(Mr|Mrs|Ms)\\.? .+",
    "[a-z]+(-[a-z]{2})?",
    "(\\d{3}-){2}\\d{4}",
    "[^@\\s]+@school\\.edu",
    "a*b*c*",
  ])("accepts %j", (pattern) => {
    expect(formPatternProblem(pattern)).toBeNull();
  });

  it.each([
    ["(a+)+", "A repeated group can't contain another repeat or a choice (|): checking answers could become very slow."],
    ["(a|aa)*", "A repeated group can't contain another repeat or a choice (|): checking answers could become very slow."],
    ["(\\d{1,3})+", "A repeated group can't contain another repeat or a choice (|): checking answers could become very slow."],
    ["(.*a){5}", "A repeated group can't contain another repeat or a choice (|): checking answers could become very slow."],
    ["((a|b)c)+", "A repeated group can't contain another repeat or a choice (|): checking answers could become very slow."],
    ["(a)\\1", "Back-references (\\1, \\k<name>) aren't allowed."],
    ["(?=a)a", "Look-aheads and look-behinds aren't allowed."],
    ["(?<!a)b", "Look-aheads and look-behinds aren't allowed."],
    ["a*b*c*d*", "Use at most 3 open-ended repeats (*, + or {n,})."],
    ["a{1,1000}", "A repeat count can be at most 100."],
    ["[a-", "This isn't a valid pattern."],
    ["x".repeat(201), "Use a pattern of 200 characters or fewer."],
  ])("refuses %j", (pattern, problem) => {
    expect(formPatternProblem(pattern)).toBe(problem);
  });

  it("treats an empty pattern as none", () => {
    expect(formPatternProblem("")).toBeNull();
    expect(formPatternProblem(undefined)).toBeNull();
  });

  it("names the question with a bad pattern or an over-long message", () => {
    expect(formFieldsPatternProblem([{ id: "a", label: "PAN", validation: { pattern: "(a+)+" } }])).toEqual({
      fieldId: "a", label: "PAN", problem: "A repeated group can't contain another repeat or a choice (|): checking answers could become very slow.",
    });
    expect(formFieldsPatternProblem([{ id: "a", label: "PAN", validation: { pattern: "\\d+", patternMessage: "x".repeat(151) } }])).toEqual({
      fieldId: "a", label: "PAN", problem: "Keep the pattern's message to 150 characters or fewer.",
    });
    expect(formFieldsPatternProblem([{ id: "a", label: "PAN", validation: { pattern: "\\d+" } }])).toBeNull();
  });
});

describe("answers are checked against the pattern (browser and server)", () => {
  const pan = { id: "pan", label: "PAN", type: "TEXT", mapping: "lead.pan", validation: { pattern: "[A-Z]{5}[0-9]{4}[A-Z]", patternMessage: "Enter a PAN like ABCDE1234F." } };

  it("matches the whole answer", () => {
    expect(checkFormValues({ fields: [pan] }, { pan: "ABCDE1234F" }).ok).toBe(true);
    expect(checkFormValues({ fields: [pan] }, { pan: "xABCDE1234Fx" }).fieldErrors).toEqual({ pan: "Enter a PAN like ABCDE1234F." });
  });

  it("uses a plain message when the form gives none", () => {
    const field = { ...pan, validation: { pattern: pan.validation.pattern } };
    expect(checkFormValues({ fields: [field] }, { pan: "abc" }).fieldErrors).toEqual({ pan: "Check the format of PAN." });
  });

  it("caps the answer's length before the pattern runs", () => {
    const field = { id: "t", label: "Code", type: "TEXTAREA", validation: { pattern: "[a-z ]+" } };
    expect(checkFormValues({ fields: [field] }, { t: "a".repeat(201) }).fieldErrors).toEqual({ t: "Use 200 characters or fewer." });
  });

  it("ignores a stored pattern that isn't safe (saved before patterns were checked)", () => {
    const field = { id: "t", label: "Code", type: "TEXT", validation: { pattern: "(a+)+$" } };
    expect(checkFormValues({ fields: [field] }, { t: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!" }).ok).toBe(true);
  });

  it("stays fast on the slowest accepted shape", () => {
    const field = { id: "t", label: "Code", type: "TEXT", validation: { pattern: "a*a*a*b" } };
    const started = Date.now();
    expect(checkFormValues({ fields: [field] }, { t: "a".repeat(200) }).ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("the builder shows Pattern with help, a message box and a live check", () => {
    const editor = readFileSync(join(process.cwd(), "src/components/forms/form-editor.tsx"), "utf8");
    expect(editor).toContain("field-editor-pattern-input");
    expect(editor).toContain("field-editor-pattern-message-input");
    expect(editor).toMatch(/formPatternProblem\(/);
  });
});
```

Append inside the top-level `describe` of `tests/forms-postgres.test.ts`:

```ts
  describe("a question's pattern must be safe to run (owner A8 decision 1)", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
    const badFields = [{ id: "pan", label: "PAN", type: "TEXT", validation: { pattern: "(a+)+" } }];
    const ROW = {
      id: "form-1", tenantId: "tenant-1", name: "Admissions", description: null, fields: [{ id: "f1", label: "Name" }], config: {}, isActive: true,
      submitButtonText: "Submit", successMessage: "Thanks", redirectUrl: null, spamProtection: true, rateLimit: 10, duplicateAction: "CREATE",
      theme: "default", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, publishedVersion: 1, createdBy: "admin-1",
      draft: { fields: badFields, config: {} },
    };
    const formWrites = () => queryOneMock.mock.calls.filter((call) => /^update "Form" set (?!draft)/.test(String(call[0])));

    beforeEach(() => {
      queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('"Form"') ? ROW : null));
      queryMock.mockResolvedValue([]);
      executeMock.mockResolvedValue(1);
    });

    it("refuses to save fields with an unsafe pattern, naming the question", async () => {
      const { updateFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(updateFormForTenant(admin, "form-1", { config: { fields: badFields } })).rejects.toMatchObject({
        message: "FORM_PATTERN_INVALID:PAN",
        userMessage: 'Pattern on "PAN": A repeated group can\'t contain another repeat or a choice (|): checking answers could become very slow.',
      });
      expect(formWrites()).toHaveLength(0);
    });

    it("refuses to publish a draft with one", async () => {
      const { publishFormForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(publishFormForTenant(admin, "form-1")).rejects.toThrow("FORM_PATTERN_INVALID:PAN");
    });

    it("still saves a draft while it's being typed (a draft is never public)", async () => {
      const { saveFormDraftForTenant } = await import("@/lib/repositories/forms-postgres");
      await expect(saveFormDraftForTenant(admin, "form-1", { fields: badFields, config: {} })).resolves.toBeDefined();
    });
  });
```

- [ ] **Step 2: Run them, expected failure**
  `npx vitest run tests/form-pattern.test.ts tests/forms-postgres.test.ts -t "pattern"` → `formPatternProblem` / `formFieldsPatternProblem` aren't exported; the PAN answers pass unchecked; save and publish resolve; the builder has no message box.

- [ ] **Step 3: Implementation**

(a) `src/lib/forms/form-schema.ts`
- In `FormFieldLike`, change `validation?:` to `validation?: { min?: number | null; max?: number | null; pattern?: string | null; patternMessage?: string | null } | null;`.
- After `FORM_ANSWER_MAX_LENGTH` add:

```ts
// Owner A8 decision 1: a question's Pattern is enforced -- safely. JavaScript's regex engine
// backtracks and no linear-time engine is installed, so a pattern is accepted only in a shape that
// can't blow up: short, no back-references or look-arounds, no repetition inside a repeated group,
// few open-ended repeats; and the answer it runs on is capped. A stored pattern that fails these
// checks (saved before they existed) is ignored, never run -- the same in the browser and on the server.
export const FORM_PATTERN_MAX_LENGTH = 200;
export const FORM_PATTERN_ANSWER_MAX_LENGTH = 200;
export const FORM_PATTERN_MESSAGE_MAX_LENGTH = 150;
const MAX_OPEN_ENDED_REPEATS = 3;
const MAX_REPEAT_COUNT = 100;
const NESTED_REPEAT = "A repeated group can't contain another repeat or a choice (|): checking answers could become very slow.";

type Repeat = { length: number; openEnded: boolean; variable: boolean; max: number };

// The repeat (quantifier) starting at `index`, if any: *, +, ?, {n}, {n,}, {n,m}, each optionally
// followed by ? (lazy). {n} repeats a fixed number of times, so it can't be ambiguous.
function repeatAt(pattern: string, index: number): Repeat | null {
  const char = pattern[index];
  const lazy = (end: number) => (pattern[end] === "?" ? 1 : 0);
  if (char === "*" || char === "+") return { length: 1 + lazy(index + 1), openEnded: true, variable: true, max: Number.POSITIVE_INFINITY };
  if (char === "?") return { length: 1 + lazy(index + 1), openEnded: false, variable: true, max: 1 };
  if (char !== "{") return null;
  const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(index));
  if (!match) return null;
  const min = Number(match[1]);
  const hasComma = match[2] !== undefined;
  const max = !hasComma ? min : match[3] === "" ? Number.POSITIVE_INFINITY : Number(match[3]);
  return { length: match[0].length + lazy(index + match[0].length), openEnded: max === Number.POSITIVE_INFINITY, variable: hasComma, max };
}

export function formPatternProblem(pattern: unknown): string | null {
  if (pattern === undefined || pattern === null || pattern === "") return null;
  if (typeof pattern !== "string") return "This isn't a valid pattern.";
  if (pattern.length > FORM_PATTERN_MAX_LENGTH) return `Use a pattern of ${FORM_PATTERN_MAX_LENGTH} characters or fewer.`;
  try {
    new RegExp(`^(?:${pattern})$`);
  } catch {
    return "This isn't a valid pattern.";
  }
  type Group = { variable: boolean; openEnded: boolean; choice: boolean };
  const groups: Group[] = [{ variable: false, openEnded: false, choice: false }];
  let openEnded = 0;
  let inClass = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    const top = groups[groups.length - 1];
    if (char === "\\") {
      const next = pattern[index + 1] ?? "";
      if (!inClass && (/[1-9]/.test(next) || next === "k")) return "Back-references (\\1, \\k<name>) aren't allowed.";
      index++;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      if (pattern[index + 1] === "?") {
        const kind = pattern.slice(index + 2, index + 4);
        if (kind.startsWith("=") || kind.startsWith("!") || kind === "<=" || kind === "<!") return "Look-aheads and look-behinds aren't allowed.";
        // (?:…) or a named group (?<name>…): skip the marker so its "?" isn't read as a repeat.
        index = kind.startsWith(":") ? index + 2 : pattern.indexOf(">", index);
      }
      groups.push({ variable: false, openEnded: false, choice: false });
      continue;
    }
    if (char === "|") {
      top.choice = true;
      continue;
    }
    if (char === ")") {
      const group = groups.pop()!;
      const parent = groups[groups.length - 1];
      const repeat = repeatAt(pattern, index + 1);
      // (a+)+, (a|aa)*, (\d{1,3})+ and (.*a){5} can each match one answer in a huge number of
      // ways; a fixed count such as (\d{3}-){2} or an optional group such as (-[a-z]{2})? can't.
      // Refused: a group with an open-ended repeat inside that is repeated at all, or a group with a
      // variable repeat or a choice inside that is repeated a variable number of times (max > 1).
      if (repeat && (group.openEnded || (repeat.variable && repeat.max > 1 && (group.variable || group.choice)))) return NESTED_REPEAT;
      parent.variable ||= group.variable;
      parent.openEnded ||= group.openEnded;
      parent.choice ||= group.choice;
      continue;
    }
    const repeat = repeatAt(pattern, index);
    if (repeat) {
      if (repeat.max !== Number.POSITIVE_INFINITY && repeat.max > MAX_REPEAT_COUNT) return `A repeat count can be at most ${MAX_REPEAT_COUNT}.`;
      if (repeat.openEnded) openEnded++;
      top.variable ||= repeat.variable;
      top.openEnded ||= repeat.openEnded;
      index += repeat.length - 1;
    }
  }
  if (openEnded > MAX_OPEN_ENDED_REPEATS) return `Use at most ${MAX_OPEN_ENDED_REPEATS} open-ended repeats (*, + or {n,}).`;
  return null;
}

// The first question whose pattern (or its message) can't be saved; for the save and publish checks.
export function formFieldsPatternProblem(fields: FormFieldLike[]): { fieldId: string; label: string; problem: string } | null {
  for (const field of Array.isArray(fields) ? fields : []) {
    const problem = formPatternProblem(field?.validation?.pattern);
    const label = field?.label || "A question";
    if (problem) return { fieldId: field.id, label, problem };
    const message = field?.validation?.patternMessage;
    if (typeof message === "string" && message.trim().length > FORM_PATTERN_MESSAGE_MAX_LENGTH) {
      return { fieldId: field.id, label, problem: `Keep the pattern's message to ${FORM_PATTERN_MESSAGE_MAX_LENGTH} characters or fewer.` };
    }
  }
  return null;
}

const compiledPatterns = new Map<string, RegExp>();

// The question's pattern, compiled once, or null when it has none or it isn't safe to run.
function safePattern(field: FormFieldLike): RegExp | null {
  const pattern = field.validation?.pattern;
  if (typeof pattern !== "string" || pattern === "" || formPatternProblem(pattern)) return null;
  let compiled = compiledPatterns.get(pattern);
  if (!compiled) {
    compiled = new RegExp(`^(?:${pattern})$`);
    if (compiledPatterns.size > 500) compiledPatterns.clear();
    compiledPatterns.set(pattern, compiled);
  }
  return compiled;
}

const PATTERN_KINDS: FormFieldKind[] = ["text", "textarea", "email", "url", "hidden"];
```
- In `cleanAnswer`, directly before the final `return { value: text };` add:

```ts
  // Owner A8 decision 1: the question's own pattern, on the whole answer, with the answer capped first.
  const pattern = PATTERN_KINDS.includes(kind) ? safePattern(field) : null;
  if (pattern) {
    if (text.length > FORM_PATTERN_ANSWER_MAX_LENGTH) return { error: `Use ${FORM_PATTERN_ANSWER_MAX_LENGTH} characters or fewer.` };
    if (!pattern.test(text)) {
      const message = typeof field.validation?.patternMessage === "string" ? field.validation.patternMessage.trim().slice(0, FORM_PATTERN_MESSAGE_MAX_LENGTH) : "";
      return { error: message || `Check the format of ${field.label || "this answer"}.` };
    }
  }
```
  Also move the length cap for pattern questions ahead of the general one: in `cleanAnswer`, change the `const max = …` line to

```ts
  const kindMax = PATTERN_KINDS.includes(kind) && safePattern(field) ? Math.min(FORM_ANSWER_MAX_LENGTH[kind], FORM_PATTERN_ANSWER_MAX_LENGTH) : FORM_ANSWER_MAX_LENGTH[kind];
  const max = ownMax !== null && ownMax > 0 ? Math.min(ownMax, kindMax) : kindMax;
```
  (so a 201-character answer to a pattern question gets "Use 200 characters or fewer." before the pattern runs).

(b) `src/lib/repositories/forms-postgres.ts` — add `formFieldsPatternProblem` to the `@/lib/forms/form-schema` import, and above `updateFormForTenant`:

```ts
// Owner A8 decision 1: a pattern goes live only if it is safe to run (lib/forms/form-schema.ts).
// Draft autosave isn't checked (a draft is never public and is checked again at publish).
function assertFormPatternsSafe(fields: unknown) {
  const problem = formFieldsPatternProblem(Array.isArray(fields) ? (fields as any[]) : []);
  if (problem) throw Object.assign(new Error(`FORM_PATTERN_INVALID:${problem.label}`), { userMessage: `Pattern on "${problem.label}": ${problem.problem}` });
}
```
  - `updateFormForTenant`: before `const tenant = tenantWhere(user, 2);` add `if (config.fields !== undefined || payload.fields !== undefined) assertFormPatternsSafe(config.fields ?? payload.fields);` (before the transaction, so nothing is written).
  - `publishFormForTenant`: after `if (!content.fields.length) throw new Error("FORM_HAS_NO_FIELDS");` add `assertFormPatternsSafe(content.fields);`.

(c) `src/lib/server/http.ts`, in `serverError` next to the other form lines:

```ts
  // Forms (owner A8 decision 1): a question's pattern that isn't safe to run.
  if (error instanceof Error && error.message.startsWith("FORM_PATTERN_INVALID:")) {
    return userMessage((error as any).userMessage ?? "A question's pattern can't be used. Change it, then save again.", 400);
  }
```
  (e.g. `Pattern on "PAN": A repeated group can't contain another repeat or a choice (|): checking answers could become very slow.`).

(d) `src/components/forms/form-editor.tsx`
- `FormField.validation` type: add `patternMessage?: string;`.
- Import `formPatternProblem` from `@/lib/forms/form-schema`.
- Replace the Pattern block (the `<div className="mt-3 space-y-1.5">` with `field-editor-pattern-input`) with:

```tsx
                                        <div className="mt-3 space-y-1.5">
                                            <Label htmlFor="field-editor-pattern-input">Pattern (optional)</Label>
                                            <Input
                                                id="field-editor-pattern-input"
                                                aria-describedby="field-editor-pattern-help"
                                                maxLength={200}
                                                value={selectedField.validation?.pattern ?? ''}
                                                onChange={e => updateField(selectedField.id, {
                                                    validation: { ...selectedField.validation, pattern: e.target.value }
                                                })}
                                            />
                                            <p id="field-editor-pattern-help" className="text-xs text-muted-foreground">
                                                The whole answer must match this regular expression, for example [A-Z]{"{5}"}[0-9]{"{4}"}[A-Z] for a PAN. Up to 200 characters. Patterns that could make checking slow (a repeated group that repeats inside, look-arounds, back-references) can't be used. Answers to this question are limited to 200 characters.
                                            </p>
                                            {formPatternProblem(selectedField.validation?.pattern) ? (
                                                <p className="text-xs text-destructive" role="alert">{formPatternProblem(selectedField.validation?.pattern)} The form can&apos;t be published with this pattern.</p>
                                            ) : null}
                                        </div>
                                        <div className="mt-3 space-y-1.5">
                                            <Label htmlFor="field-editor-pattern-message-input">Message when the answer doesn&apos;t match (optional)</Label>
                                            <Input
                                                id="field-editor-pattern-message-input"
                                                maxLength={150}
                                                placeholder={`Check the format of ${selectedField.label || 'this answer'}.`}
                                                value={selectedField.validation?.patternMessage ?? ''}
                                                onChange={e => updateField(selectedField.id, {
                                                    validation: { ...selectedField.validation, patternMessage: e.target.value }
                                                })}
                                            />
                                        </div>
```

- [ ] **Step 4: Run tests, expected pass**
  `npx vitest run tests/form-pattern.test.ts tests/form-schema.test.ts tests/forms-postgres.test.ts tests/form-renderers-share-rules.test.ts` → pass. If a "refuses" case returns a different message, fix the code, not the test: each message is what the builder shows.

- [ ] **Step 5: Verify**
  - `npx tsc --noEmit -p .`, `npm run lint:crm` → clean. `npx tsx scripts/form-save-smoke.ts`, `npx tsx scripts/form-drafts-smoke.ts` → pass.
  - Before deploy, list the patterns that will start being enforced (they never were): `select f.name, q->>'label' as question, q->'validation'->>'pattern' as pattern from "Form" f, jsonb_array_elements(f.fields) q where f."deletedAt" is null and coalesce(q->'validation'->>'pattern', '') <> '';` Check each with `formPatternProblem` (a one-line `npx tsx -e` script) and tell the customer which ones will be ignored (unsafe) and which will now be checked.
  - Manual: a "PAN" question with pattern `[A-Z]{5}[0-9]{4}[A-Z]` and message "Enter a PAN like ABCDE1234F." → the public form refuses `abcde` with that message under the question; typing `(a+)+` in the builder shows the red line, and Publish answers `Pattern on "PAN": A repeated group …`.

---

## Decisions needed from the owner

All three A8 decisions were answered on 2026-12-04; nothing is open.

1. **Validation Min / Max / Pattern (A8-1, A8-3, A8-12).**
   > **Amended after owner A8 decision 1:** enforce all three. Min/Max: A8-1 (number: the value range; text: the number of characters). Pattern: A8-12. It is checked when the form is saved or published (compiles, at most 200 characters, no nested repetition, look-arounds or back-references, at most 3 open-ended repeats, no repeat count over 100). It runs on the server and in the browser through the same shared module, on answers capped at 200 characters. The Pattern box stays, with help text and an optional "message when the answer doesn't match". No linear-time regex engine is installed (checked: no `re2` / `re2-wasm` in `node_modules`), and none is added (see Risks).

2. **Who counts as "already a lead" on a form (A8-4).**
   > **Amended after owner A8 decision 2:** the workspace's own duplicate rules for leads (Settings → Duplicates), applied exactly as the `lead_duplicate_rules` trigger applies them. Fallback when a workspace has no enabled lead rule: the email, then the phone only when the submission has no email. The builder's help text says this. Create / Update / Skip keep their decided meaning; under a BLOCK rule "Create a new lead" keeps the existing lead, because the database would refuse the second one.

3. **Timeline note for Update as well as Skip (A8-4).**
   > **Amended after owner A8 decision 3:** both, as planned.

## Risks / notes

**Ordering relative to other sections**
- **A2 first.** A8-2 edits A2-5's `writeFormSubmission` call sites, A2-6's `submitContextualForm`, A2-9's `publicFormView` and the A2-10 version of `submitPublicForm` (validation runs after the honeypot, so bots still get a normal success). A8-4 edits A2-5's existing-lead block and its UPDATE branch, and uses A3-1's `bestEffort` (imported into forms-postgres by A2-3). Do A8-1…A8-5 after A2-11.
- **A8-2 and A8-3 release together.** With only A8-2, the old renderer can send values the server now refuses (a custom-field dropdown typed as free text, or an answer for a field the old renderer treated as visible); with only A8-3 nothing is enforced.
- **A8-7…A8-10 after A1-15** (they use its final `useLeadStatuses()`, including archived statuses with `isActive: false`). **A8-8 after A3-4** (its three calls go next to A3-4's).
- A8-6 and A8-11 have no dependencies.
- **Migration 0157** belongs to A8-4 only. It drops and recreates a partial unique index on `ActivityType`; it is quick on any realistic table. Rollback: recreate the index with the 0141 list (only if no `FORM_SUBMISSION` duplicates exist; there can't be any while the index is in place).

**Conflicts found with already-written tasks (fix while executing them)**
- **A2-5 predates the owner's phone standardisation.** Its `writeFormSubmission` stores `text(leadData.phone)` without `tenantPhoneForStorage`, and its UPDATE branch no longer clears `phoneReviewReason`. After A8-2 the phone reaching it is already normalised by the shared validator. When executing A2-5, also keep `updatePayload.phoneReviewReason = null` whenever the phone is set in the UPDATE branch (today's code does this).
- **A2-9's `publicFormView` drops `config.defaultPhoneCountry`**, which the public phone input uses. A8-2 Step 3(e) restores it; if A2-9 has not been executed yet, add the parameter while doing A2-9.
- **Migration numbers.** The owner's phone work already used `0148_phone_standardization.sql`, which `PHASE_A_STOP_SHIP_PLAN.md` reserves for A1. This section uses 0157 as instructed; the coordinator should renumber A1's migrations.
- A2-7's tests (and A8-5's) call `updateFormForTenant` in `tests/forms-postgres.test.ts`, whose `@/lib/db/query` mock has no `jsonbParam`; add it once (A8-5 Step 1 says how).

**Amended after owner A8 decisions 1 and 2**
- **No linear-time regex engine (A8-12).** Checked 2026-12-04: neither `re2` nor `re2-wasm` is in `node_modules`. `re2` is a native C++ addon: it would have to be built for the VPS image and for CI, and installed with `npm run lockfile:update` (never plain `npm install`). It is **not** added in phase A. Safety comes from the pattern-shape check, the 200-character answer cap and the full-match anchor. If customers need patterns the shape check refuses (for example `(\d{1,3})+`), adding `re2` (or `re2-wasm`, which isn't native but is slower to load) is a phase-C option. Node 24's experimental linear engine (`--enable-experimental-regexp-engine` and the `l` flag) would need a process flag on web and worker; not used.
- **The shape check is conservative.** It refuses some patterns that are actually safe (any repeated group containing a variable repeat or `|`). The builder says why at once, so admins can rewrite them (e.g. `(\d{1,3})+` → `[0-9]+`).
- **Patterns already stored start to apply (A8-12).** Before this they were never checked anywhere. List them before deploy (query in A8-12 Step 5). Safe ones are enforced from the deploy; unsafe ones are ignored until an admin fixes them, and saving or publishing that form then asks for a fix.
- **Duplicate rules now also decide form duplicates (A8-4).** A workspace that set up rules for imports or manual entry (say "Same name and company", WARN) will see forms match on those rules too. Each rule needs all its fields in the submission, so a rule on a field the form doesn't ask for never matches a form submission, and with any enabled rule there is no email fallback. Tell launch customers to review Settings → Duplicates; list per workspace: `select t.name, r.name, r.fields, r.action from "DuplicateRule" r join "Tenant" t on t.id = r."tenantId" where r.entity = 'Lead' and r.enabled order by 1, 2;`.
- **BLOCK rules and forms (A8-4).** Before this, a public form could fail with a 500 (and lose the enquiry) when its new lead hit a BLOCK rule. "Create a new lead" now keeps the existing lead in that case, and the lead update in "Update" mode runs in a savepoint, so a BLOCK rule refusing it never loses the submission.
- **Keeping TypeScript and SQL in step (A8-4).** `src/lib/lead-identity.ts` reproduces `crm_duplicate_key` / `crm_duplicate_field_sql` from migrations 0116/0117. Any later migration that changes the trigger's normalisation must change that file too; the comment at its top says so.
- **Performance (A8-4).** The rule queries use the 0117 expression indexes for email, phone, name and company. A rule made only of `source` and/or `status` (low selectivity, no index of its own) scans the workspace's leads once per submission, which is the same cost the trigger already pays on every lead insert.

**Behaviour to tell customers about (deploy group 2, with A2)**
- Forms whose **required** questions were sometimes bypassed (API posts, old embedded copies of the page) now refuse those posts with 400. Embeds that post their own HTML form to the submit URL must send every required answer.
- A "Phone" or `lead.phone` question with an unreadable number now refuses the submission with the phone message (today the server already refuses it with a generic error; now it is shown under the question).
- A text question mapped to the lead's email is checked as an email.
- **Forms set to "Always create new lead"** start creating a second lead for a returning person (they attached to the first one before). Workspaces that relied on the old behaviour should switch those forms to "Keep the existing lead as it is". List them before deploy: `select f.name, t.name from "Form" f join "Tenant" t on t.id = f."tenantId" where coalesce(f.config->>'duplicateAction', f."duplicateAction") = 'CREATE' and f."deletedAt" is null;`.
- The Duplicates figure starts counting from the deploy; older submissions stay `isDuplicate = false` (no backfill: the old lookup didn't record what matched).
- A lead-status question offering a status the workspace doesn't have can't be published until "Use the current statuses" is clicked (A8-7). Existing published forms keep working.
- An automation whose update step sets an unknown or archived lead status can no longer be published or saved live (A8-8). Such automations already failed every run. Before deploy, list them with A3-5's audit script, or: `select a.name from "AutomationV2" a where a.workflow::text ~ '"field":\s*"(lead\.)?status"';` and check each value against Settings → Lead statuses.

**Design notes**
- **Visibility repeats until stable** (A8-1). A form whose conditions contradict each other (A shows B, B hides A) is evaluated for at most N+1 rounds; browser and server can then disagree only on that broken form. The publish step could warn about such cycles later; not in phase A.
- **The contextual panel's "edit an existing record" path** (PATCH to `/api/leads/:id` etc.) is validated by those record routes, not by A8-1; only fills sent to `/api/form-fills` go through `checkFormSubmission`. Both use the same visibility, so a hidden required question never blocks either.
- **Status filters are not checked on the server** (lists, Smart Views, reports, assignment/commission/gamification/recommendation conditions). An unknown status in a filter or condition matches nothing and changes no data; the pickers now show the workspace's statuses and mark archived ones. Writes of a status were already validated (`resolveLeadStatusForWrite`), and A8-7/A8-8 add the two saved configs that *write* a status (form status options, automation update steps).
- **A1-15's built-in fallback** (`LEAD_STATUS_FALLBACK`) is shown until the workspace's list loads, so for a moment a picker can show the five built-in statuses. A saved config is never rewritten from it.
- **Hooks in A8-9/A8-10:** each `useLeadStatusOptions(…)` call goes with the component's other hooks, before any early `return` (React's rules of hooks; `npm run lint:crm` catches a mistake).
- **U07 is a future feature.** "Notification emails" is hidden, not built. Stored addresses stay in `Form.config.notificationEmails` untouched, so a later task (send after commit through the outbox, validated recipients, retries, a template) can use them without asking customers again.
- **Recommended actions still don't send anything** (A8-11). A "Send email" that opens a composer is a later choice; the label now matches the task it creates.
- **The quick preview** (A8-6) is lead-only. The hover previews used on the Tasks and Opportunities lists are a separate component (`record-preview-popover.tsx`) and are unchanged.
- No git steps. After the last task run `npx tsc --noEmit -p .`, `npm run lint:crm`, `npm run test` and every `scripts/*-smoke.ts`.
