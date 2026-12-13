# Phase A — Section D: Contextual prefill (C1, C2, C3, C5, C10) and the demo workspace

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to carry out this plan task by task. Steps use checkbox (`- [ ]`) syntax. **Don't commit or push:** the owner commits and pushes himself.

> Plan only, written 2026-12-05 against the working tree, where A9 (phones: E.164, `phoneCountryCode`/`phoneNational`, `src/lib/phone*.ts`, `PhoneInput`, `<PhoneText>`, tokens) and A1-1…A1-3 / A6-1 (admin means "Admin & Settings = Full", `src/lib/tenant-admin.ts`; SCIM; admin-only settings) are already built. Every line range below was read on 2026-12-05. Later phase-A tasks change some of the same files; find code by function name and read the current file before editing. Searches use `/usr/bin/grep`.

**Goal**
- **Part 1 (P tasks):** a record's context travels with every "create" and every call, so a counsellor never types the same student twice:
  - the header Create menu knows the lead, opportunity, case or application on screen;
  - lead pickers search the whole workspace;
  - call outcomes are tied to the call that just ended;
  - applications start from the lead or opportunity, prefilled;
  - cases from an opportunity carry the student's contact details, with type and priority.
- **Part 2 (D tasks):** one command builds (or rebuilds) a realistic, separate demo workspace, "Unnati Demo University", locally or on production, without touching any other workspace and without sending anything to anyone.

**Tech stack:** Next.js 16.4 App Router, React 19, Node 24, Postgres (`pg`), vitest (node environment, no jsdom: UI is covered by tests of extracted pure helpers plus a written manual check), real-database smoke scripts run with `npx tsx scripts/<name>-smoke.ts`.

## Section summary

| Task | What | Fixes | Effort |
|---|---|---|---|
| **P1** | `contextualRecord()` knows lead, opportunity, case and application pages; `expandRecordDefaults()` turns the loaded record into create defaults (lead, opportunity, owner, requester); `useRecordContext()` hook | C1 | S (2 h) |
| **P2** | Record picker helpers exported and tested; the opportunity form picks its lead with the searchable `RecordPicker` (resolves a preselected id on its own) | C2, UX-37 | S (2 h) |
| **P3** | Test workflow, Simulate distribution and the assignment-rule builder's "simulate" pick their record with `RecordPicker` (the rule builder's sample list was always empty) | C2 | S (3 h) |
| **P4** | `RecordMultiPicker`; Enroll records uses it; smart-view filters on Lead/Opportunity become a searchable `record` filter type (no more 300-row lists) | C2 | M (4 h) |
| **P5** | Case create on the server: requester name/email/phone filled from the linked lead (or the opportunity's lead), the lead filled from the opportunity, type/priority checked against the workspace; new `GET /api/cases/options` for non-admins | C10 | S (3 h) |
| **P6** | Case dialog: Type and Priority selects with the workspace defaults, requester phone; opportunity page passes the lead's contact details | C10 | S (3 h) |
| **P7** | Applications on the server: owner = the lead's owner (else the opportunity's, else the creator); options return the program implied by the opportunity's type; record carries the opportunity title | C5 | S (3 h) |
| **P8** | `CreateApplicationDialog` extracted from the Applications page, prefilled (lead, opportunity, program, owner) with auto-pick when only one choice exists; "Start application" on lead and opportunity pages | C5, UX-6 | M (5 h) |
| **P9** | Application record links back to the lead and opportunity, with Call and WhatsApp | C5, UX-56 (part) | S (2 h) |
| **P10** | Header Create menu: Opportunity carries the lead; Activity and Task carry the opportunity **and** its lead; Case and Application added and prefilled from the current record; the command palette uses the same defaults | C1 | S (2 h) |
| **P11** | Telephony server: one client-safe call-status module; `GET …/call-logs/[id]` (status of a call you may see); `POST …/call-logs/[id]/link` (link an unmatched call to a lead); "Log outcome" with a `callLogId` fills lead, opportunity and activity from the call and links an unmatched call | C3, UX-11 | M (4 h) |
| **P12** | Click-to-call returns the call id; an active-call tracker watches the call and opens **Log outcome** prefilled (call, record, disposition group, suggested outcome) when it ends | C3, UX-11 | M (5 h) |
| **P13** | Incoming-call popup gets **Log outcome**; a lead created from the popup is linked to the call; call-center rows get **Log outcome**, missed calls get **Call back** | C3, UX-11 | M (4 h) |
| **P14** | Real-database smoke for the P server changes (`scripts/contextual-prefill-smoke.ts`) | — | S (3 h) |
| **D1** | Demo config and safety: fixed workspace id and name, CLI flags, "not localhost needs `--confirm-production`", password check against the workspace policy, module selection (`scripts/demo/config.ts`) | Part 2 | S (2 h) |
| **D2** | Deterministic Indian admissions data generator (names, valid +91 mobiles via the A9 helpers, emails, cities, sources, courses, "University N" titles) (`scripts/demo/data.ts`) | Part 2 | S (3 h) |
| **D3** | Safe wipe of **only** the demo workspace, in dependency order, ledger triggers handled, files removed (`scripts/demo/wipe.ts`) | Part 2 | M (4 h) |
| **D4** | Workspace, settings, safety limits and people: admin, admissions head, 3 counsellors, partner (`scripts/demo/people.ts`; `createTenantWithAdmin` accepts a fixed id) | Part 2 | M (4 h) |
| **D5** | Configuration: admissions lead statuses, custom fields, activity types, catalog (University 1–8, programs, intakes, fees, eligibility, stages, checklists), one opportunity type per university, dispositions, case setup (`scripts/demo/setup.ts`) | Part 2 | M (5 h) |
| **D6** | ~300 leads through `createLeadForTenant`, owned by counsellors, spread over 90 days (`scripts/demo/leads.ts`) | Part 2 | S (3 h) |
| **D7** | ~120 opportunities "University N – Program 2026" across stages with INR amounts and close dates (`scripts/demo/opportunities.ts`) | Part 2 | S (3 h) |
| **D8** | ~600 activities, calls (with durations and dispositions), tasks (incl. overdue) and notes over 90 days (`scripts/demo/activity.ts`) | Part 2 | M (5 h) |
| **D9** | Applications with documents and eligibility; service-desk cases with SLA (met, at risk, breached); knowledge base (`scripts/demo/service.ts`) | Part 2 | M (5 h) |
| **D10** | Partner with commissions, payout cycle, payouts and an invoice; gamification points, badges and leaderboard (`scripts/demo/partners.ts`) | Part 2 | M (5 h) |
| **D11** | Marketing campaigns with history (no sends), a journey, automations (drafts + one safe live), forms with submissions, reports, dashboards, saved views, lists, assignment rules, scoring rules (`scripts/demo/growth.ts`) | Part 2 | M (6 h) |
| **D12** | `scripts/demo-workspace.ts` runner, `npm run demo:seed` / `demo:reset`, credential print-out, old script marked superseded | Part 2 | S (3 h) |
| **D13** | `scripts/demo-seed-smoke.ts`: seed (small size) into a separate smoke workspace, check counts, sign in as every user through the real login route, wipe | Part 2 | S (3 h) |

**Total effort:** P1–P14 about **45 h (5.5–6 developer-days)**; D1–D13 about **51 h (6–6.5 developer-days)**; together **≈ 12 developer-days**.

**Migrations:** **none.** Nothing here needs a schema change (the numbers 0164–0165 stay free). D4 adds an optional `tenantId` argument to `createTenantWithAdmin` (code only).

**Order:** P1 → P2 → P3 → P4 → P5 → P6 → P7 → P8 → P9 → P10 → P11 → P12 → P13 → P14, then D1 → D2 → D3 → D4 → D5 → D6 → D7 → D8 → D9 → D10 → D11 → D12 → D13. The demo seed runs after the P tasks so its applications get "owner = record owner" (P7) and its cases get requesters from their leads (P5). P10 needs P1, P6 and P8. P12 and P13 need P11.

**Against the rest of phase A:** no conflicts with deploy order. Touch points:
- A6-2b/A6-3a also edit `buildClickToCallPayloadForTenant` (`src/lib/server/crm.ts`); P12 only reads its existing `callLogId` result field, so either order works.
- A5-8 will create `src/lib/module-availability.ts` (`NOT_BUILT_MODULE_KEYS`). D1 keeps its own list of modules to switch off and, if A5-8 has landed when D1 is built, imports `NOT_BUILT_MODULE_KEYS` instead (D1 Step 3 shows both).
- A7 (activity history) changes `createActivityForTenant`/`createTaskForTenant` audit rows; D8 calls them through their public signatures only.

**What the owner will see**
- On a lead: Create › Opportunity opens with the lead chosen; Create › Case opens with the student's name, email and phone; More › **Start application** opens with the lead, its open opportunity and the program already chosen (and the only stage/course/intake picked when there is one).
- On an opportunity: Create › Activity and Task show the opportunity **and** its lead; Create › Case carries the student's contact details; **Start application** picks the program from the opportunity type.
- On a case or application page: Create › Activity/Task/Opportunity carry its lead (and opportunity).
- Every lead picker (opportunity form, test workflow, simulate distribution, rule builder, enroll records, smart-view filters) searches the whole workspace and shows a preselected lead by name.
- After a click-to-call: a small "On a call" chip; when the call ends, **Log outcome** opens with the call, the record, the disposition group and a suggested outcome filled in. The incoming-call popup has **Log outcome**; a lead created from it is linked to the call. Missed calls in the call center have **Call back**.
- An application page shows "Lead: <name>" and "Opportunity: <title>" as links, with Call and WhatsApp.
- `npm run demo:seed` prints, at the end:

```
Unnati Demo University is ready (workspace 7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f)
Sign in at <APP_URL>/login with password: <DEMO_PASSWORD or the default>
  Admin (Admin & Settings Full)      admin@unnati-demo.example       Ananya Iyer
  Admissions head (All records)       head@unnati-demo.example        Rahul Menon
  Senior counsellor (Team records)    sneha@unnati-demo.example       Sneha Kulkarni
  Counsellor (Own records)            priya@unnati-demo.example       Priya Nair
  Counsellor (Own records)            arjun@unnati-demo.example       Arjun Reddy
  Partner (EduBridge Consultants)     partner@unnati-demo.example     Vikram Joshi
Counts: 300 leads · 120 opportunities · 612 activities · 148 tasks · 40 applications · 24 cases · …
```

**Credentials format:** one fixed password for all six users, `DEMO_PASSWORD` from the environment, default `Unnati-Demo#2026` (16 characters, upper, lower, digits, symbol). It passes the default policy (8+ characters, upper, lower, number); D1 checks whatever password is used against the effective policy (global `SecurityPolicy` row included) before anything is written, and stops with the policy's own messages if it fails. Emails use the reserved `.example` domain, so nothing can ever be delivered to them.

---

## Part 1 — Contextual prefill

### Task P1: The current record, from any record page  (fixes: C1, groundwork)

**Why:** `contextualRecordDefaults` knows only `/dashboard/leads/<id>` and `/dashboard/opportunities/<id>` (`src/lib/contextual-defaults.ts:6-13`) and returns only the id in the URL. So Create › Activity on an opportunity can't fill the opportunity's lead, and case and application pages give no context at all. The header and the command palette both use it (`header.tsx:51`, `global-search.tsx:122`).

**Files:**
- Modify `src/lib/contextual-defaults.ts:1-13` (whole file; keeps `contextualRecordDefaults` for the command palette until P10)
- Create `src/hooks/use-record-context.ts`
- Test: extend `tests/contextual-defaults.test.ts:1-30`

**Interfaces (produced):**
```ts
export type ContextRecordKind = "lead" | "opportunity" | "case" | "application";
export type ContextualRecord = { kind: ContextRecordKind; id: string };
export type RecordDefaults = {
  leadId?: string; opportunityId?: string; caseId?: string; applicationId?: string;
  ownerId?: string; requesterName?: string; requesterEmail?: string; requesterPhone?: string;
};
export function contextualRecord(pathname: string | null | undefined): ContextualRecord | null;
export function contextualRecordDefaults(pathname: string | null | undefined): { leadId?: string; opportunityId?: string }; // unchanged behaviour
export function recordContextPath(record: ContextualRecord): string;          // API path to load it
export function expandRecordDefaults(record: ContextualRecord, loaded: unknown): RecordDefaults;
// src/hooks/use-record-context.ts
export function useRecordContext(pathname: string | null): { record: ContextualRecord | null; defaults: RecordDefaults; loading: boolean };
```
`loaded` is the JSON of `GET /api/leads/<id>` (`ownerId`, `name`, `email`, `phone`), `GET /api/opportunities/<id>` (`leadId`, `ownerId`, `lead{name,email,phone}`), `GET /api/cases/<id>` (`relatedLeadId`, `relatedOpportunityId`, `requesterName/Email/Phone`) or `GET /api/applications/<id>` (`leadId`, `opportunityId`, `ownerId`). Missing or masked values are left out, never guessed.

- [ ] **Step 1: failing test.** Replace `tests/contextual-defaults.test.ts` with:
```ts
import { describe, expect, it } from "vitest";
import { contextualRecord, contextualRecordDefaults, expandRecordDefaults, recordContextPath } from "@/lib/contextual-defaults";

// C1: the header Create menu and the command palette derive the current record the same way.
describe("contextualRecord", () => {
  it("knows lead, opportunity, case and application pages", () => {
    expect(contextualRecord("/dashboard/leads/lead-123")).toEqual({ kind: "lead", id: "lead-123" });
    expect(contextualRecord("/dashboard/opportunities/opp-456")).toEqual({ kind: "opportunity", id: "opp-456" });
    expect(contextualRecord("/dashboard/cases/case-7")).toEqual({ kind: "case", id: "case-7" });
    expect(contextualRecord("/dashboard/applications/app-9")).toEqual({ kind: "application", id: "app-9" });
  });
  it("ignores lists, sub-pages and static pages", () => {
    expect(contextualRecord("/dashboard/leads")).toBeNull();
    expect(contextualRecord("/dashboard/tasks")).toBeNull();
    expect(contextualRecord("/dashboard/leads/lead-123/history")).toBeNull();
    expect(contextualRecord("/dashboard/applications/numbering")).toBeNull();
    expect(contextualRecord(null)).toBeNull();
    expect(contextualRecord(undefined)).toBeNull();
  });
  it("keeps the old two-key shape for existing callers", () => {
    expect(contextualRecordDefaults("/dashboard/leads/lead-123")).toEqual({ leadId: "lead-123" });
    expect(contextualRecordDefaults("/dashboard/opportunities/opp-456")).toEqual({ opportunityId: "opp-456" });
    expect(contextualRecordDefaults("/dashboard/cases/case-7")).toEqual({});
  });
  it("loads each kind from its own API", () => {
    expect(recordContextPath({ kind: "lead", id: "a b" })).toBe("/leads/a%20b");
    expect(recordContextPath({ kind: "opportunity", id: "o1" })).toBe("/opportunities/o1");
    expect(recordContextPath({ kind: "case", id: "c1" })).toBe("/cases/c1");
    expect(recordContextPath({ kind: "application", id: "p1" })).toBe("/applications/p1");
  });
});

describe("expandRecordDefaults", () => {
  it("a lead gives itself, its owner and its contact details", () => {
    expect(expandRecordDefaults({ kind: "lead", id: "l1" }, { id: "l1", ownerId: "u1", name: "Aarav Sharma", email: "aarav@x.example", phone: "+919812345678" }))
      .toEqual({ leadId: "l1", ownerId: "u1", requesterName: "Aarav Sharma", requesterEmail: "aarav@x.example", requesterPhone: "+919812345678" });
  });
  it("an opportunity gives itself AND its lead", () => {
    expect(expandRecordDefaults({ kind: "opportunity", id: "o1" }, { id: "o1", leadId: "l1", ownerId: "u2", lead: { name: "Diya Patel", email: null, phone: "+919898989898" } }))
      .toEqual({ opportunityId: "o1", leadId: "l1", ownerId: "u2", requesterName: "Diya Patel", requesterPhone: "+919898989898" });
  });
  it("a case gives its lead and opportunity", () => {
    expect(expandRecordDefaults({ kind: "case", id: "c1" }, { id: "c1", relatedLeadId: "l1", relatedOpportunityId: "o1", requesterName: "Kabir", requesterEmail: "k@x.example", requesterPhone: null }))
      .toEqual({ caseId: "c1", leadId: "l1", opportunityId: "o1", requesterName: "Kabir", requesterEmail: "k@x.example" });
  });
  it("an application gives its lead, opportunity and owner", () => {
    expect(expandRecordDefaults({ kind: "application", id: "a1" }, { id: "a1", leadId: "l1", opportunityId: null, ownerId: "u3" }))
      .toEqual({ applicationId: "a1", leadId: "l1", ownerId: "u3" });
  });
  it("before the record has loaded (or if it failed), only the id in the URL", () => {
    expect(expandRecordDefaults({ kind: "lead", id: "l1" }, null)).toEqual({ leadId: "l1" });
    expect(expandRecordDefaults({ kind: "case", id: "c1" }, undefined)).toEqual({ caseId: "c1" });
  });
});
```

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/contextual-defaults.test.ts` → fails to import `contextualRecord`, `expandRecordDefaults`, `recordContextPath` ("is not a function").

- [ ] **Step 3: implementation.**
  1. Replace `src/lib/contextual-defaults.ts` with:
```ts
// The record on screen, for "create from here" (C1). Shared by the header's Create menu and
// the command palette's create commands, so both derive the same context the same way.
// Client-safe: no server imports.
export type ContextRecordKind = "lead" | "opportunity" | "case" | "application";
export type ContextualRecord = { kind: ContextRecordKind; id: string };
export type RecordDefaults = {
    leadId?: string;
    opportunityId?: string;
    caseId?: string;
    applicationId?: string;
    ownerId?: string;
    requesterName?: string;
    requesterEmail?: string;
    requesterPhone?: string;
};

const PAGES: Array<[ContextRecordKind, RegExp]> = [
    ["lead", /^\/dashboard\/leads\/([^/]+)$/],
    ["opportunity", /^\/dashboard\/opportunities\/([^/]+)$/],
    ["case", /^\/dashboard\/cases\/([^/]+)$/],
    ["application", /^\/dashboard\/applications\/([^/]+)$/],
];
// Static pages that share a record page's URL shape.
const STATIC_SEGMENTS = new Set(["numbering"]);

export function contextualRecord(pathname: string | null | undefined): ContextualRecord | null {
    if (!pathname) return null;
    for (const [kind, pattern] of PAGES) {
        const match = pathname.match(pattern);
        if (match && !STATIC_SEGMENTS.has(match[1])) return { kind, id: decodeURIComponent(match[1]) };
    }
    return null;
}

// The id in the URL only (kept for callers that don't load the record).
export function contextualRecordDefaults(pathname: string | null | undefined): { leadId?: string; opportunityId?: string } {
    const record = contextualRecord(pathname);
    if (record?.kind === "lead") return { leadId: record.id };
    if (record?.kind === "opportunity") return { opportunityId: record.id };
    return {};
}

const API: Record<ContextRecordKind, string> = { lead: "/leads", opportunity: "/opportunities", case: "/cases", application: "/applications" };
export function recordContextPath(record: ContextualRecord): string {
    return `${API[record.kind]}/${encodeURIComponent(record.id)}`;
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() ? value : undefined;
}

function compact(defaults: RecordDefaults): RecordDefaults {
    return Object.fromEntries(Object.entries(defaults).filter(([, value]) => value !== undefined)) as RecordDefaults;
}

// What a "create" started on this record should be filled with. Only values the API returned
// (masked fields come back null and are left out).
export function expandRecordDefaults(record: ContextualRecord, loaded: unknown): RecordDefaults {
    const row = (loaded && typeof loaded === "object" ? loaded : {}) as Record<string, any>;
    if (record.kind === "lead") {
        return compact({ leadId: record.id, ownerId: text(row.ownerId), requesterName: text(row.name), requesterEmail: text(row.email), requesterPhone: text(row.phone) });
    }
    if (record.kind === "opportunity") {
        const lead = (row.lead && typeof row.lead === "object" ? row.lead : {}) as Record<string, unknown>;
        return compact({ opportunityId: record.id, leadId: text(row.leadId), ownerId: text(row.ownerId), requesterName: text(lead.name), requesterEmail: text(lead.email), requesterPhone: text(lead.phone) });
    }
    if (record.kind === "case") {
        return compact({ caseId: record.id, leadId: text(row.relatedLeadId), opportunityId: text(row.relatedOpportunityId), requesterName: text(row.requesterName), requesterEmail: text(row.requesterEmail), requesterPhone: text(row.requesterPhone) });
    }
    return compact({ applicationId: record.id, leadId: text(row.leadId), opportunityId: text(row.opportunityId), ownerId: text(row.ownerId) });
}
```
  2. Create `src/hooks/use-record-context.ts`:
```ts
"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { contextualRecord, expandRecordDefaults, recordContextPath, type ContextualRecord, type RecordDefaults } from "@/lib/contextual-defaults";

// The record on screen and its create defaults (C1). Loads the record once per page (the API
// applies the user's record access and field masking); until it arrives, or if it can't be
// read, only the id in the URL is used.
export function useRecordContext(pathname: string | null): { record: ContextualRecord | null; defaults: RecordDefaults; loading: boolean } {
    const record = contextualRecord(pathname);
    const key = record ? `${record.kind}:${record.id}` : "";
    const [state, setState] = useState<{ key: string; loaded: unknown }>({ key: "", loaded: null });

    useEffect(() => {
        if (!record) return;
        const controller = new AbortController();
        apiFetch(recordContextPath(record), { signal: controller.signal })
            .then((loaded) => { if (!controller.signal.aborted) setState({ key, loaded }); })
            .catch(() => { if (!controller.signal.aborted) setState({ key, loaded: null }); });
        return () => controller.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    if (!record) return { record: null, defaults: {}, loading: false };
    const loaded = state.key === key ? state.loaded : null;
    return { record, defaults: expandRecordDefaults(record, loaded), loading: state.key !== key };
}
```

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/contextual-defaults.test.ts` → all pass.

- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .` and `npm run lint:crm` clean. Nothing visible changes yet (P10 wires the hook into the header).

---

### Task P2: Searchable lead picker in the opportunity form  (fixes: C2, UX-37)

**Why:** the opportunity form loads the newest 100 leads into a plain select (`opportunity-form.tsx:82`, `:108-129`). In a real workspace the student isn't in the list; opened from a lead that isn't among the newest 100, the select shows "Select a lead" although a lead is set; an empty email renders "Name ()". `RecordPicker` (`src/components/common/record-picker.tsx:59-171`) already searches on the server under the user's record access and resolves a preselected id on its own (`:89-97`). Its pure helpers (`toRecord`, `listOf`, `:23-31`) aren't exported or tested.

**Files:**
- Modify `src/components/common/record-picker.tsx:23-31` (export the helpers, add `searchParamsFor`), `:33-47` (use it)
- Modify `src/app/dashboard/opportunities/opportunity-form.tsx:1-129` (imports, state, loader, `leadId` override)
- Test: create `tests/record-picker-helpers.test.ts`

**Interfaces (produced):**
```ts
export function toRecord(entity: PickableEntity, item: any): PickedRecord;
export function listOf(response: any): any[];
export function searchParamsFor(entity: "lead" | "opportunity", term: string, pageSize?: number): URLSearchParams;
```

- [ ] **Step 1: failing test.** Create `tests/record-picker-helpers.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { listOf, searchParamsFor, toRecord } from "@/components/common/record-picker";

// C2: every lead/opportunity picker searches the server instead of loading the newest 100.
describe("record picker helpers", () => {
  it("labels a lead without an empty '()' and shows email · company as detail", () => {
    expect(toRecord("lead", { id: "l1", name: "Aarav Sharma", email: null, company: "" })).toEqual({ id: "l1", label: "Aarav Sharma", detail: undefined });
    expect(toRecord("lead", { id: "l2", name: "Diya", email: "d@x.example", company: "DPS" })).toEqual({ id: "l2", label: "Diya", detail: "d@x.example · DPS" });
    expect(toRecord("lead", { id: "l3", name: "", email: "e@x.example" }).label).toBe("e@x.example");
  });
  it("labels an opportunity with its lead as detail", () => {
    expect(toRecord("opportunity", { id: "o1", title: "University 3 – MBA 2026", lead: { name: "Kabir" } })).toEqual({ id: "o1", label: "University 3 – MBA 2026", detail: "Kabir" });
  });
  it("reads plain and paginated list responses", () => {
    expect(listOf([{ id: 1 }])).toEqual([{ id: 1 }]);
    expect(listOf({ data: [{ id: 2 }], total: 1 })).toEqual([{ id: 2 }]);
    expect(listOf(null)).toEqual([]);
  });
  it("searches name, email and company for leads, title for opportunities", () => {
    const leads = searchParamsFor("lead", "sharma");
    expect(leads.get("limit")).toBe("20");
    expect(JSON.parse(leads.get("filters")!)).toEqual([{ logic: "OR", conditions: ["name", "email", "company"].map((field) => ({ field, operator: "contains", value: "sharma" })) }]);
    expect(JSON.parse(searchParamsFor("opportunity", "MBA").get("filters")!)[0].conditions).toEqual([{ field: "title", operator: "contains", value: "MBA" }]);
    expect(searchParamsFor("lead", "").has("filters")).toBe(false);
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/record-picker-helpers.test.ts` → `toRecord`/`listOf`/`searchParamsFor` are not exported.
- [ ] **Step 3: implementation.**
  1. `record-picker.tsx`: put `export` before `function toRecord` and `function listOf`, and add below `listOf`:
```ts
// The server search behind the picker (same filters the lead/opportunity lists accept).
export function searchParamsFor(entity: "lead" | "opportunity", term: string, pageSize = PAGE): URLSearchParams {
    const fields = entity === "lead" ? ["name", "email", "company"] : ["title"];
    const params = new URLSearchParams({ page: "1", limit: String(pageSize) });
    if (term) params.set("filters", JSON.stringify([{ logic: "OR", conditions: fields.map((field) => ({ field, operator: "contains", value: term })) }]));
    return params;
}
```
  and in `search()` replace the three lines that build `fields`/`params` (`:42-44`) with `const params = searchParamsFor(entity, term);`.
  2. `opportunity-form.tsx`:
     - imports: remove `Lead` (`:19`) and `PaginatedResponse` (`:18`); add `import { RecordPicker } from '@/components/common/record-picker';`.
     - delete `const [leads, setLeads] = useState<Lead[]>([]);` (`:42`).
     - in the loader (`:81-104`) drop the leads request: `Promise.all([...])` becomes `apiFetch<OpportunityType[]>('/opportunity-types').then((typesResponse) => { if (!active) return; const typesData = Array.isArray(typesResponse) ? typesResponse : []; setTypes(typesData); if (initialData?.opportunityTypeId) setSelectedType(typesData.find(x => x.id === initialData.opportunityTypeId) || null); })` followed by the existing `.catch(...).finally(...)`.
     - replace the `leadId` override (`:107-129`) with:
```tsx
        // Lead: searched on the server (C2). A preselected lead (from a lead page or the Create
        // menu) is shown by name even when it isn't among the newest records.
        leadId: ({ control, errors }: any) => (
            <Controller
                name="leadId"
                control={control}
                render={({ field: hookField }) => (
                    <div className="space-y-2">
                        <Label htmlFor="opportunity-form-lead">Lead *</Label>
                        <RecordPicker
                            id="opportunity-form-lead"
                            entity="lead"
                            value={hookField.value || null}
                            onChange={(id) => hookField.onChange(id ?? '')}
                            allowClear={false}
                            placeholder="Search for a lead"
                            invalid={!!errors.leadId}
                            describedBy={errors.leadId ? 'opportunity-form-lead-error' : undefined}
                        />
                        {errors.leadId && <p id="opportunity-form-lead-error" className="text-xs text-destructive">{errors.leadId.message}</p>}
                    </div>
                )}
            />
        ),
```
     - the loading text (`:233`) becomes `Loading opportunity options…` and the error (`:234`) `Opportunity types could not be loaded.`
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/record-picker-helpers.test.ts` → pass.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`, `npm run lint:crm`. Manual (dev server, a workspace with more than 100 leads): Opportunities › Create opportunity → the Lead field searches by name/email/company; open a lead created long ago › More › Create opportunity → the Lead field shows that lead's name, not "Select a lead". 1440 px and 390 px, light and dark.

---

### Task P3: Record pickers in Test workflow, Simulate distribution and the rule builder  (fixes: C2)

**Why:** three admin tools pick "a real record" from capped lists: Test workflow (`src/components/automation/TestWorkflowDialog.tsx:28-39`, `/leads?limit=100` and `/opportunities?limit=100`), Simulate distribution (`src/components/admin/simulate-distribution-dialog.tsx:32-40`, same), and the assignment-rule builder's in-place simulation (`src/app/dashboard/settings/automation/assignment-rules/rule-builder.tsx:218-230`), which reads `data?.items ?? data?.leads ?? data?.opportunities` from a paginated `{data}` response, so its sample list is always empty. Simulation needs the full record (`body: { entityType, record }`), so after picking, the record is loaded by id.

**Files:**
- Modify `src/components/automation/TestWorkflowDialog.tsx:1-139`
- Modify `src/components/admin/simulate-distribution-dialog.tsx:20-90`
- Modify `rule-builder.tsx:211-230` and its simulate dialog's record select (find `selectedRecordId` in the JSX)
- Create `src/lib/pick-record.ts`; test `tests/pick-record.test.ts`

**Interfaces (produced):**
```ts
// src/lib/pick-record.ts (client-safe)
export type SimulatableEntity = "LEAD" | "OPPORTUNITY";
export function pickerEntity(entityType: SimulatableEntity): "lead" | "opportunity";
export function recordApiPath(entityType: SimulatableEntity, id: string): string; // "/leads/<id>" | "/opportunities/<id>"
```

- [ ] **Step 1: failing test.** Create `tests/pick-record.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { pickerEntity, recordApiPath } from "@/lib/pick-record";

describe("pick-record helpers (C2)", () => {
  it("maps the admin tools' entity types to picker entities", () => {
    expect(pickerEntity("LEAD")).toBe("lead");
    expect(pickerEntity("OPPORTUNITY")).toBe("opportunity");
  });
  it("loads the full picked record by id", () => {
    expect(recordApiPath("LEAD", "l 1")).toBe("/leads/l%201");
    expect(recordApiPath("OPPORTUNITY", "o1")).toBe("/opportunities/o1");
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/pick-record.test.ts` → module not found.
- [ ] **Step 3: implementation.**
  1. Create `src/lib/pick-record.ts`:
```ts
// Admin tools that act on one real record (test an automation, simulate distribution) pick it
// with the searchable RecordPicker (C2), then load the full record by id.
export type SimulatableEntity = "LEAD" | "OPPORTUNITY";
export function pickerEntity(entityType: SimulatableEntity): "lead" | "opportunity" {
    return entityType === "OPPORTUNITY" ? "opportunity" : "lead";
}
export function recordApiPath(entityType: SimulatableEntity, id: string): string {
    return `/${entityType === "OPPORTUNITY" ? "opportunities" : "leads"}/${encodeURIComponent(id)}`;
}
```
  2. `TestWorkflowDialog.tsx`: delete `leads`, `opportunities`, `loadingRecords` state (`:22-24`), the loading effect (`:28-39`) and `recordOptions` (`:41-53`); remove the `useEffect, useMemo` imports that become unused; add `import { RecordPicker } from '@/components/common/record-picker';` and `import { pickerEntity } from '@/lib/pick-record';`. Replace the record `<Select>` block (`:120-135`) with:
```tsx
                <div className="space-y-2">
                    <Label htmlFor="test-workflow-record">{entityType === 'LEAD' ? 'Lead' : 'Opportunity'}</Label>
                    <RecordPicker key={entityType} id="test-workflow-record" entity={pickerEntity(entityType)} value={entityId || null} onChange={(id) => { setEntityId(id ?? ''); setTestResults(null); }} placeholder="Search for a record" />
                </div>
```
  3. `simulate-distribution-dialog.tsx`: delete `leads`, `opportunities`, `loadingRecords` (`:25-29`), the loading effect (`:32-40`), `records`, `recordOptions`, `selectedRecord` (`:41-46`). Add `import { RecordPicker } from "@/components/common/record-picker";` and `import { pickerEntity, recordApiPath } from "@/lib/pick-record";`. `runSimulation` becomes:
```tsx
    const runSimulation = async () => {
        if (!recordId) return;
        setSimulating(true);
        setOutcome(null);
        try {
            // The engine matches on the record's own values, so send the full record (C2).
            const record = await apiFetch<any>(recordApiPath(entityType, recordId));
            const data = await apiFetch("/assignment/simulate", { method: "POST", body: JSON.stringify({ entityType, record }) });
            setOutcome(data);
        } catch (error: any) {
            setOutcome({ error: error.message || "Failed to simulate distribution" });
        } finally {
            setSimulating(false);
        }
    };
```
  and the record `<Select>` block becomes `<RecordPicker key={entityType} id="simulate-record" entity={pickerEntity(entityType)} value={recordId || null} onChange={(id) => setRecordId(id ?? "")} placeholder="Search for a record" />` with `<Label htmlFor="simulate-record">`.
  4. `rule-builder.tsx` (imports: add `RecordPicker` and `pickerEntity, recordApiPath`):
     - delete `const [sampleRecords, setSampleRecords] = useState<any[]>([]);` (`:213`) and the `if (sampleRecords.length === 0) { … }` block inside `openSimulate` (`:221-229`), leaving `const openSimulate = () => { setSimulateOpen(true); setSimulationResult(null); };`.
     - `runSimulation` (`:264-283`): replace its first five lines (`const record = sampleRecords.find(…)` … `return; }`) with
```tsx
        if (!selectedRecordId) { toast.error("Select a sample record first"); return; }
        const entity = form.entityType === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD";
```
       and inside its `try`, before the simulate call, add `const record = await apiFetch<any>(recordApiPath(entity, selectedRecordId));`.
     - replace the `<Select value={selectedRecordId} …>…</Select>` block (`:713-722`) with
```tsx
                                        <RecordPicker key={form.entityType} id="rule-simulate-record" entity={pickerEntity(form.entityType === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD")} value={selectedRecordId || null} onChange={(id) => setSelectedRecordId(id ?? "")} placeholder="Search for a sample record" />
```
       wrapped in `<div className="min-w-0 flex-1"><Label htmlFor="rule-simulate-record" className="sr-only">Sample record</Label>…</div>` so it has a name and the Run button keeps its place.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/pick-record.test.ts`.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`, `npm run lint:crm`, `npx vitest run tests/assignment*.test.ts tests/automation*.test.ts` (unchanged server). Manual: Automations › a workflow › Test → search a lead by name, run; Settings › Distribution › Simulate → pick, run; edit a rule › Simulate → the picker finds records (it found none before).

---

### Task P4: Multi-record picker for Enroll records and smart-view Lead/Opportunity filters  (fixes: C2)

**Why:** Enroll records lists the newest 200 leads or opportunities as checkboxes (`src/components/automation/EnrollRecordsDialog.tsx:35-56`, `:117-130`). The smart-view builder preloads 300 leads and 300 opportunities (`src/components/views/save-view-dialog.tsx:214-245`) only to feed the Tasks module's "Lead" and "Opportunity" filter options (`src/components/views/smart-view-fields.ts:126-127`). Both need a searchable, multi-select picker. Filter values stay arrays of ids, so the server's filter handling doesn't change.

**Files:**
- Modify `src/components/common/record-picker.tsx` (add `RecordMultiPicker` and `togglePicked` after `RecordPicker`, `:171`)
- Modify `src/components/automation/EnrollRecordsDialog.tsx:25-56`, `:110-131`
- Modify `src/types/filters.ts:23-30` (type `record`, `entity`), `:49-110` (operators for `record`)
- Modify `src/components/filters/filter-builder.tsx:90-128` (render `record`)
- Modify `src/components/views/smart-view-fields.ts:44-55`, `:126-127`
- Modify `src/components/views/save-view-dialog.tsx:214-245` (stop preloading leads and opportunities)
- Test: extend `tests/record-picker-helpers.test.ts`; create `tests/smart-view-record-fields.test.ts`

**Interfaces (produced):**
```ts
export function togglePicked(ids: string[], id: string, picked: boolean): string[];
export function RecordMultiPicker(props: { entity: "lead" | "opportunity"; value: string[]; onChange: (ids: string[]) => void; id?: string; placeholder?: string; max?: number }): JSX.Element;
// src/types/filters.ts
export type FilterFieldType = 'text' | 'number' | 'date' | 'select' | 'tags' | 'boolean' | 'user' | 'record';
export interface FilterField { key: string; label: string; type: FilterFieldType; options?: { label: string; value: string }[]; entity?: 'lead' | 'opportunity' }
```

- [ ] **Step 1: failing tests.**
  1. Append to `tests/record-picker-helpers.test.ts`:
```ts
import { togglePicked } from "@/components/common/record-picker";

describe("togglePicked", () => {
  it("adds once, removes, keeps order", () => {
    expect(togglePicked([], "a", true)).toEqual(["a"]);
    expect(togglePicked(["a"], "a", true)).toEqual(["a"]);
    expect(togglePicked(["a", "b"], "a", false)).toEqual(["b"]);
    expect(togglePicked(["a"], "b", true)).toEqual(["a", "b"]);
  });
});
```
  2. Create `tests/smart-view-record-fields.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { getSmartViewFields } from "@/components/views/smart-view-fields";
import { OPERATORS_BY_TYPE } from "@/types/filters";

// C2: the Tasks view's Lead/Opportunity filters search instead of listing the newest 300.
describe("smart view record filters", () => {
  it("Tasks › Lead and Opportunity are searchable record filters", () => {
    const fields = getSmartViewFields("TASKS");
    expect(fields.find((field) => field.key === "leadId")).toEqual({ key: "leadId", label: "Lead", type: "record", entity: "lead" });
    expect(fields.find((field) => field.key === "opportunityId")).toEqual({ key: "opportunityId", label: "Opportunity", type: "record", entity: "opportunity" });
  });
  it("record filters offer the same operators as a select", () => {
    expect(OPERATORS_BY_TYPE.record.map((operator) => operator.value)).toEqual(OPERATORS_BY_TYPE.select.map((operator) => operator.value));
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/record-picker-helpers.test.ts tests/smart-view-record-fields.test.ts` → `togglePicked` not exported; the fields are still `type: "select"`; `OPERATORS_BY_TYPE.record` is undefined.
- [ ] **Step 3: implementation.**
  1. `record-picker.tsx`, after `RecordPicker`:
```tsx
export function togglePicked(ids: string[], id: string, picked: boolean): string[] {
    if (picked) return ids.includes(id) ? ids : [...ids, id];
    return ids.filter((existing) => existing !== id);
}

// Several leads or opportunities (C2): chosen ones as removable chips, plus a search to add more.
export function RecordMultiPicker({ entity, value, onChange, id, placeholder, max = 500 }: {
    entity: "lead" | "opportunity";
    value: string[];
    onChange: (ids: string[]) => void;
    id?: string;
    placeholder?: string;
    max?: number;
}) {
    const [labels, setLabels] = React.useState<Record<string, string>>({});
    React.useEffect(() => {
        const missing = value.filter((recordId) => !labels[recordId]);
        if (!missing.length) return;
        let cancelled = false;
        Promise.all(missing.map((recordId) => fetchOne(entity, recordId))).then((records) => {
            if (cancelled) return;
            setLabels((current) => ({ ...current, ...Object.fromEntries(missing.map((recordId, index) => [recordId, records[index]?.label ?? "Record not available"])) }));
        });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [entity, value.join(",")]);
    return (
        <div className="min-w-0 space-y-2">
            {value.length ? (
                <ul className="flex flex-wrap gap-1.5" aria-label={`Chosen ${entity}s`}>
                    {value.map((recordId) => (
                        <li key={recordId} className="flex max-w-full items-center gap-1 rounded-md border bg-muted px-2 py-0.5 text-sm">
                            <span className="truncate">{labels[recordId] ?? "Loading…"}</span>
                            <button type="button" className="rounded p-0.5 hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Remove ${labels[recordId] ?? entity}`} onClick={() => onChange(togglePicked(value, recordId, false))}>×</button>
                        </li>
                    ))}
                </ul>
            ) : null}
            <RecordPicker
                id={id}
                entity={entity}
                value={null}
                allowClear={false}
                disabled={value.length >= max}
                placeholder={placeholder ?? `Add a ${entity}`}
                onChange={(picked, record) => {
                    if (!picked) return;
                    if (record) setLabels((current) => ({ ...current, [picked]: record.label }));
                    onChange(togglePicked(value, picked, true));
                }}
            />
        </div>
    );
}
```
  2. `EnrollRecordsDialog.tsx`: delete `leads`, `opportunities` state (`:27-28`), the two record requests in the loading effect (`:39-44`; keep the enrollment-jobs request and `loadingRecords`), and `recordOptions`/`toggle` (`:53-59`). Import `RecordMultiPicker` and `pickerEntity` (P3). Replace the checkbox list block (`:118-130`) with:
```tsx
                <div className="space-y-2">
                    <Label htmlFor="enroll-records-picker">{entityType === 'LEAD' ? 'Leads' : 'Opportunities'} ({selectedIds.length} selected)</Label>
                    <RecordMultiPicker key={entityType} id="enroll-records-picker" entity={pickerEntity(entityType)} value={selectedIds} onChange={setSelectedIds} max={500} />
                </div>
```
     Remove the now-unused `Checkbox` import.
  3. `src/types/filters.ts`: `FilterFieldType` gains `| 'record'`; `FilterField` gains `entity?: 'lead' | 'opportunity'; // For record fields (searched with RecordPicker)`; `OPERATORS_BY_TYPE` gains, after `user`:
```ts
    // Searchable lead/opportunity filters (C2): values are record ids, same semantics as select.
    record: [
        { value: 'equals', label: 'Equals' },
        { value: 'not_equals', label: 'Does not equal' },
        { value: 'in', label: 'Is one of' },
        { value: 'not_in', label: 'Is not one of' },
        { value: 'is_empty', label: 'Is empty' },
        { value: 'is_not_empty', label: 'Is not empty' },
    ],
```
  4. `filter-builder.tsx`: import `RecordMultiPicker`; in `renderValueInput`, before the `select` branch (`:97`), add:
```tsx
        if (fieldType === "record") {
            const entity = getField(condition.field)?.entity === "opportunity" ? "opportunity" : "lead";
            return (
                <div className="w-full sm:w-[260px] sm:flex-none">
                    <RecordMultiPicker entity={entity} value={valueArray(condition.value)} onChange={(ids) => updateCondition(condition.id, { value: ids })} placeholder={`Search ${entity}s`} />
                </div>
            );
        }
```
  5. `smart-view-fields.ts`: remove `leads?` and `opportunities?` from `SmartViewReferenceOptions` (`:48-49`) and change `:126-127` to:
```ts
            { key: "leadId", label: "Lead", type: "record", entity: "lead" },
            { key: "opportunityId", label: "Opportunity", type: "record", entity: "opportunity" },
```
  6. `save-view-dialog.tsx`: remove the `leads:300` and `opportunities:300` requests (`:217-218`), their destructured names and list variables, and the `leads:`/`opportunities:` keys of `setReferenceOptions` (`:239-240`). The other reference requests stay.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/record-picker-helpers.test.ts tests/smart-view-record-fields.test.ts`, then `npx vitest run tests/smart-view*.test.ts tests/filter*.test.ts` (existing tests still pass; if one asserted the old `select` shape for Tasks › Lead, update it to the `record` shape).
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .` (the `Record<FilterFieldType, …>` in `filters.ts` forces the new operator list), `npm run lint:crm`. Manual: an automation › Enroll records → search, add three leads, remove one, enroll two; Views › new Tasks view › filter Lead › search a lead → saved view lists only that lead's tasks; reopen the view → the chip shows the lead's name. 390 px: the chips wrap.

---

### Task P5: Case create fills the requester from the lead and checks type and priority  (fixes: C10, server)

**Why:** a case from an opportunity carries no requester (`opportunities/[id]/page.tsx:396` passes only ids) and no lead's phone is ever passed (`leads/[id]/page.tsx:418`). `createCaseForTenant` (`src/lib/repositories/cases-postgres.ts:290-352`) stores whatever it is given: it doesn't fill the lead from the opportunity, doesn't fill the requester from the lead, and stores `typeId`/`priorityId` without checking that they belong to the workspace (`:296-299`; those ids are global primary keys, so another workspace's type would be accepted). The case dialog can't offer Type/Priority to non-admins because `GET /api/case-types` and `GET /api/case-priorities` need an admin (`src/app/api/case-types/route.ts:8`, `case-priorities/route.ts:8`). Doing the fill on the server also covers automation "Create case" steps (`automations-postgres.ts:776`) and the inbound-email path (`case-inbound-postgres.ts:217`, which passes its own requester and is unaffected).

**Rule (requester):** the requester is one person. If the caller gave **no requester name**, name, email and phone all come from the linked lead (the opportunity's lead when only an opportunity is given). If a name was given (a parent calling, say), nothing is copied. Masked lead fields (field permissions) stay empty.

**Files:**
- Create `src/lib/case-defaults.ts`
- Modify `src/lib/repositories/cases-postgres.ts:290-299` (fill and checks), add `listCaseCreateOptions` after `listCasePrioritiesForTenant` (`:582-586`)
- Modify `src/app/api/cases/route.ts:28-43` (new error)
- Create `src/app/api/cases/options/route.ts`
- Test: create `tests/case-defaults.test.ts`, `tests/case-options-route.test.ts`

**Interfaces (produced):**
```ts
// src/lib/case-defaults.ts (client-safe)
export type CaseRequester = { requesterName?: string | null; requesterEmail?: string | null; requesterPhone?: string | null };
export function requesterFromLead<T extends CaseRequester>(input: T, lead: { name?: string | null; email?: string | null; phone?: string | null } | null): T;
export type CaseCreateOptions = { types: Array<{ id: string; name: string }>; priorities: Array<{ id: string; name: string; level: number }>; defaultTypeId: string | null; defaultPriorityId: string | null };
export function initialCaseChoice(options: CaseCreateOptions | null): { typeId: string; priorityId: string };
// cases-postgres.ts
export async function listCaseCreateOptions(user: TenantUser): Promise<CaseCreateOptions>;
// new error from createCaseForTenant: Error("CASE_CONFIG_INVALID") -> 400 "Choose a case type and priority from this workspace."
// GET /api/cases/options -> 200 CaseCreateOptions (any internal user; Service Desk on)
```

- [ ] **Step 1: failing tests.**
  1. `tests/case-defaults.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { initialCaseChoice, requesterFromLead } from "@/lib/case-defaults";

const lead = { name: "Aarav Sharma", email: "aarav@x.example", phone: "+919812345678" };

describe("requesterFromLead (C10)", () => {
  it("fills name, email and phone from the lead when no requester was given", () => {
    expect(requesterFromLead({ subject: "Fee receipt" }, lead)).toEqual({ subject: "Fee receipt", requesterName: "Aarav Sharma", requesterEmail: "aarav@x.example", requesterPhone: "+919812345678" });
    expect(requesterFromLead({ subject: "x", requesterName: "  " }, lead).requesterEmail).toBe("aarav@x.example");
  });
  it("copies nothing when someone else is the requester", () => {
    expect(requesterFromLead({ subject: "x", requesterName: "Mr Sharma (father)" }, lead)).toEqual({ subject: "x", requesterName: "Mr Sharma (father)" });
  });
  it("leaves masked or missing lead values empty", () => {
    expect(requesterFromLead({ subject: "x" }, { name: "Diya", email: null, phone: null })).toEqual({ subject: "x", requesterName: "Diya", requesterEmail: null, requesterPhone: null });
    expect(requesterFromLead({ subject: "x" }, null)).toEqual({ subject: "x" });
  });
});

describe("initialCaseChoice", () => {
  it("starts on the workspace defaults", () => {
    expect(initialCaseChoice({ types: [{ id: "t1", name: "General" }], priorities: [{ id: "p2", name: "Medium", level: 2 }], defaultTypeId: "t1", defaultPriorityId: "p2" })).toEqual({ typeId: "t1", priorityId: "p2" });
    expect(initialCaseChoice(null)).toEqual({ typeId: "", priorityId: "" });
  });
});
```
  2. `tests/case-options-route.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn() }));
const cases = vi.hoisted(() => ({ listCaseCreateOptions: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/repositories/cases-postgres", () => cases);

import { GET } from "@/app/api/cases/options/route";

describe("GET /api/cases/options (C10)", () => {
  beforeEach(() => {
    auth.requireInternalUser.mockReset().mockResolvedValue({ id: "rep", tenantId: "t1", isTenantAdmin: false });
    cases.listCaseCreateOptions.mockReset().mockResolvedValue({ types: [{ id: "ty", name: "General" }], priorities: [{ id: "pr", name: "Medium", level: 2 }], defaultTypeId: "ty", defaultPriorityId: "pr" });
  });
  it("lets a rep read the case types and priorities they can choose from", async () => {
    const response = await GET(new Request("http://localhost/api/cases/options"));
    expect(response.status).toBe(200);
    expect((await response.json()).defaultPriorityId).toBe("pr");
  });
  it("Service Desk off is 403", async () => {
    cases.listCaseCreateOptions.mockRejectedValue(new Error("MODULE_DISABLED:SERVICE_DESK"));
    expect((await GET(new Request("http://localhost/api/cases/options"))).status).toBe(403);
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/case-defaults.test.ts tests/case-options-route.test.ts` → both modules not found.
- [ ] **Step 3: implementation.**
  1. `src/lib/case-defaults.ts`:
```ts
// Case create defaults (C10). Client-safe: the dialog and the server share them.
export type CaseRequester = { requesterName?: string | null; requesterEmail?: string | null; requesterPhone?: string | null };

// The requester is one person: with no requester name given, the linked lead is the requester
// (name, email and phone together); with a name given, nothing is copied.
export function requesterFromLead<T extends CaseRequester>(input: T, lead: { name?: string | null; email?: string | null; phone?: string | null } | null): T {
    if (!lead || (typeof input.requesterName === "string" && input.requesterName.trim())) return input;
    return { ...input, requesterName: lead.name ?? null, requesterEmail: lead.email ?? null, requesterPhone: lead.phone ?? null };
}

export type CaseCreateOptions = {
    types: Array<{ id: string; name: string }>;
    priorities: Array<{ id: string; name: string; level: number }>;
    defaultTypeId: string | null;
    defaultPriorityId: string | null;
};

export function initialCaseChoice(options: CaseCreateOptions | null): { typeId: string; priorityId: string } {
    return { typeId: options?.defaultTypeId ?? "", priorityId: options?.defaultPriorityId ?? "" };
}
```
  2. `cases-postgres.ts`: import `requesterFromLead, type CaseCreateOptions` from `@/lib/case-defaults`. In `createCaseForTenant`, replace `:296-299` with:
```ts
  const typeId = input.typeId || (await getDefaultCaseTypeId(tenantId));
  const priorityId = input.priorityId || (await getDefaultCasePriorityId(tenantId));
  const statusId = input.statusId || (await getDefaultCaseStatusId(tenantId));
  if (!typeId || !priorityId || !statusId) throw new Error("CASE_CONFIG_MISSING");
  // C10: a chosen type/priority must be this workspace's (ids are global keys).
  if (input.typeId && !(await queryOne('select id from "CaseType" where "tenantId" = $1 and id = $2 and "isActive" = true', [tenantId, input.typeId]))) throw new Error("CASE_CONFIG_INVALID");
  if (input.priorityId && !(await queryOne('select id from "CasePriority" where "tenantId" = $1 and id = $2', [tenantId, input.priorityId]))) throw new Error("CASE_CONFIG_INVALID");

  // C10: an opportunity's case is also its lead's case, and the lead is the requester unless
  // someone else was named. Lookups use the caller's record access and field masking; a record
  // the caller can't see fills nothing (the ids are kept as given, as before).
  const { getLeadForTenant } = await import("@/lib/repositories/leads-postgres");
  const { getOpportunityForTenant } = await import("@/lib/repositories/opportunities-postgres");
  if (input.relatedOpportunityId && !input.relatedLeadId) {
    const opportunity = await getOpportunityForTenant(user as any, input.relatedOpportunityId).catch(() => null);
    if (opportunity?.leadId) input = { ...input, relatedLeadId: opportunity.leadId };
  }
  if (input.relatedLeadId) {
    const lead = await getLeadForTenant(user as any, input.relatedLeadId).catch(() => null);
    input = requesterFromLead(input, lead);
  }
```
     (`input` is a parameter; change the signature's `input: CreateCaseInput` binding to `let`-style by renaming the parameter `rawInput` and adding `let input = rawInput;` as the first line.)
     After `listCasePrioritiesForTenant`, add:
```ts
// What any service-desk user may choose when creating a case (C10). Admins keep the full lists.
export async function listCaseCreateOptions(user: TenantUser): Promise<CaseCreateOptions> {
  const tenantId = await assertServiceDeskEnabled(user);
  await ensureCaseDefaultsForTenant(tenantId);
  const types = await query<{ id: string; name: string }>('select id, name from "CaseType" where "tenantId" = $1 and "isActive" = true order by "order" asc, name', [tenantId]);
  const priorities = await query<{ id: string; name: string; level: number }>('select id, name, level from "CasePriority" where "tenantId" = $1 order by level asc', [tenantId]);
  return { types, priorities, defaultTypeId: await getDefaultCaseTypeId(tenantId), defaultPriorityId: await getDefaultCasePriorityId(tenantId) };
}
```
  3. `src/app/api/cases/route.ts` POST: after the `CASE_CONFIG_MISSING` line add `if (error instanceof Error && error.message === "CASE_CONFIG_INVALID") return badRequest("Choose a case type and priority from this workspace.");`.
  4. `src/app/api/cases/options/route.ts`:
```ts
import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { listCaseCreateOptions } from "@/lib/repositories/cases-postgres";

// C10: the case dialog's Type and Priority choices, for any internal user (the admin lists at
// /api/case-types and /api/case-priorities stay admin-only).
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listCaseCreateOptions(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service Desk module is disabled for this tenant");
    return serverError("Failed to load case options", error);
  }
}
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/case-defaults.test.ts tests/case-options-route.test.ts tests/cases-postgres.test.ts tests/cases-extensions.test.ts`. If `cases-postgres.test.ts`'s DB mock doesn't answer the new `select id from "CaseType" … and id = $2` query, add to its `queryOne` mock: return `state.caseTypes.find(t => t.tenantId === params[0] && t.id === params[1])` (and the same for `CasePriority`), and mock `@/lib/repositories/leads-postgres` / `opportunities-postgres` with `getLeadForTenant: vi.fn(async () => null)`, `getOpportunityForTenant: vi.fn(async () => null)`.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`, `npm run lint:crm`. The database path is checked in P14.

---

### Task P6: Case dialog with Type, Priority and the student's details  (fixes: C10, UI)

**Why:** `CreateCaseButton` (`src/components/cases/create-case-button.tsx:15-111`) has only Subject and Description, labels without `htmlFor` (`:100`, `:104`), a Title Case "Create Case" button (`:93`) and toast-only validation (`:41-44`). The opportunity page passes no requester (`opportunities/[id]/page.tsx:396`); the lead page passes name and email but not phone (`leads/[id]/page.tsx:418`).

**Files:**
- Modify `src/components/cases/create-case-button.tsx:1-111`
- Modify `src/app/dashboard/leads/[id]/page.tsx:418`, `src/app/dashboard/opportunities/[id]/page.tsx:396`
- Test: covered by `initialCaseChoice` (P5); manual check below

**Interfaces:** `CreateCaseButton` props gain `requesterPhone?: string | null`. It loads `GET /api/cases/options` when opened and sends `typeId` and `priorityId`.

- [ ] **Step 1: failing test.** P5's `initialCaseChoice` test is the logic under this dialog. Add one more case to `tests/case-defaults.test.ts` for a workspace with no default priority:
```ts
  it("leaves a choice empty when the workspace has no default", () => {
    expect(initialCaseChoice({ types: [], priorities: [], defaultTypeId: null, defaultPriorityId: null })).toEqual({ typeId: "", priorityId: "" });
  });
```
- [ ] **Step 2: run.** `npx vitest run tests/case-defaults.test.ts` → passes already if P5 is in (this step guards the behaviour the dialog relies on; there is no separate failing state).
- [ ] **Step 3: implementation.** Replace the body of `create-case-button.tsx` from `interface CreateCaseButtonProps` to the end with:
```tsx
interface CreateCaseButtonProps {
    relatedLeadId?: string;
    relatedOpportunityId?: string;
    requesterName?: string | null;
    requesterEmail?: string | null;
    requesterPhone?: string | null;
    trigger?: React.ReactNode;
    // Controlled: open from elsewhere (a record's "More" menu); then no trigger is rendered.
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}

// "Create case" from a lead, an opportunity or the header (C10): linked to the record, with the
// student as requester (the server fills it from the lead when none is shown here), and Type
// and Priority starting on the workspace defaults.
export function CreateCaseButton({ relatedLeadId, relatedOpportunityId, requesterName, requesterEmail, requesterPhone, trigger, open: controlledOpen, onOpenChange }: CreateCaseButtonProps) {
    const router = useRouter();
    const [internalOpen, setInternalOpen] = useState(false);
    const controlled = controlledOpen !== undefined;
    const open = controlled ? controlledOpen : internalOpen;
    const setOpen = (next: boolean) => (controlled ? onOpenChange?.(next) : setInternalOpen(next));
    const [submitting, setSubmitting] = useState(false);
    const [subject, setSubject] = useState("");
    const [subjectError, setSubjectError] = useState<string | null>(null);
    const [description, setDescription] = useState("");
    const [options, setOptions] = useState<CaseCreateOptions | null>(null);
    const [optionsError, setOptionsError] = useState(false);
    const [choice, setChoice] = useState({ typeId: "", priorityId: "" });

    useEffect(() => {
        if (!open) return;
        let active = true;
        setOptionsError(false);
        apiFetch<CaseCreateOptions>("/cases/options")
            .then((value) => { if (!active) return; setOptions(value); setChoice(initialCaseChoice(value)); })
            .catch(() => { if (active) setOptionsError(true); });
        return () => { active = false; };
    }, [open]);

    const handleCreate = async () => {
        if (!subject.trim()) {
            setSubjectError("Enter a subject");
            return;
        }
        setSubmitting(true);
        try {
            const created = await apiFetch<any>("/cases", {
                method: "POST",
                body: JSON.stringify({
                    subject: subject.trim(),
                    description: description || null,
                    typeId: choice.typeId || null,
                    priorityId: choice.priorityId || null,
                    relatedLeadId: relatedLeadId || null,
                    relatedOpportunityId: relatedOpportunityId || null,
                    requesterName: requesterName || null,
                    requesterEmail: requesterEmail || null,
                    requesterPhone: requesterPhone || null,
                }),
            });
            toast.success(`Case #${created.caseNumber} created`);
            setOpen(false);
            setSubject("");
            setDescription("");
            router.push(`/dashboard/cases/${created.id}`);
        } catch (error: any) {
            toast.error(error?.message || "Couldn't create the case");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <>
            {/* Slot, not a <span onClick> (UI/UX plan gap check D6). */}
            {controlled ? null : (
                <Slot onClick={() => setOpen(true)}>
                    {trigger ?? (
                        <Button variant="outline">
                            <LifeBuoy className="size-4" />
                            Create case
                        </Button>
                    )}
                </Slot>
            )}
            <StandardDialog
                open={open}
                onClose={() => setOpen(false)}
                title="Create case"
                icon={<LifeBuoy className="size-5" />}
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
                        <Button onClick={handleCreate} disabled={submitting}>
                            {submitting ? "Creating…" : "Create case"}
                        </Button>
                    </>
                }
            >
                <div className="space-y-3">
                    {requesterName ? (
                        <p className="text-sm text-muted-foreground">
                            Requester: <span className="font-medium text-foreground">{requesterName}</span>
                            {requesterPhone ? <> · <PhoneText value={requesterPhone} /></> : null}
                            {requesterEmail ? <> · {requesterEmail}</> : null}
                        </p>
                    ) : null}
                    <div className="space-y-1.5">
                        <Label htmlFor="create-case-subject">Subject<span aria-hidden className="text-destructive"> *</span></Label>
                        <Input id="create-case-subject" value={subject} aria-required aria-invalid={subjectError ? true : undefined} aria-describedby={subjectError ? "create-case-subject-error" : undefined} onChange={(e) => { setSubject(e.target.value); setSubjectError(null); }} placeholder="Brief summary of the issue" />
                        {subjectError ? <p id="create-case-subject-error" className="text-xs text-destructive">{subjectError}</p> : null}
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <SelectField id="create-case-type" label="Type" value={choice.typeId || undefined} onValueChange={(typeId) => setChoice((current) => ({ ...current, typeId }))} placeholder={optionsError ? "Default type" : "Choose a type"} disabled={!options}>
                            {(options?.types ?? []).map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}
                        </SelectField>
                        <SelectField id="create-case-priority" label="Priority" value={choice.priorityId || undefined} onValueChange={(priorityId) => setChoice((current) => ({ ...current, priorityId }))} placeholder={optionsError ? "Default priority" : "Choose a priority"} disabled={!options}>
                            {(options?.priorities ?? []).map((priority) => <SelectItem key={priority.id} value={priority.id}>{priority.name}</SelectItem>)}
                        </SelectField>
                    </div>
                    {optionsError ? <p className="text-xs text-muted-foreground">Type and priority couldn&apos;t be loaded; the workspace defaults will be used.</p> : null}
                    <div className="space-y-1.5">
                        <Label htmlFor="create-case-description">Description</Label>
                        <Textarea id="create-case-description" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="More detail about the request" />
                    </div>
                </div>
            </StandardDialog>
        </>
    );
}
```
  and update the imports at the top: `import { useEffect, useState } from "react";`, add `import { SelectItem } from "@/components/ui/select";`, `import { SelectField } from "@/components/voice-bots/builder/select-field";`, `import { PhoneText } from "@/components/common/phone-text";`, `import { initialCaseChoice, type CaseCreateOptions } from "@/lib/case-defaults";`.
  Lead page (`leads/[id]/page.tsx:418`): add `requesterPhone={lead.phoneReviewReason ? null : lead.phone}`. Opportunity page (`:396`): add `requesterName={lead?.name} requesterEmail={lead?.email} requesterPhone={lead?.phoneReviewReason ? null : lead?.phone}`.
- [ ] **Step 4: run.** `npx vitest run tests/case-defaults.test.ts` → pass.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`, `npm run lint:crm`. Manual as a non-admin rep with Service Desk on: an opportunity › More › Create case → "Requester: <lead> · <phone> · <email>", Type and Priority show the defaults; create → the case shows the requester and the chosen priority's SLA. Empty subject → the error appears under Subject. 390 px: Type and Priority stack.

---

### Task P7: Applications: owner = record owner, implied program, opportunity title  (fixes: C5, server)

**Why:** `createApplication` always makes the creator the owner (`src/lib/repositories/applications-postgres.ts:116`, `ownerId` = `user.id` twice). An admissions head starting an application for a counsellor's student becomes its owner, and the counsellor (Own records) can't see it (`appScope`, `:20-28`). `applicationOptions` (`:60-73`) only returns opportunities once a program is chosen, so it can't say "this opportunity's type means program X" (`OpportunityType.programId`, used at `:70-71` and `:100-101`). The record has `opportunityId` but no title to link to (`selectApplication`, `:29-36`).

**Owner rule:** the first of (1) the lead's owner, (2) the linked opportunity's owner, (3) the creator, that is an **active, non-partner** user of the workspace **and** that the creator could see as an owner: anyone for All-records users and admins; the creator or a member of the creator's team for Team-records users; only the creator for Own-records users (an Own-records user's leads are their own anyway). That keeps the new application visible to whoever created it.

**Files:**
- Create `src/lib/application-defaults.ts`
- Modify `src/lib/repositories/applications-postgres.ts:29-36` (opportunity title), `:60-73` (`applicationOptions` gains `opportunityId` and returns `implied`), `:90-116` (owner)
- Modify `src/app/api/applications/options/route.ts:5` (pass `opportunityId`)
- Test: create `tests/application-defaults.test.ts`

**Interfaces (produced):**
```ts
// src/lib/application-defaults.ts (client-safe)
export type OwnerCandidate = { id: string; teamId: string | null; eligible: boolean }; // eligible = active, non-partner, in workspace
export function pickApplicationOwner(candidates: Array<OwnerCandidate | null>, actor: { id: string; teamId?: string | null; access: "OWN" | "TEAM" | "ALL" }): string;
export type ApplicationImplied = { leadId: string | null; opportunityId: string | null; programId: string | null };
// applications-postgres.ts
export async function applicationOptions(user, search: string, programId: string | null, leadId: string | null, opportunityId?: string | null):
  Promise<{ leads; programs; stages; courses; intakes; opportunities; implied: ApplicationImplied }>;
// GET /api/applications/options?…&opportunityId=<id>; the record gains "opportunityTitle".
```
`implied`: with `opportunityId` (visible to the user) → its lead, itself and its type's program. With only `leadId` → the lead's single open opportunity whose type has a program, if there is exactly one; else nulls.

- [ ] **Step 1: failing test.** `tests/application-defaults.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { pickApplicationOwner } from "@/lib/application-defaults";

const head = { id: "head", teamId: "t1", access: "ALL" as const };
const senior = { id: "senior", teamId: "t1", access: "TEAM" as const };
const rep = { id: "rep", teamId: "t1", access: "OWN" as const };
const leadOwner = { id: "priya", teamId: "t1", eligible: true };
const oppOwner = { id: "arjun", teamId: "t2", eligible: true };

describe("pickApplicationOwner (C5)", () => {
  it("an all-records user starting it for a counsellor's student makes the counsellor the owner", () => {
    expect(pickApplicationOwner([leadOwner, oppOwner], head)).toBe("priya");
  });
  it("falls back to the opportunity owner, then the creator", () => {
    expect(pickApplicationOwner([null, oppOwner], head)).toBe("arjun");
    expect(pickApplicationOwner([null, null], head)).toBe("head");
  });
  it("skips partners and inactive users", () => {
    expect(pickApplicationOwner([{ ...leadOwner, eligible: false }, oppOwner], head)).toBe("arjun");
  });
  it("a team-records user can hand it to a teammate, not to another team", () => {
    expect(pickApplicationOwner([leadOwner], senior)).toBe("priya");
    expect(pickApplicationOwner([oppOwner], senior)).toBe("senior");
  });
  it("an own-records user stays the owner (so they can see it)", () => {
    expect(pickApplicationOwner([leadOwner, oppOwner], rep)).toBe("rep");
    expect(pickApplicationOwner([{ id: "rep", teamId: "t1", eligible: true }], rep)).toBe("rep");
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/application-defaults.test.ts` → module not found.
- [ ] **Step 3: implementation.**
  1. `src/lib/application-defaults.ts`:
```ts
// Application defaults (C5). Client-safe: the create dialog (P8) and the server share them.
export type OwnerCandidate = { id: string; teamId: string | null; eligible: boolean };
export type ApplicationImplied = { leadId: string | null; opportunityId: string | null; programId: string | null };

// Owner = the record's owner (lead first, then opportunity), as long as the creator would still
// see the application afterwards; otherwise the creator.
export function pickApplicationOwner(candidates: Array<OwnerCandidate | null>, actor: { id: string; teamId?: string | null; access: "OWN" | "TEAM" | "ALL" }): string {
    for (const candidate of candidates) {
        if (!candidate?.eligible) continue;
        if (candidate.id === actor.id) return candidate.id;
        if (actor.access === "ALL") return candidate.id;
        if (actor.access === "TEAM" && actor.teamId && candidate.teamId === actor.teamId) return candidate.id;
    }
    return actor.id;
}
```
  2. `applications-postgres.ts`:
     - imports: `import { pickApplicationOwner, type ApplicationImplied } from '@/lib/application-defaults';`
     - `selectApplication` (`:29-36`): add `, opp.title as "opportunityTitle"` to the select list and `left join "Opportunity" opp on opp.id=a."opportunityId" and opp."tenantId"=a."tenantId"` after the `"User" o` join.
     - `applicationOptions` (`:60-73`): change the signature to `(user, search, programId, leadId, opportunityId: string | null = null)` and before `return` add:
```ts
    // C5: what a start from a lead or opportunity implies (only records this user may see).
    let implied: ApplicationImplied = { leadId: null, opportunityId: null, programId: null };
    if (opportunityId) {
        const iv: unknown[] = [user.tenantId, opportunityId]; const ic = ['o."tenantId"=$1', 'o.id=$2']; applyRecordScopeClause(ic, iv, user, 'OPPORTUNITY', 1, 'o');
        const row = await queryOne<{ leadId: string; programId: string | null }>(`select o."leadId", t."programId" from "Opportunity" o join "OpportunityType" t on t.id=o."opportunityTypeId" and t."tenantId"=o."tenantId" where ${ic.join(' and ')}`, iv);
        if (row) implied = { leadId: row.leadId, opportunityId, programId: row.programId };
    } else if (leadId) {
        const iv: unknown[] = [user.tenantId, leadId]; const ic = ['o."tenantId"=$1', 'o."leadId"=$2', 't."programId" is not null', 'not coalesce(s."isClosed", false)']; applyRecordScopeClause(ic, iv, user, 'OPPORTUNITY', 1, 'o');
        const rows = await query<{ id: string; programId: string }>(`select o.id, t."programId" from "Opportunity" o join "OpportunityType" t on t.id=o."opportunityTypeId" and t."tenantId"=o."tenantId" left join "StageDefinition" s on s.id=o."stageId" where ${ic.join(' and ')} limit 2`, iv);
        if (rows.length === 1) implied = { leadId, opportunityId: rows[0].id, programId: rows[0].programId };
        else implied = { leadId, opportunityId: null, programId: null };
    }
```
       and return `{ leads, programs, stages, courses, intakes, opportunities, implied }`.
     - `createApplication`: the lead check (`:90-91`) becomes a select of the owner: `const leadRow = await queryOne<{ ownerId: string | null }>(\`select l."ownerId" from "Lead" l where ${lc.join(' and ')}\`, lv, tx); if (!leadRow) throw …` (same error). The opportunity query (`:101`) also selects `o."ownerId"` (`queryOne<{ opportunityTypeId: string; ownerId: string | null }>`) and keeps it in `let opportunityOwnerId: string | null = null`. Before the insert (`:115`) add:
```ts
        // C5: the record's owner owns the application (lead's owner, else the opportunity's),
        // provided the creator can still see it; otherwise the creator.
        const candidateIds = [leadRow.ownerId, opportunityOwnerId].filter((value): value is string => !!value);
        const people = candidateIds.length ? await query<{ id: string; teamId: string | null; eligible: boolean }>(
            `select u.id, u."teamId"::text as "teamId", (u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole','false') <> 'true') as eligible
             from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.id = any($2::text[])`, [user.tenantId, candidateIds], tx) : [];
        const byId = new Map(people.map((person) => [person.id, person]));
        const ownerId = pickApplicationOwner([leadRow.ownerId ? byId.get(leadRow.ownerId) ?? null : null, opportunityOwnerId ? byId.get(opportunityOwnerId) ?? null : null], { id: user.id, teamId: user.teamId ?? null, access: user.isTenantAdmin || user.isPlatformAdmin ? 'ALL' : recordAccessLevel(user) });
```
       and change the insert to `… "ownerId","createdBy","requestKey","requestHash") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)` with values `[applicationId, user.tenantId, applicationNumber, input.leadId, input.opportunityId, input.programId, input.courseId, input.intakeId, input.stageId, ownerId, user.id, input.requestKey, hash]`. Add `ownerId` to the audit payload (`:118`): `{applicationNumber, programId: input.programId, ownerId}`.
  3. `options/route.ts`: pass `p.get('opportunityId')` as the fifth argument.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/application-defaults.test.ts tests/application-*.test.ts`.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`, `npm run lint:crm`; existing smokes `npx tsx scripts/application-workflow-smoke.ts scripts/application-phase-one-smoke.ts` still pass (their creator owns the lead, so the owner doesn't change). Database path of the new rule: P14.

---

### Task P8: "Start application" from a lead or opportunity, prefilled  (fixes: C5, UX-6)

**Why:** the only way to create an application is Applications › New application (`src/app/dashboard/applications/page.tsx:200-215`, dialog `:280-387`): search the student again, pick the program again, pick the only stage. Lead and opportunity menus have no entry (`leads/[id]/page.tsx:216-231`, `opportunities/[id]/page.tsx:211-225`).

**Files:**
- Create `src/components/applications/create-application-dialog.tsx` (the dialog and its draft logic, moved from the page)
- Modify `src/lib/application-defaults.ts` (add `applicationPrefill`)
- Modify `src/app/dashboard/applications/page.tsx:1-149`, `:200-215`, `:280-387` (use the component)
- Modify `src/app/dashboard/leads/[id]/page.tsx` (menu item, dialog), `src/app/dashboard/opportunities/[id]/page.tsx` (same)
- Test: extend `tests/application-defaults.test.ts`

**Interfaces (produced):**
```ts
export type ApplicationForm = { leadId: string; programId: string; stageId: string; courseId: string; intakeId: string; opportunityId: string; requestKey: string };
export type ApplicationOptions = { programs: Array<{ id: string }>; stages: Array<{ id: string }>; courses: Array<{ id: string }>; intakes: Array<{ id: string }>; opportunities: Array<{ id: string }>; implied?: ApplicationImplied };
export function applicationPrefill(form: ApplicationForm, options: ApplicationOptions): Partial<ApplicationForm>; // only fills empty fields
// create-application-dialog.tsx
export function CreateApplicationDialog(props: { open: boolean; onClose: () => void; defaults?: { leadId?: string | null; opportunityId?: string | null } }): JSX.Element;
```
**Auto-pick rules** (`applicationPrefill`): program ← `implied.programId`, else the only active program; opportunity ← `implied.opportunityId`, else the only matching opportunity; stage, course and intake ← the only option when exactly one exists. A field the user already set is never overwritten. Changing the program clears stage/course/intake/opportunity as today, then the rules run again.

- [ ] **Step 1: failing test.** Append to `tests/application-defaults.test.ts`:
```ts
import { applicationPrefill, type ApplicationForm } from "@/lib/application-defaults";

const empty: ApplicationForm = { leadId: "l1", programId: "", stageId: "", courseId: "", intakeId: "", opportunityId: "", requestKey: "k" };

describe("applicationPrefill (C5)", () => {
  it("takes the program and opportunity implied by the opportunity", () => {
    expect(applicationPrefill(empty, { programs: [{ id: "p1" }, { id: "p2" }], stages: [], courses: [], intakes: [], opportunities: [], implied: { leadId: "l1", opportunityId: "o1", programId: "p2" } }))
      .toEqual({ programId: "p2", opportunityId: "o1" });
  });
  it("auto-picks the only program, stage, course, intake and opportunity", () => {
    expect(applicationPrefill(empty, { programs: [{ id: "p1" }], stages: [{ id: "s1" }], courses: [{ id: "c1" }], intakes: [{ id: "i1" }], opportunities: [{ id: "o9" }] }))
      .toEqual({ programId: "p1", stageId: "s1", courseId: "c1", intakeId: "i1", opportunityId: "o9" });
  });
  it("leaves a choice open when there are several", () => {
    expect(applicationPrefill({ ...empty, programId: "p1" }, { programs: [{ id: "p1" }], stages: [{ id: "s1" }, { id: "s2" }], courses: [], intakes: [{ id: "i1" }, { id: "i2" }], opportunities: [] })).toEqual({});
  });
  it("never overwrites what the user chose", () => {
    expect(applicationPrefill({ ...empty, programId: "p3", stageId: "s2" }, { programs: [{ id: "p3" }], stages: [{ id: "s1" }], courses: [], intakes: [], opportunities: [], implied: { leadId: "l1", opportunityId: "o1", programId: "p2" } }))
      .toEqual({ opportunityId: "o1" });
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/application-defaults.test.ts` → `applicationPrefill` not exported.
- [ ] **Step 3: implementation.**
  1. Append to `src/lib/application-defaults.ts`:
```ts
export type ApplicationForm = { leadId: string; programId: string; stageId: string; courseId: string; intakeId: string; opportunityId: string; requestKey: string };
export type ApplicationOptions = {
    programs: Array<{ id: string }>;
    stages: Array<{ id: string }>;
    courses: Array<{ id: string }>;
    intakes: Array<{ id: string }>;
    opportunities: Array<{ id: string }>;
    implied?: ApplicationImplied;
};

const only = (items: Array<{ id: string }>) => (items.length === 1 ? items[0].id : "");

// Fills empty fields only: what the record implies first, then any field with a single option.
export function applicationPrefill(form: ApplicationForm, options: ApplicationOptions): Partial<ApplicationForm> {
    const patch: Partial<ApplicationForm> = {};
    const implied = options.implied;
    if (!form.programId) {
        const programId = implied?.programId && options.programs.some((program) => program.id === implied.programId) ? implied.programId : only(options.programs);
        if (programId) patch.programId = programId;
    }
    // Stage, course and intake lists belong to the program already chosen.
    if (form.programId) {
        if (!form.stageId && only(options.stages)) patch.stageId = only(options.stages);
        if (!form.courseId && only(options.courses)) patch.courseId = only(options.courses);
        if (!form.intakeId && only(options.intakes)) patch.intakeId = only(options.intakes);
    } else if (patch.programId && options.stages.length) {
        if (only(options.stages)) patch.stageId = only(options.stages);
        if (only(options.courses)) patch.courseId = only(options.courses);
        if (only(options.intakes)) patch.intakeId = only(options.intakes);
    }
    if (!form.opportunityId) {
        const opportunityId = implied?.opportunityId || only(options.opportunities);
        if (opportunityId) patch.opportunityId = opportunityId;
    }
    return patch;
}
```
     (The second test passes stages for an unset program: the list is what the server returned for the auto-picked program on the same request, see the dialog's two-step load below.)
  2. Create `src/components/applications/create-application-dialog.tsx`. Move into it, unchanged unless noted: `EMPTY` (`page.tsx:23`), the draft (`:37-59`), the option state and loader (`:60-125`), `create` (`:126-149`) and the `<StandardDialog>` (`:280-387`). Changes:
     - props `{ open, onClose, defaults }`; the draft key is `defaults?.leadId || defaults?.opportunityId ? \`application:create:${defaults.leadId ?? ""}:${defaults.opportunityId ?? ""}\` : "application:create"`;
     - on open with no draft, start from `{ ...EMPTY, leadId: defaults?.leadId ?? "", opportunityId: defaults?.opportunityId ?? "", requestKey: crypto.randomUUID() }` (moved from the page's button, `:204-209`);
     - the options URL adds `&opportunityId=${encodeURIComponent(form.opportunityId)}`;
     - after options arrive: `const patch = applicationPrefill(form, value); if (Object.keys(patch).length) update({ values: { form: { ...form, ...patch } }, dirty: draft.dirty });` (a `programId` in the patch triggers the existing effect, which reloads stages/courses/intakes for it; the next run fills the single ones);
     - the "Find applicant" input and the Applicant select (`:311-333`) are replaced by `<Label htmlFor="application-lead">Applicant</Label><RecordPicker id="application-lead" entity="lead" value={form.leadId || null} allowClear={false} onChange={(id) => setField("leadId", id ?? "")} placeholder="Search for a lead" />` (C2; the server `leads` list is no longer used by the UI);
     - under the fields: `<p className="text-xs text-muted-foreground">Owner: the lead&apos;s owner (or the opportunity&apos;s), when you can see their applications; otherwise you.</p>`;
     - `create` closes with `onClose()` and pushes to the new application.
     In `applications/page.tsx` delete the moved code and render `<CreateApplicationDialog open={open} onClose={() => setOpen(false)} />`; the New application button becomes `onClick={() => setOpen(true)}`.
  3. Lead page: import `canUseApplications` and `CreateApplicationDialog`, add `const catalogEnabled = useModuleEnabled("PRODUCT_CATALOG");` and `const [showApplicationDialog, setShowApplicationDialog] = useState(false);`; add after "Create case" in `menuItems`:
```tsx
        { label: "Start application", icon: <GraduationCap className="size-4" />, onSelect: () => setShowApplicationDialog(true), hidden: !catalogEnabled || !canUseApplications(user, "create") },
```
     (import `GraduationCap` from lucide-react) and next to the other dialogs: `{showApplicationDialog ? <CreateApplicationDialog open onClose={() => setShowApplicationDialog(false)} defaults={{ leadId: lead.id }} /> : null}`.
     Opportunity page: the same item and dialog with `defaults={{ leadId: opportunity.leadId, opportunityId: opportunity.id }}`.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/application-defaults.test.ts`.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .`, `npm run lint:crm`, `npx tsx scripts/application-workflow-smoke.ts`. Manual: an opportunity whose type is linked to a program › More › Start application → Applicant, Program, Linked opportunity and (single) Initial stage are filled; Create → lands on the application. A lead with one open opportunity → same. A lead with none → Applicant only; picking a program fills its single stage. Applications › New application still works. 1440/390 px, light/dark.

---

### Task P9: The application links back to its lead and opportunity  (fixes: C5, UX-56 part)

**Why:** the application page lists details without links (`src/app/dashboard/applications/[id]/page.tsx:46-64`); from it a counsellor can't open or call the student.

**Files:**
- Modify `src/app/dashboard/applications/[id]/page.tsx:1-88`
- Create `src/lib/application-links.ts`; test `tests/application-links.test.ts`

**Interfaces (produced):**
```ts
export type ApplicationLink = { label: "Lead" | "Opportunity"; text: string; href: string };
export function applicationLinks(record: { leadId?: string | null; applicantName?: string | null; opportunityId?: string | null; opportunityTitle?: string | null }): ApplicationLink[];
```

- [ ] **Step 1: failing test.** `tests/application-links.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { applicationLinks } from "@/lib/application-links";

describe("applicationLinks (C5)", () => {
  it("links the lead and the opportunity by name", () => {
    expect(applicationLinks({ leadId: "l1", applicantName: "Aarav", opportunityId: "o1", opportunityTitle: "University 3 – MBA 2026" })).toEqual([
      { label: "Lead", text: "Aarav", href: "/dashboard/leads/l1" },
      { label: "Opportunity", text: "University 3 – MBA 2026", href: "/dashboard/opportunities/o1" },
    ]);
  });
  it("skips what isn't linked and never shows a bare id", () => {
    expect(applicationLinks({ leadId: "l1", applicantName: null, opportunityId: null })).toEqual([{ label: "Lead", text: "Applicant", href: "/dashboard/leads/l1" }]);
    expect(applicationLinks({})).toEqual([]);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.**
  1. `src/lib/application-links.ts`:
```ts
// Where an application points back to (C5): its student and the opportunity it came from.
export type ApplicationLink = { label: "Lead" | "Opportunity"; text: string; href: string };
export function applicationLinks(record: { leadId?: string | null; applicantName?: string | null; opportunityId?: string | null; opportunityTitle?: string | null }): ApplicationLink[] {
    const links: ApplicationLink[] = [];
    if (record.leadId) links.push({ label: "Lead", text: record.applicantName || "Applicant", href: `/dashboard/leads/${encodeURIComponent(record.leadId)}` });
    if (record.opportunityId) links.push({ label: "Opportunity", text: record.opportunityTitle || "Opportunity", href: `/dashboard/opportunities/${encodeURIComponent(record.opportunityId)}` });
    return links;
}
```
  2. Application page: add state `const [lead, setLead] = useState<any>(null);` and, when `record?.leadId` changes, `apiFetch("/leads/" + record.leadId).then(setLead).catch(() => setLead(null))` (scoped and masked by the leads API; a lead the user can't open shows the name without contact buttons). Under `<PageHeader …>` render:
```tsx
                    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                        {applicationLinks(record).map((link) => (
                            <span key={link.label} className="min-w-0">
                                <span className="text-muted-foreground">{link.label}: </span>
                                <Link href={link.href} className="font-medium hover:underline">{link.text}</Link>
                            </span>
                        ))}
                        {lead?.phone && !lead.phoneReviewReason ? (
                            <span className="flex items-center gap-1.5">
                                {telephonyEnabled ? (
                                    <Button size="sm" variant="outline" onClick={() => placeCall(lead.phone, { leadId: record.leadId, opportunityId: record.opportunityId })}><PhoneCall className="size-4" />Call</Button>
                                ) : (
                                    <Button size="sm" variant="outline" asChild><a href={telHref(lead.phone) ?? undefined}><Phone className="size-4" />Call</a></Button>
                                )}
                                {whatsAppHref(lead.phone) ? (
                                    <Button size="sm" variant="outline" asChild><a href={whatsAppHref(lead.phone)!} target="_blank" rel="noopener noreferrer"><MessageCircle className="size-4" />WhatsApp</a></Button>
                                ) : null}
                            </span>
                        ) : null}
                    </div>
```
     with `const telephonyEnabled = useModuleEnabled("TELEPHONY"); const { call: placeCall } = useClickToCall();` and imports `applicationLinks`, `useModuleEnabled`, `useClickToCall`, `telHref, whatsAppHref` from `@/lib/phone-client`, `Phone, PhoneCall, MessageCircle` from lucide-react.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/application-links.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint. Manual: an application created in P8 shows "Lead: <name> · Opportunity: <title>" and Call / WhatsApp; the links open the records. 390 px: wraps.

---

### Task P10: The header Create menu creates from the current record  (fixes: C1)

**Why:** Create › Opportunity on a lead page passes nothing (`src/components/layout/header.tsx:236-241`); Create › Activity on an opportunity passes only the opportunity (`:247-248`); Task gets only the URL id (`:140`); there is no Case or Application (`:132-145`). The command palette's Task command does the same (`src/components/search/global-search.tsx:214-219`).

**Files:**
- Create `src/lib/create-menu.ts`; test `tests/create-menu.test.ts`
- Modify `src/components/layout/header.tsx:3-253`
- Modify `src/components/search/global-search.tsx:105-125`, `:214-219`, `:247` (take the defaults from the header)

**Interfaces (produced):**
```ts
export type CreateMenuItemId = "lead" | "opportunity" | "task" | "activity" | "case" | "application";
export function createMenuItems(input: { canWrite: (module: string) => boolean; opportunityEnabled: boolean; serviceDeskEnabled: boolean; applicationsAllowed: boolean }): CreateMenuItemId[];
export function taskCreateHref(defaults: RecordDefaults): string; // "/dashboard/tasks?create=1&leadId=…&opportunityId=…"
// GlobalSearch gains prop recordDefaults?: RecordDefaults (replaces its own contextualRecordDefaults call)
```

- [ ] **Step 1: failing test.** `tests/create-menu.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { createMenuItems, taskCreateHref } from "@/lib/create-menu";

const all = () => true;

describe("header Create menu (C1)", () => {
  it("offers case and application when their modules and permissions allow", () => {
    expect(createMenuItems({ canWrite: all, opportunityEnabled: true, serviceDeskEnabled: true, applicationsAllowed: true })).toEqual(["lead", "opportunity", "task", "activity", "case", "application"]);
  });
  it("hides what the user or workspace can't create", () => {
    expect(createMenuItems({ canWrite: (module) => module !== "opportunities", opportunityEnabled: true, serviceDeskEnabled: false, applicationsAllowed: false })).toEqual(["lead", "task", "activity"]);
    expect(createMenuItems({ canWrite: all, opportunityEnabled: false, serviceDeskEnabled: true, applicationsAllowed: false })).toEqual(["lead", "task", "activity", "case"]);
  });
  it("a task started on an opportunity carries the opportunity and its lead", () => {
    expect(taskCreateHref({ opportunityId: "o1", leadId: "l1" })).toBe("/dashboard/tasks?create=1&leadId=l1&opportunityId=o1");
    expect(taskCreateHref({})).toBe("/dashboard/tasks?create=1");
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.**
  1. `src/lib/create-menu.ts`:
```ts
import type { RecordDefaults } from "@/lib/contextual-defaults";

// The header's Create menu (C1): which record types this user can create here.
export type CreateMenuItemId = "lead" | "opportunity" | "task" | "activity" | "case" | "application";
export function createMenuItems(input: { canWrite: (module: string) => boolean; opportunityEnabled: boolean; serviceDeskEnabled: boolean; applicationsAllowed: boolean }): CreateMenuItemId[] {
    const items: CreateMenuItemId[] = [];
    if (input.canWrite("leads")) items.push("lead");
    if (input.canWrite("opportunities") && input.opportunityEnabled) items.push("opportunity");
    if (input.canWrite("tasks")) items.push("task");
    if (input.canWrite("activities")) items.push("activity");
    if (input.serviceDeskEnabled) items.push("case");
    if (input.applicationsAllowed) items.push("application");
    return items;
}

export function taskCreateHref(defaults: RecordDefaults): string {
    const params = new URLSearchParams({ create: "1" });
    if (defaults.leadId) params.set("leadId", defaults.leadId);
    if (defaults.opportunityId) params.set("opportunityId", defaults.opportunityId);
    return `/dashboard/tasks?${params.toString()}`;
}
```
  2. `header.tsx`:
     - imports: replace `contextualRecordDefaults` (`:30`) with `useRecordContext` from `@/hooks/use-record-context`; add `createMenuItems, taskCreateHref` from `@/lib/create-menu`, `CreateCaseButton`, `CreateApplicationDialog`, `useModuleEnabled` from `@/components/auth/feature-gate`, `canUseApplications` from `@/lib/application-access`.
     - state: add `const [createCaseOpen, setCreateCaseOpen] = React.useState(false); const [createApplicationOpen, setCreateApplicationOpen] = React.useState(false);`
     - replace `const contextDefaults = contextualRecordDefaults(pathname);` (`:51`) and the `contextQuery` helper (`:56-62`) with:
```tsx
    // C1: the record on screen (lead, opportunity, case or application) and what it implies.
    const { defaults: contextDefaults } = useRecordContext(pathname);
    const serviceDeskEnabled = useModuleEnabled('SERVICE_DESK');
    const catalogEnabled = useModuleEnabled('PRODUCT_CATALOG');
    const menuItems = createMenuItems({
        canWrite: canAccessModule,
        opportunityEnabled: user?.features?.opportunityEnabled !== false,
        serviceDeskEnabled,
        applicationsAllowed: catalogEnabled && canUseApplications(user as any, 'create'),
    });
```
     - the menu content (`:131-145`) becomes:
```tsx
                            {menuItems.includes('lead') && <DropdownMenuItem onSelect={() => setCreateLeadOpen(true)}>Lead</DropdownMenuItem>}
                            {menuItems.includes('opportunity') && <DropdownMenuItem onSelect={() => setCreateOpportunityOpen(true)}>Opportunity</DropdownMenuItem>}
                            {menuItems.includes('task') && <DropdownMenuItem onSelect={() => router.push(taskCreateHref(contextDefaults))}>Task</DropdownMenuItem>}
                            {menuItems.includes('activity') && <DropdownMenuItem onSelect={() => setCreateActivityOpen(true)}>Activity</DropdownMenuItem>}
                            {menuItems.includes('case') && <DropdownMenuItem onSelect={() => setCreateCaseOpen(true)}>Case</DropdownMenuItem>}
                            {menuItems.includes('application') && <DropdownMenuItem onSelect={() => setCreateApplicationOpen(true)}>Application</DropdownMenuItem>}
```
     - dialogs: `CreateOpportunityDialog` gets `defaultLeadId={contextDefaults.leadId}` (`:236-241`); `CreateActivityDialog` keeps both defaults (now the opportunity's lead too, `:247-248`); add
```tsx
                {serviceDeskEnabled ? (
                    <CreateCaseButton open={createCaseOpen} onOpenChange={setCreateCaseOpen} relatedLeadId={contextDefaults.leadId} relatedOpportunityId={contextDefaults.opportunityId} requesterName={contextDefaults.requesterName} requesterEmail={contextDefaults.requesterEmail} requesterPhone={contextDefaults.requesterPhone} />
                ) : null}
                {createApplicationOpen ? <CreateApplicationDialog open onClose={() => setCreateApplicationOpen(false)} defaults={{ leadId: contextDefaults.leadId, opportunityId: contextDefaults.opportunityId }} /> : null}
```
     - pass `recordDefaults={contextDefaults}` to `<GlobalSearch …>` (`:223-229`).
     The dialogs re-mount per open, so a stale record from the previous page is never used; `CreateOpportunityDialog` reads `defaultLeadId` on each open because `OpportunityForm` receives a new `initialData` object.
  3. `global-search.tsx`: add `recordDefaults?: RecordDefaults` to the props (`:105-116`), replace `const contextDefaults = contextualRecordDefaults(pathname);` (`:122`) with `const contextDefaults = recordDefaults ?? contextualRecordDefaults(pathname);` (keep the import for the fallback), and replace the Task command's param building (`:214-219`) with `go(taskCreateHref(contextDefaults))`.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/create-menu.test.ts tests/contextual-defaults.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint. Manual:
  - lead page › Create › Opportunity → lead chosen; › Case → requester = lead; › Application → applicant chosen;
  - opportunity page › Create › Activity → lead **and** opportunity filled; › Task → the task editor shows both; › Application → program from the type;
  - case page › Create › Task → the case's lead and opportunity;
  - application page › Create › Activity → its lead and opportunity;
  - Leads list › Create › Case → empty requester, no link;
  - a rep without Service Desk → no Case item; a partner → no Application item.

---

### Task P11: Telephony server: call status, linking a call to a lead, outcomes tied to the call  (fixes: C3, UX-11, server)

**Why:**
- Click-to-call already returns `callLogId` (`src/lib/server/crm.ts:2321-2484`, returned at `:2474`), but there is no way to ask "has this call ended?". The only call-log API lists the newest 100 calls of the whole workspace (`src/app/api/integrations/telephony/call-logs/route.ts:6-16`, `listTelephonyCallLogsForTenant`, `crm.ts:2249-2262`, no record scoping).
- `logCallDispositionForTenant` (`src/lib/server/dispositions.ts:289-390`) stores a given `callLogId` without checking it belongs to the workspace, and doesn't take the lead, opportunity or activity from the call, so an outcome logged "for the call" from the call center may have no record at all.
- An unmatched inbound call can't be linked to the lead created for it (`providers/inbound-call-popup-provider.tsx:256-266` only creates the lead).
- The status sets (`telephony-webhook.ts:21-25`) are private to the server; the browser needs the same "ended" rule.

**Access rule for one call** (same idea as recordings, `call-recordings.ts:82-95`): workspace admin; or the call's agent; or someone who can open its lead or opportunity; or a user who was sent this call's incoming-call popup (`Notification.data.callLogId`, written at `telephony-webhook.ts:189-196`).

**Files:**
- Create `src/lib/telephony-call-status.ts` (client-safe)
- Modify `src/lib/server/telephony-webhook.ts:21-25` (import the sets)
- Create `src/lib/server/call-log-access.ts`
- Create `src/app/api/integrations/telephony/call-logs/[id]/route.ts` (GET) and `src/app/api/integrations/telephony/call-logs/[id]/link/route.ts` (POST)
- Modify `src/lib/server/dispositions.ts:289-320` and `:362-369`; `src/app/api/call-dispositions/route.ts:23-41`
- Test: create `tests/telephony-call-status.test.ts`, `tests/call-log-access.test.ts`

**Interfaces (produced):**
```ts
// src/lib/telephony-call-status.ts
export const ANSWERED_CALL_STATUSES: ReadonlySet<string>; // completed
export const MISSED_CALL_STATUSES: ReadonlySet<string>;   // missed, no-answer
export const FAILED_CALL_STATUSES: ReadonlySet<string>;   // failed, busy
export const VOICEMAIL_CALL_STATUSES: ReadonlySet<string>; // voicemail
export const TERMINAL_CALL_STATUSES: ReadonlySet<string>;
export function isTerminalCallStatus(status: unknown): boolean;
export function isMissedCallStatus(status: unknown): boolean;
export function callbackNumber(call: { direction?: string | null; fromNumber?: string | null; toNumber?: string | null }): string | null;
export function pickDispositionGroup(groups: Array<{ id: string; isActive?: boolean }>, restrictToGroupId?: string | null): string;
export function suggestDispositionOutcome(outcomes: Array<{ id: string; name: string; parentOutcomeId: string | null; isActive?: boolean }>, callStatus?: string | null): string;
export type CallForDisposition = { id: string; leadId: string | null; opportunityId: string | null; activityId: string | null };
export function mergeDispositionWithCall<T extends { leadId?: string | null; opportunityId?: string | null; activityId?: string | null }>(input: T, call: CallForDisposition): T;
// src/lib/server/call-log-access.ts
export type CallLogView = { id: string; status: string; direction: string; fromNumber: string | null; toNumber: string | null; duration: number | null; leadId: string | null; opportunityId: string | null; activityId: string | null; startedAt: string; endedAt: string | null; terminal: boolean };
export async function getCallLogForUser(user: TenantUser, callLogId: string): Promise<CallLogView>; // throws CALL_LOG_NOT_FOUND | FORBIDDEN
export async function linkCallLogToLead(user: TenantUser, callLogId: string, leadId: string): Promise<CallLogView>; // throws CALL_ALREADY_LINKED | LEAD_NOT_FOUND
// GET  /api/integrations/telephony/call-logs/<id>       -> 200 CallLogView | 400 "Call not found" | 403
// POST /api/integrations/telephony/call-logs/<id>/link {leadId} -> 200 CallLogView | 409 "This call is already linked to another lead" | 400
// POST /api/call-dispositions with callLogId: lead/opportunity/activity default to the call's; an unlinked call gets the lead.
```
**Outcome suggestion:** missed/no-answer → an active top-level outcome named like "No answer"/"Not reachable"/"Missed"; busy → "Busy"; voicemail → "Voicemail"; completed → nothing (the counsellor chooses what was said). Matching is case-insensitive on the outcome name.

- [ ] **Step 1: failing tests.**
  1. `tests/telephony-call-status.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { callbackNumber, isMissedCallStatus, isTerminalCallStatus, mergeDispositionWithCall, pickDispositionGroup, suggestDispositionOutcome } from "@/lib/telephony-call-status";

describe("call status (C3)", () => {
  it("knows when a call has ended", () => {
    for (const status of ["completed", "missed", "no-answer", "busy", "failed", "voicemail"]) expect(isTerminalCallStatus(status)).toBe(true);
    for (const status of ["dialing", "ringing", "answered", "in-progress", "not-attempted", null]) expect(isTerminalCallStatus(status)).toBe(false);
    expect(isMissedCallStatus("no-answer")).toBe(true);
    expect(isMissedCallStatus("completed")).toBe(false);
  });
  it("calls back the other party", () => {
    expect(callbackNumber({ direction: "INBOUND", fromNumber: "+919812345678", toNumber: "+918000000000" })).toBe("+919812345678");
    expect(callbackNumber({ direction: "OUTBOUND", fromNumber: "+918000000000", toNumber: "+919812345678" })).toBe("+919812345678");
    expect(callbackNumber({ direction: "INBOUND" })).toBeNull();
  });
});

describe("Log outcome prefill (C3)", () => {
  const outcomes = [
    { id: "o1", name: "Interested", parentOutcomeId: null },
    { id: "o2", name: "No answer", parentOutcomeId: null },
    { id: "o3", name: "Busy", parentOutcomeId: null },
    { id: "o4", name: "Not reachable", parentOutcomeId: "o2" },
    { id: "o5", name: "Voicemail", parentOutcomeId: null, isActive: false },
  ];
  it("uses the campaign's group, else the only active group", () => {
    expect(pickDispositionGroup([{ id: "g1" }, { id: "g2" }], "g2")).toBe("g2");
    expect(pickDispositionGroup([{ id: "g1" }, { id: "g2", isActive: false }])).toBe("g1");
    expect(pickDispositionGroup([{ id: "g1" }, { id: "g2" }])).toBe("");
  });
  it("suggests the matching top-level outcome for unanswered calls only", () => {
    expect(suggestDispositionOutcome(outcomes, "no-answer")).toBe("o2");
    expect(suggestDispositionOutcome(outcomes, "busy")).toBe("o3");
    expect(suggestDispositionOutcome(outcomes, "voicemail")).toBe("");
    expect(suggestDispositionOutcome(outcomes, "completed")).toBe("");
    expect(suggestDispositionOutcome(outcomes, null)).toBe("");
  });
  it("an outcome logged for a call takes the call's records unless given", () => {
    const call = { id: "c1", leadId: "l1", opportunityId: "op1", activityId: "a1" };
    expect(mergeDispositionWithCall({ dispositionOutcomeId: "o1" } as any, call)).toEqual({ dispositionOutcomeId: "o1", leadId: "l1", opportunityId: "op1", activityId: "a1" });
    expect(mergeDispositionWithCall({ leadId: "l9" }, { id: "c2", leadId: null, opportunityId: null, activityId: null })).toEqual({ leadId: "l9", opportunityId: null, activityId: null });
  });
});
```
  2. `tests/call-log-access.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leads = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));
const opportunities = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const crm = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const activities = vi.hoisted(() => ({ createActivityForTenant: vi.fn(), ensureSystemActivityType: vi.fn().mockResolvedValue("call-type") }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/repositories/leads-postgres", () => leads);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunities);
vi.mock("@/lib/server/crm", () => crm);
vi.mock("@/lib/repositories/activities-postgres", () => activities);
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined) }));

import { getCallLogForUser, linkCallLogToLead } from "@/lib/server/call-log-access";

const rep = { id: "rep", tenantId: "t1", role: { permissions: { recordAccess: "OWN", modules: {} } } };
const call = { id: "c1", status: "missed", direction: "INBOUND", fromNumber: "+919812345678", toNumber: null, duration: null, leadId: null, opportunityId: null, activityId: null, agentId: "someone", startedAt: "2026-12-05T10:00:00Z", endedAt: null };

describe("one call's access (C3)", () => {
  beforeEach(() => {
    for (const fn of Object.values(db)) fn.mockReset();
    leads.getLeadForTenant.mockReset();
    opportunities.getOpportunityForTenant.mockReset();
    activities.createActivityForTenant.mockReset().mockResolvedValue({ id: "act-1" });
  });
  it("the agent sees their own call", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" });
    expect((await getCallLogForUser(rep as any, "c1")).terminal).toBe(true);
  });
  it("a user who got the incoming-call popup sees the unmatched call", async () => {
    db.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce({ found: 1 });
    expect((await getCallLogForUser(rep as any, "c1")).id).toBe("c1");
    expect(db.queryOne.mock.calls[1][0]).toContain(`data->>'callLogId'`);
  });
  it("anyone else is refused, and another workspace's call is not found", async () => {
    db.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce(null);
    await expect(getCallLogForUser(rep as any, "c1")).rejects.toThrow("FORBIDDEN");
    db.queryOne.mockResolvedValueOnce(null);
    await expect(getCallLogForUser(rep as any, "c1")).rejects.toThrow("CALL_LOG_NOT_FOUND");
  });
  it("links an unmatched call to a lead the user can open and logs its call activity", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" }).mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l1" });
    leads.getLeadForTenant.mockResolvedValue({ id: "l1" });
    db.execute.mockResolvedValue(1);
    const linked = await linkCallLogToLead(rep as any, "c1", "l1");
    expect(linked.leadId).toBe("l1");
    expect(db.execute.mock.calls[0][0]).toContain(`"leadId" is null`);
    expect(activities.createActivityForTenant).toHaveBeenCalledWith(rep, expect.objectContaining({ typeId: "call-type", leadId: "l1", outcome: "missed" }), { system: true });
  });
  it("refuses to move a call that is already linked to another lead", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l2" });
    await expect(linkCallLogToLead(rep as any, "c1", "l1")).rejects.toThrow("CALL_ALREADY_LINKED");
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/telephony-call-status.test.ts tests/call-log-access.test.ts` → both modules not found.
- [ ] **Step 3: implementation.**
  1. `src/lib/telephony-call-status.ts`:
```ts
// Call statuses and "Log outcome" prefill rules (C3). Client-safe: the server's call-event
// handling and the browser's active-call tracker use the same definition of "ended".
export const ANSWERED_CALL_STATUSES: ReadonlySet<string> = new Set(["completed"]);
export const MISSED_CALL_STATUSES: ReadonlySet<string> = new Set(["missed", "no-answer"]);
export const FAILED_CALL_STATUSES: ReadonlySet<string> = new Set(["failed", "busy"]);
export const VOICEMAIL_CALL_STATUSES: ReadonlySet<string> = new Set(["voicemail"]);
export const TERMINAL_CALL_STATUSES: ReadonlySet<string> = new Set([...ANSWERED_CALL_STATUSES, ...MISSED_CALL_STATUSES, ...FAILED_CALL_STATUSES, ...VOICEMAIL_CALL_STATUSES]);

export function isTerminalCallStatus(status: unknown): boolean {
    return typeof status === "string" && TERMINAL_CALL_STATUSES.has(status);
}
export function isMissedCallStatus(status: unknown): boolean {
    return typeof status === "string" && MISSED_CALL_STATUSES.has(status);
}
export function callbackNumber(call: { direction?: string | null; fromNumber?: string | null; toNumber?: string | null }): string | null {
    return (call.direction === "INBOUND" ? call.fromNumber : call.toNumber) || null;
}

export function pickDispositionGroup(groups: Array<{ id: string; isActive?: boolean }>, restrictToGroupId?: string | null): string {
    if (restrictToGroupId) return restrictToGroupId;
    const active = groups.filter((group) => group.isActive !== false);
    return active.length === 1 ? active[0].id : "";
}

const SUGGESTED: Array<[ReadonlySet<string>, RegExp]> = [
    [MISSED_CALL_STATUSES, /no[\s-]?answer|not reachable|unreachable|missed|did not pick|didn't pick/i],
    [new Set(["busy"]), /busy/i],
    [VOICEMAIL_CALL_STATUSES, /voice\s?mail/i],
];
export function suggestDispositionOutcome(outcomes: Array<{ id: string; name: string; parentOutcomeId: string | null; isActive?: boolean }>, callStatus?: string | null): string {
    if (!callStatus) return "";
    const rule = SUGGESTED.find(([statuses]) => statuses.has(callStatus));
    if (!rule) return "";
    return outcomes.find((outcome) => !outcome.parentOutcomeId && outcome.isActive !== false && rule[1].test(outcome.name))?.id ?? "";
}

export type CallForDisposition = { id: string; leadId: string | null; opportunityId: string | null; activityId: string | null };
export function mergeDispositionWithCall<T extends { leadId?: string | null; opportunityId?: string | null; activityId?: string | null }>(input: T, call: CallForDisposition): T {
    return { ...input, leadId: input.leadId || call.leadId, opportunityId: input.opportunityId || call.opportunityId, activityId: input.activityId || call.activityId };
}
```
  2. `telephony-webhook.ts`: replace `:21-25` with
```ts
import { ANSWERED_CALL_STATUSES as ANSWERED_STATUSES, MISSED_CALL_STATUSES as MISSED_STATUSES, FAILED_CALL_STATUSES as FAILED_STATUSES, TERMINAL_CALL_STATUSES as TERMINAL_STATUSES } from "@/lib/telephony-call-status";
```
     (moved to the import block at the top; `VOICEMAIL_STATUSES` was only used to build the terminal set).
  3. `src/lib/server/call-log-access.ts`:
```ts
import { query, queryOne, execute } from "@/lib/db/query";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { createActivityForTenant, ensureSystemActivityType } from "@/lib/repositories/activities-postgres";
import { createAuditLog } from "@/lib/server/crm";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { isTerminalCallStatus } from "@/lib/telephony-call-status";

type TenantUser = { id: string; tenantId: string | null; isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: any };
export type CallLogView = { id: string; status: string; direction: string; fromNumber: string | null; toNumber: string | null; duration: number | null; leadId: string | null; opportunityId: string | null; activityId: string | null; startedAt: string; endedAt: string | null; terminal: boolean };

const COLUMNS = `id, status, direction, "fromNumber", "toNumber", duration, "leadId"::text as "leadId", "opportunityId"::text as "opportunityId", "activityId"::text as "activityId", "agentId", "startedAt", "endedAt"`;

function view(row: any): CallLogView {
  const { agentId: _agentId, ...rest } = row;
  return { ...rest, terminal: isTerminalCallStatus(row.status) };
}

// One call, for the person who placed or took it, anyone who can open its record, an admin,
// or a user who was shown its incoming-call popup (C3). Never the whole workspace's call list.
export async function getCallLogForUser(user: TenantUser, callLogId: string): Promise<CallLogView> {
  await assertTenantModule(user as any, "TELEPHONY");
  const row = await queryOne<any>(`select ${COLUMNS} from "TelephonyCallLog" where "tenantId" = $1 and id::text = $2 limit 1`, [user.tenantId, callLogId]);
  if (!row) throw new Error("CALL_LOG_NOT_FOUND");
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  let allowed = !!user.isTenantAdmin || !!user.isPlatformAdmin || isTenantAdminPermissions(permissions) || row.agentId === user.id;
  if (!allowed && row.leadId) allowed = !!(await getLeadForTenant(user as any, row.leadId).catch(() => null));
  if (!allowed && row.opportunityId) allowed = !!(await getOpportunityForTenant(user as any, row.opportunityId).catch(() => null));
  if (!allowed) {
    allowed = !!(await queryOne(`select 1 as found from "Notification" where "tenantId" = $1 and "userId" = $2 and data->>'callLogId' = $3 limit 1`, [user.tenantId, user.id, callLogId]));
  }
  if (!allowed) throw new Error("FORBIDDEN");
  return view(row);
}

// Link a call that matched no lead (an unknown caller) to the lead created or chosen for it, and
// log its Call activity on that lead's timeline, as a matched call would have had (C3).
export async function linkCallLogToLead(user: TenantUser, callLogId: string, leadId: string): Promise<CallLogView> {
  const call = await getCallLogForUser(user, callLogId);
  if (call.leadId === leadId) return call;
  if (call.leadId) throw new Error("CALL_ALREADY_LINKED");
  const lead = await getLeadForTenant(user as any, leadId);
  if (!lead) throw new Error("LEAD_NOT_FOUND");
  await execute(`update "TelephonyCallLog" set "leadId" = $1, "updatedAt" = now() where id::text = $2 and "tenantId" = $3 and "leadId" is null`, [leadId, callLogId, user.tenantId]);
  if (!call.activityId && call.terminal) {
    const activity = await createActivityForTenant(user as any, {
      typeId: await ensureSystemActivityType(user as any, "CALL"),
      leadId,
      outcome: call.status === "completed" ? "SUCCESS" : call.status,
      notes: [`Direction: ${call.direction}`, call.fromNumber ? `From: ${call.fromNumber}` : null, call.toNumber ? `To: ${call.toNumber}` : null, call.duration ? `Duration: ${call.duration}s` : null].filter(Boolean).join("\n"),
    }, { system: true });
    await execute(`update "TelephonyCallLog" set "activityId" = $1 where id::text = $2 and "tenantId" = $3 and "activityId" is null`, [activity.id, callLogId, user.tenantId]);
  }
  await createAuditLog(user as any, "UPDATE", "TELEPHONY_CALL_LOG", callLogId, { leadId: null }, { leadId }, null).catch(() => undefined);
  const updated = await queryOne<any>(`select ${COLUMNS} from "TelephonyCallLog" where "tenantId" = $1 and id::text = $2 limit 1`, [user.tenantId, callLogId]);
  return view(updated ?? { ...call, leadId });
}
```
     If `TelephonyCallLog` has no `updatedAt` column on your database (check `\d "TelephonyCallLog"`; `recordTelephonyCallEvent` never sets it), drop `, "updatedAt" = now()` from the first update. `query` is imported for later use by P13's list; remove it if lint flags it.
  4. Routes. `src/app/api/integrations/telephony/call-logs/[id]/route.ts`:
```ts
import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getCallLogForUser } from "@/lib/server/call-log-access";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// C3: the status of one call (the active-call tracker polls this until the call ends).
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    return NextResponse.json(await getCallLogForUser(user, id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CALL_LOG_NOT_FOUND") return badRequest("Call not found");
    if (error instanceof Error && (error.message === "FORBIDDEN" || error.message.startsWith("MODULE_DISABLED"))) return forbidden("You can't see this call");
    return serverError("Failed to load the call", error);
  }
}
```
     `src/app/api/integrations/telephony/call-logs/[id]/link/route.ts`:
```ts
import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { linkCallLogToLead } from "@/lib/server/call-log-access";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

// C3: link an unmatched call (unknown caller) to the lead created or chosen for it.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body?.leadId || typeof body.leadId !== "string") return badRequest("Choose the lead to link");
    return NextResponse.json(await linkCallLogToLead(user, id, body.leadId));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "CALL_LOG_NOT_FOUND") return badRequest("Call not found");
    if (error instanceof Error && error.message === "LEAD_NOT_FOUND") return badRequest("Lead not found or not accessible");
    if (error instanceof Error && error.message === "CALL_ALREADY_LINKED") return userMessage("This call is already linked to another lead.", 409);
    if (error instanceof Error && (error.message === "FORBIDDEN" || error.message.startsWith("MODULE_DISABLED"))) return forbidden("You can't change this call");
    return serverError("Failed to link the call", error);
  }
}
```
  5. `dispositions.ts`: import `getCallLogForUser` from `@/lib/server/call-log-access` and `mergeDispositionWithCall` from `@/lib/telephony-call-status`. Rename the parameter to `rawInput` and start the function with `let input = rawInput;`. After the required-field loop (`:300-306`) add:
```ts
  // C3: an outcome for a call belongs to that call's records (and the call must be one this
  // user may see in this workspace).
  const call = input.callLogId ? await getCallLogForUser(user as any, input.callLogId) : null;
  if (call) input = mergeDispositionWithCall(input, call);
```
     After `removeCallFromQueue` (`:367-369`) add:
```ts
  // An unmatched call logged against a lead becomes that lead's call.
  if (call && !call.leadId && input.leadId) {
    await execute(`update "TelephonyCallLog" set "leadId" = $1 where id::text = $2 and "tenantId" = $3 and "leadId" is null`, [input.leadId, call.id, tenantId]).catch(() => undefined);
  }
```
     `call-dispositions/route.ts` POST: add `if (error instanceof Error && error.message === "CALL_LOG_NOT_FOUND") return badRequest("Call not found");` and `if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("You can't log an outcome for this call");`.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/telephony-call-status.test.ts tests/call-log-access.test.ts tests/dispositions.test.ts tests/telephony-webhook.test.ts`. `dispositions.test.ts` mocks `@/lib/db/query`; add `vi.mock("@/lib/server/call-log-access", () => ({ getCallLogForUser: vi.fn(async (_u, id) => ({ id, leadId: null, opportunityId: null, activityId: null })) }))` so its existing `callLogId` cases keep working, plus one new case: with the mock returning `{ id: "call-1", leadId: "lead-9", opportunityId: null, activityId: "act-9" }` and no `leadId` in the input, the insert's values carry `lead-9` and `act-9`.
- [ ] **Step 5: Verify.** tsc, lint. Database path: P14.

---

### Task P12: Click-to-call returns the call; "Log outcome" opens when it ends  (fixes: C3, UX-11)

**Why:** `useClickToCall` (`src/hooks/use-click-to-call.ts:18-47`) drops the `callLogId` the server returns. No screen passes a call to `LogCallOutcomeDialog` (`src/components/telephony/log-call-outcome-dialog.tsx:37-57`, `callLogId` used only at `:121`), and the dialog always starts empty: group, outcome, everything (`:58-95`). Counsellors log outcomes against the record, not the call, so recordings and outcomes don't line up and queued calls never clear.

**Behaviour:** after a click-to-call that wasn't blocked, a small docked chip says "On a call with <name> · Log outcome". The tracker asks for the call's status every 3 s for the first 2 minutes, then every 10 s, and stops after 45 minutes. When the status is an ended one (P11), **Log outcome** opens with the call, its lead and opportunity, the disposition group (campaign's, or the only active one) and, for unanswered calls, the matching outcome. If the provider never reports an end (a custom dialler without webhooks), the chip's **Log outcome** button does the same by hand. One tracked call at a time; a new click-to-call replaces it.

**Files:**
- Create `src/lib/active-call.ts`; test `tests/active-call.test.ts`
- Create `src/providers/active-call-provider.tsx`
- Modify `src/app/layout.tsx:46-56` (mount it around `InboundCallPopupProvider`)
- Modify `src/hooks/use-click-to-call.ts:1-50`
- Modify `src/components/telephony/log-call-outcome-dialog.tsx:37-100`, `:140-160`

**Interfaces (produced):**
```ts
// src/lib/active-call.ts
export type TrackedCall = { callLogId: string; leadId: string | null; opportunityId: string | null; label: string | null; startedAt: number };
export function nextPollDelayMs(elapsedMs: number): number | null; // null = stop
export function shouldPromptOutcome(status: unknown, alreadyPrompted: boolean): boolean;
// src/providers/active-call-provider.tsx
export function ActiveCallProvider({ children }: { children: React.ReactNode }): JSX.Element;
export function useActiveCall(): { trackCall: (call: Omit<TrackedCall, "startedAt">) => void; openOutcome: (input: { callLogId?: string | null; leadId?: string | null; opportunityId?: string | null; callStatus?: string | null }) => void };
// LogCallOutcomeDialog gains: callStatus?: string | null
// useClickToCall().call(phone, { leadId, opportunityId, label? }) resolves to the server result including callLogId
```

- [ ] **Step 1: failing test.** `tests/active-call.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { nextPollDelayMs, shouldPromptOutcome } from "@/lib/active-call";

describe("active-call tracker (C3)", () => {
  it("polls quickly at first, then slowly, then stops", () => {
    expect(nextPollDelayMs(0)).toBe(3000);
    expect(nextPollDelayMs(119_000)).toBe(3000);
    expect(nextPollDelayMs(121_000)).toBe(10_000);
    expect(nextPollDelayMs(45 * 60_000 + 1)).toBeNull();
  });
  it("prompts once, when the call has ended", () => {
    expect(shouldPromptOutcome("ringing", false)).toBe(false);
    expect(shouldPromptOutcome("completed", false)).toBe(true);
    expect(shouldPromptOutcome("no-answer", true)).toBe(false);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.**
  1. `src/lib/active-call.ts`:
```ts
import { isTerminalCallStatus } from "@/lib/telephony-call-status";

// The call a user just placed with click-to-call (C3), watched until it ends.
export type TrackedCall = { callLogId: string; leadId: string | null; opportunityId: string | null; label: string | null; startedAt: number };

const FAST_MS = 3000;
const SLOW_MS = 10_000;
const FAST_WINDOW_MS = 2 * 60_000;
const GIVE_UP_MS = 45 * 60_000;

export function nextPollDelayMs(elapsedMs: number): number | null {
    if (elapsedMs > GIVE_UP_MS) return null;
    return elapsedMs < FAST_WINDOW_MS ? FAST_MS : SLOW_MS;
}

export function shouldPromptOutcome(status: unknown, alreadyPrompted: boolean): boolean {
    return !alreadyPrompted && isTerminalCallStatus(status);
}
```
  2. `src/providers/active-call-provider.tsx`:
```tsx
"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { PhoneCall, X } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { LogCallOutcomeDialog } from "@/components/telephony/log-call-outcome-dialog";
import { emitRecordsChanged } from "@/lib/records-events";
import { nextPollDelayMs, shouldPromptOutcome, type TrackedCall } from "@/lib/active-call";

type OutcomeInput = { callLogId?: string | null; leadId?: string | null; opportunityId?: string | null; callStatus?: string | null };
type ActiveCallApi = { trackCall: (call: Omit<TrackedCall, "startedAt">) => void; openOutcome: (input: OutcomeInput) => void };

const ActiveCallContext = createContext<ActiveCallApi>({ trackCall: () => undefined, openOutcome: () => undefined });
export const useActiveCall = () => useContext(ActiveCallContext);

// Watches the call a user just placed (C3) and opens "Log outcome" for it when it ends. Also the
// one place other screens (incoming-call popup, call center) open "Log outcome" for a call.
export function ActiveCallProvider({ children }: { children: React.ReactNode }) {
    const [call, setCall] = useState<TrackedCall | null>(null);
    const [outcome, setOutcome] = useState<OutcomeInput | null>(null);
    const prompted = useRef(false);

    const trackCall = useCallback((next: Omit<TrackedCall, "startedAt">) => {
        prompted.current = false;
        setCall({ ...next, startedAt: Date.now() });
    }, []);
    const openOutcome = useCallback((input: OutcomeInput) => setOutcome(input), []);

    useEffect(() => {
        if (!call) return;
        let timer: number | undefined;
        let cancelled = false;
        const poll = async () => {
            const delay = nextPollDelayMs(Date.now() - call.startedAt);
            if (delay === null) { setCall(null); return; }
            try {
                const status = await apiFetch<{ status: string }>(`/integrations/telephony/call-logs/${encodeURIComponent(call.callLogId)}`);
                if (cancelled) return;
                if (shouldPromptOutcome(status?.status, prompted.current)) {
                    prompted.current = true;
                    setOutcome({ callLogId: call.callLogId, leadId: call.leadId, opportunityId: call.opportunityId, callStatus: status.status });
                    setCall(null);
                    return;
                }
            } catch {
                // Not visible or gone: stop watching; the chip's button still works until dismissed.
                if (!cancelled) { setCall(null); return; }
            }
            if (!cancelled) timer = window.setTimeout(poll, delay);
        };
        timer = window.setTimeout(poll, nextPollDelayMs(0) ?? 3000);
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [call]);

    return (
        <ActiveCallContext.Provider value={{ trackCall, openOutcome }}>
            {children}
            {call ? (
                <div role="status" className="fixed bottom-4 left-4 z-40 flex max-w-[calc(100vw-32px)] items-center gap-2 rounded-full border bg-card py-1.5 pl-3 pr-1.5 text-sm shadow-dialog">
                    <PhoneCall className="size-4 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 truncate">On a call{call.label ? ` with ${call.label}` : ""}</span>
                    <Button size="sm" variant="outline" onClick={() => { prompted.current = true; setOutcome({ callLogId: call.callLogId, leadId: call.leadId, opportunityId: call.opportunityId }); setCall(null); }}>Log outcome</Button>
                    <Button size="icon-sm" variant="ghost" aria-label="Stop watching this call" onClick={() => setCall(null)}><X className="size-4" /></Button>
                </div>
            ) : null}
            {outcome ? (
                <LogCallOutcomeDialog
                    open
                    onClose={() => setOutcome(null)}
                    callLogId={outcome.callLogId}
                    leadId={outcome.leadId}
                    opportunityId={outcome.opportunityId}
                    callStatus={outcome.callStatus}
                    onLogged={() => { emitRecordsChanged("activity"); emitRecordsChanged("task"); }}
                />
            ) : null}
        </ActiveCallContext.Provider>
    );
}
```
     (`emitRecordsChanged` already exists, `header.tsx:32`; the lead and opportunity pages refetch on it, `leads/[id]/page.tsx:135`.)
  3. `layout.tsx`: wrap `<InboundCallPopupProvider>…</InboundCallPopupProvider>` (`:50-55`) in `<ActiveCallProvider>…</ActiveCallProvider>` and import it from `../providers/active-call-provider` (outside the popup provider, so P13's popup can use it).
  4. `use-click-to-call.ts`: add `label?: string | null` to `ClickToCallInput`; type the result as `{ success: boolean; executed: boolean; blocked?: boolean; blockReason?: string | null; callLogId?: string | null }`; get `const { trackCall } = useActiveCall();` (import from `@/providers/active-call-provider`), and in the non-blocked branch, after the success toast, add:
```ts
                // C3: watch this call and ask for its outcome when it ends.
                if (result?.callLogId && result.executed) trackCall({ callLogId: result.callLogId, leadId: context.leadId ?? null, opportunityId: context.opportunityId ?? null, label: context.label ?? null });
```
     and add `trackCall` to the `useCallback` dependency list. Callers that know the name pass it: lead page `placeClickToCall(lead.phone, { leadId: lead.id, label: lead.name })` (`leads/[id]/page.tsx:137-141`), opportunity page `{ …, label: lead.name }` (`opportunities/[id]/page.tsx:285`).
  5. `log-call-outcome-dialog.tsx`: add `callStatus?: string | null` to the props; import `pickDispositionGroup, suggestDispositionOutcome` from `@/lib/telephony-call-status`; in the groups loader (`:70-77`) replace `.then((data) => setGroups(…))` with:
```tsx
            .then((data) => {
                const active = (Array.isArray(data) ? data : []).filter((g) => g.isActive);
                setGroups(active);
                // C3: start on the call's group (campaign's, or the only one) and, for unanswered
                // calls, the matching outcome. The user can still change both.
                const group = pickDispositionGroup(active, restrictToGroupId);
                if (group) {
                    setGroupId(group);
                    const outcomes = active.find((g) => g.id === group)?.outcomes ?? [];
                    const suggested = suggestDispositionOutcome(outcomes, callStatus);
                    if (suggested) setOutcomeId(suggested);
                }
            })
```
     Change the title (`:144`) to `"Log call outcome"` and the save button (`:153`) to `{saving ? "Saving…" : "Log outcome"}`; give the group/outcome `<Label>`s `htmlFor` and their `SelectTrigger`s matching `id`s (`log-outcome-group`, `log-outcome-outcome`, `log-outcome-sub`).
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/active-call.test.ts tests/click-to-call.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint. Manual with Plivo test credentials (or a local `POST /api/integrations/telephony/webhook` call that moves the call to `no-answer`): Call from a lead → chip appears → when the status turns terminal, Log call outcome opens with the group and "No answer" selected; save → the lead's Activity tab shows the outcome and the call center's queue no longer lists the call. With a custom click-to-call URL and no webhook: the chip's Log outcome opens it by hand. Phone width: the chip fits at 390 px.

---

### Task P13: Log outcome in the incoming-call popup, link new leads to the call, Call back on missed calls  (fixes: C3, UX-11, UX-52 copy)

**Why:** the popup offers "Quick Create Lead", "Assign to Me", "Add Activity" and "Open Timeline" but no Log outcome (`src/providers/inbound-call-popup-provider.tsx:128-168`); a lead created from it isn't linked to the call (`:256-266`, and `CreateLeadDialog` doesn't hand back the new lead, `src/app/dashboard/leads/create-lead-dialog.tsx:13`, `:63-66`). Call-center call rows have no actions (`src/app/dashboard/call-center/page.tsx:105-141`); missed calls need manual dialling.

**Files:**
- Modify `src/app/dashboard/leads/create-lead-dialog.tsx:12-66`, `src/app/dashboard/leads/lead-form.tsx:9`
- Modify `src/providers/inbound-call-popup-provider.tsx:1-269`
- Modify `src/app/dashboard/call-center/page.tsx:105-141`, `:519-600`
- Test: `callbackNumber`/`isMissedCallStatus` are covered in P11; add `tests/inbound-call-actions.test.ts` for the popup's pure choice helper

**Interfaces (produced):**
```ts
// src/lib/telephony-call-status.ts (add)
export function popupOutcomeLead(leadMatches: Array<{ id: string }>, chosenLeadId?: string | null): string | null; // the chosen one, else the only match, else null
// CreateLeadDialog / LeadForm: onSuccess(lead?: any) receives the created lead
```

- [ ] **Step 1: failing test.** `tests/inbound-call-actions.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { popupOutcomeLead } from "@/lib/telephony-call-status";

describe("incoming-call popup: whose call is it (C3)", () => {
  it("uses the chosen lead, else the only match, else nobody yet", () => {
    expect(popupOutcomeLead([{ id: "a" }, { id: "b" }], "b")).toBe("b");
    expect(popupOutcomeLead([{ id: "a" }])).toBe("a");
    expect(popupOutcomeLead([{ id: "a" }, { id: "b" }])).toBeNull();
    expect(popupOutcomeLead([])).toBeNull();
  });
});
```
- [ ] **Step 2: run, expected failure.** `popupOutcomeLead` not exported.
- [ ] **Step 3: implementation.**
  1. Append to `telephony-call-status.ts`:
```ts
export function popupOutcomeLead(leadMatches: Array<{ id: string }>, chosenLeadId?: string | null): string | null {
    if (chosenLeadId && leadMatches.some((lead) => lead.id === chosenLeadId)) return chosenLeadId;
    return leadMatches.length === 1 ? leadMatches[0].id : null;
}
```
  2. `lead-form.tsx:9`: `onSuccess: (lead?: any) => void;`. `create-lead-dialog.tsx`: `onSuccess: (lead?: any) => void;` (`:13`) and the `LeadForm` handler (`:63-66`) becomes `onSuccess={(lead?: any) => { onSuccess(lead); handleClose(); }}` (`DynamicFormRenderer` already passes the API response, `DynamicFormRenderer.tsx:194`).
  3. Popup: import `useActiveCall`, `popupOutcomeLead`, `PhoneCall`. Inside the component: `const { openOutcome } = useActiveCall();`. Changes:
     - header: after the number, before Dismiss, add `<Button size="sm" variant="outline" onClick={() => openOutcome({ callLogId: active.callLogId, leadId: popupOutcomeLead(active.context.leadMatches) })}><PhoneCall className="size-3.5" />Log outcome</Button>`;
     - each matched lead's actions (`:150-165`): add `<Button size="sm" variant="outline" onClick={() => openOutcome({ callLogId: active.callLogId, leadId: lead.id })}>Log outcome</Button>`; relabel "Assign to Me" → "Assign to me", "Add Activity" → "Add activity", "Open Timeline" → "Open lead" (and make it `<Button size="sm" variant="ghost" asChild><Link …>…</Link></Button>` so no button sits inside a link); the status badge shows `display(lead.status).label` from `useLeadStatuses()` instead of the raw key; "No matching Lead found for this number." → "No lead has this number."; "Quick Create Lead" → "Create lead"; "Recommended Next Actions" → "Recommended next actions"; "Linked Opportunities" → "Opportunities"; "Partner Match" → "Partner"; "Recent Timeline" → "Recent activity"; "Create Task" → "Create task".
     - quick create (`:256-266`):
```tsx
            {quickCreateLeadOpen && active && (
                <CreateLeadDialog
                    open
                    onOpenChange={setQuickCreateLeadOpen}
                    initialData={{ phone: active.context.phoneNumber }}
                    onSuccess={async (lead?: any) => {
                        setQuickCreateLeadOpen(false);
                        // C3: the new lead is this call's lead (its Call activity lands on the timeline).
                        if (lead?.id) {
                            try {
                                await apiFetch(`/integrations/telephony/call-logs/${encodeURIComponent(active.callLogId)}/link`, { method: "POST", body: JSON.stringify({ leadId: lead.id }) });
                                toast.success("Lead created and linked to this call");
                                openOutcome({ callLogId: active.callLogId, leadId: lead.id });
                            } catch (error: any) {
                                toast.error(error?.message || "Lead created, but it couldn't be linked to the call");
                            }
                        }
                        dismiss();
                    }}
                />
            )}
```
  4. Call center:
     - `CallListCard` gets props `onLogOutcome?: (call: CallRow) => void; onCallBack?: (call: CallRow) => void` and, in each row before the time, renders
```tsx
                                <div className="flex shrink-0 gap-1.5">
                                    {onCallBack && isMissedCallStatus(call.status) && callbackNumber(call) ? (
                                        <Button size="xs" variant="outline" onClick={() => onCallBack(call)}><PhoneOutgoing className="size-3.5" />Call back</Button>
                                    ) : null}
                                    {onLogOutcome ? <Button size="xs" variant="outline" onClick={() => onLogOutcome(call)}>Log outcome</Button> : null}
                                </div>
```
       and the status line shows `{humanizeEnum(call.direction)} · {humanizeEnum(call.status)}` (UX-51).
     - In `CallCenterWorkspacePageContent`: `const { openOutcome } = useActiveCall(); const { call: placeCall } = useClickToCall();` and pass to the four `CallListCard`s (`:569-570`, `:582-583`): `onLogOutcome={(row) => openOutcome({ callLogId: row.id, leadId: row.leadId, opportunityId: row.opportunityId, callStatus: row.status })}`; the two missed-call cards also get `onCallBack={(row) => placeCall(callbackNumber(row), { leadId: row.leadId, opportunityId: row.opportunityId, label: row.leadName })}`. Callbacks keep their own dialog (`:592-598`).
     - imports: `isMissedCallStatus, callbackNumber` from `@/lib/telephony-call-status`, `useActiveCall`, `useClickToCall`.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/inbound-call-actions.test.ts tests/telephony-call-status.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint. Manual (local, telephony on, send an inbound webhook from an unknown number): the popup shows Log outcome; Create lead → save → toast "Lead created and linked to this call", Log call outcome opens for the new lead; the lead's Activity tab shows the call. From a known number with two matching leads: each card has Log outcome. Call center › Missed calls today → Call back dials through click-to-call and the chip appears; Log outcome on a live call opens with the call. Screen reader: the popup's buttons are buttons, not links inside buttons.

---

### Task P14: Real-database smoke for the prefill server changes

**Why:** P5, P7 and P11 change SQL that the unit tests only mock.

**Files:** Create `scripts/contextual-prefill-smoke.ts`.

- [ ] **Step 1: failing smoke.** Create `scripts/contextual-prefill-smoke.ts`:
```ts
/**
 * Local-only real-database check of contextual prefill (C3, C5, C10):
 *   - an application started by an all-records user for a counsellor's student is owned by the counsellor;
 *   - options imply the program from the opportunity's type;
 *   - a case from an opportunity gets the lead and the lead's contact details; a foreign case type is refused;
 *   - an unmatched call can be seen by the agent, not by another rep, links to a lead with a Call activity,
 *     and an outcome logged for the call takes the call's lead and activity.
 * Temporary workspace, removed afterwards. Run: npx tsx scripts/contextual-prefill-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createTenantRole, createTenantScopedUser } from "../src/lib/server/admin";
import { createLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { createOpportunityForTenant } from "../src/lib/repositories/opportunities-postgres";
import { createCatalogEntityForTenant } from "../src/lib/repositories/catalog-postgres";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { applicationOptions, createApplication } from "../src/lib/repositories/applications-postgres";
import { createCaseForTenant } from "../src/lib/repositories/cases-postgres";
import { createTelephonyCallLogForTenant } from "../src/lib/server/crm";
import { getCallLogForUser, linkCallLogToLead } from "../src/lib/server/call-log-access";
import { createDispositionGroupForTenant, createDispositionOutcomeForTenant, logCallDispositionForTenant } from "../src/lib/server/dispositions";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const stamp = randomUUID().slice(0, 8);
  const { tenantId, userId: adminId } = await createTenantWithAdmin({ name: `Prefill smoke ${stamp}`, adminName: "Smoke Admin", adminEmail: `prefill.${stamp}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  try {
    const admin: any = await getCurrentUserById(adminId);
    const counsellorRole = await createTenantRole(tenantId, { name: "Counsellor", permissions: { recordAccess: "OWN", modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", applications: { read: true, create: true, update: true } } } } as any);
    const mkUser = async (name: string) => (await createTenantScopedUser(tenantId, { name, email: `${name.toLowerCase()}.${stamp}@smoke.invalid`, password: "Smoke-Pass-2026!", roleId: counsellorRole.id } as any)).id as string;
    const priyaId = await mkUser("Priya");
    const otherId = await mkUser("Other");
    const priya: any = await getCurrentUserById(priyaId);
    const other: any = await getCurrentUserById(otherId);

    const university = await createCatalogEntityForTenant(admin, "universities", { name: "University 3" });
    const program = await createCatalogEntityForTenant(admin, "programs", { name: "MBA", level: "POSTGRADUATE", parentId: university.id });
    await createCatalogEntityForTenant(admin, "application-stages", { name: "Application started", order: 1, parentId: program.id });
    const type = await createOpportunityTypeConfigForTenant(admin, { name: "University 3 – MBA", programId: program.id });

    const lead = await createLeadForTenant({ ...admin, bulkCreate: true }, { name: "Aarav Sharma", email: `aarav.${stamp}@x.example`, phone: "+919812345678" });
    await q(`update "Lead" set "ownerId" = $1 where id = $2`, [priyaId, lead.id]);
    const opportunity: any = await createOpportunityForTenant(admin, { leadId: lead.id, opportunityTypeId: type.id, title: "University 3 – MBA 2026" });

    // C5
    const options = await applicationOptions(admin, "", null, lead.id, opportunity.id);
    check(options.implied.programId === program.id && options.implied.opportunityId === opportunity.id, "options imply the program from the opportunity's type");
    const fromLead = await applicationOptions(priya, "", null, lead.id, null);
    check(fromLead.implied.opportunityId === opportunity.id, "a lead with one open opportunity implies it");
    const stageId = (await q(`select id from "ApplicationStage" where "programId" = $1`, [program.id])).rows[0].id;
    const created = await createApplication(admin, { leadId: lead.id, programId: program.id, stageId, opportunityId: opportunity.id, requestKey: randomUUID() });
    check(created.record?.ownerId === priyaId, "the counsellor who owns the lead owns the application");
    check(created.record?.opportunityTitle === "University 3 – MBA 2026", "the application carries the opportunity title");
    const own = await createApplication(priya, { leadId: lead.id, programId: program.id, stageId, requestKey: randomUUID() });
    check(own.record?.ownerId === priyaId, "an own-records counsellor owns what they start");

    // C10
    const theCase: any = await createCaseForTenant(admin, { subject: "Fee receipt", relatedOpportunityId: opportunity.id });
    check(theCase.relatedLeadId === lead.id, "a case from an opportunity is linked to its lead");
    check(theCase.requesterName === "Aarav Sharma" && theCase.requesterPhone === "+919812345678", "the lead is the requester (name and E.164 phone)");
    const parent: any = await createCaseForTenant(admin, { subject: "Hostel", relatedLeadId: lead.id, requesterName: "Mr Sharma" });
    check(parent.requesterName === "Mr Sharma" && !parent.requesterEmail, "a named requester gets nothing copied");
    const foreignType = (await q(`select id from "CaseType" where "tenantId" <> $1 limit 1`, [tenantId])).rows[0]?.id;
    if (foreignType) {
      await assert.rejects(createCaseForTenant(admin, { subject: "x", typeId: foreignType }), /CASE_CONFIG_INVALID/);
      checks++;
    }

    // C3
    const call: any = await createTelephonyCallLogForTenant(admin, { direction: "INBOUND", fromNumber: "+919898989898", status: "missed", agentId: priyaId, callId: `smoke-${stamp}` });
    check((await getCallLogForUser(priya, call.id)).terminal, "the agent sees the call and that it ended");
    await assert.rejects(getCallLogForUser(other, call.id), /FORBIDDEN/); checks++;
    const linked = await linkCallLogToLead(priya, call.id, lead.id);
    check(linked.leadId === lead.id && linked.activityId, "the unmatched call is linked and gets a Call activity");
    const group = await createDispositionGroupForTenant(admin, { name: "Admissions" });
    const noAnswer = await createDispositionOutcomeForTenant(admin, group.id, { name: "No answer" });
    const disposition = await logCallDispositionForTenant(priya, { callLogId: call.id, dispositionOutcomeId: noAnswer.id });
    check(disposition.leadId === lead.id && disposition.activityId === linked.activityId, "the outcome takes the call's lead and activity");

    console.log(`contextual-prefill-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    await q(`delete from "UserSession" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    await q(`delete from "PasswordHistory" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```
- [ ] **Step 2: run before P5/P7/P11 (expected failure).** If you run it with only P1–P4 built, it fails on the import of `call-log-access` or the first `implied` check. With P5–P13 built, continue.
- [ ] **Step 3: implementation.** None beyond P5, P7, P11. If a check fails, fix the task it names.
- [ ] **Step 4: run, expected pass.** `npx tsx scripts/contextual-prefill-smoke.ts` → `contextual-prefill-smoke: 13 checks passed` (12 when the database has no other workspace's case type).
- [ ] **Step 5: Verify (section gate for Part 1).** `npx tsc --noEmit -p .`, `npm run lint:crm`, `npm run test`, every `scripts/*-smoke.ts`.

---

## Part 2 — The demo workspace

### Design decisions for Part 2 (read before D1)

**Supersede `scripts/seed-demo-test-data.js`; keep the platform-admin "demo data" feature.**
- `scripts/seed-demo-test-data.js` (1,401 lines) writes **raw upserts into an existing workspace** whose id and admin are hard-coded (`:9-14`), through a Supabase-style client emulation (`scripts/seed-client.js`).
  - It can't create or reset a workspace, and it can't create users who can sign in under today's rules.
  - It predates A9 (phones like `+919000000000+i`, `:560`, not validated), the workspace lead statuses, A1-1 admin roles and the activity history work.
  - Its fixed password `Demo@12345` is in git.
  - Its raw rows skip every validation the app applies.
  - It is still the data source of `scripts/ci-seed.ts` (CI), and the API regression relies on CI having data. So D12 **marks it superseded** (header comment) and leaves CI on it. Moving CI to the new seed is a follow-up, so phase A's CI doesn't change.
- The platform-admin demo-data feature (`src/lib/repositories/demo-data-postgres.ts`, `api/platform-admin/tenants/[id]/demo-data/*`) does a different job: it puts 8 labelled "[DEMO]" leads and 3 opportunities **into a customer's own workspace** and removes them by the `isDemoData` flag. It can't create a workspace, users or anything beyond leads and opportunities. **Keep it as it is**; the new script doesn't use or replace it, and doesn't set `isDemoData` (the whole workspace is demo data, and the flag's reset would refuse anyway once activities exist).

**How data is written** (prefer the app's own functions so rows pass the app's checks):
- **App functions** for anything with business rules:
  - workspace (`createTenantWithAdmin`), roles, users, teams, partner (`createPartnerForTenant`), general settings;
  - lead statuses, custom fields, activity types, catalog, opportunity types and stages;
  - leads (`createLeadForTenant`, which validates the phone through A9), opportunities;
  - activities, calls (`createTelephonyCallLogForTenant`), dispositions, tasks, notes;
  - applications (`createApplication`, `transitionApplication`, `saveApplicationEligibility`), cases and comments, KB articles;
  - commission rules and ledger (`writeCommissionLedgerEntry`, which accepts `createdAt`), payout settings, payouts, the invoice (real PDF);
  - campaigns (draft → approved), journey (draft), automations (`asDraft`), forms, reports, dashboards, saved views, lists, assignment rules, scoring rules and recompute.
- **Raw SQL, each with its reason:**
  - (a) **History dates.** Create functions stamp `now()`, so `createdAt`/`completedAt`/`changedAt`/due dates are moved into the last 90 days afterwards.
  - (b) **Owners and their `AssignmentLog` rows.** `createLeadForTenant`/`createOpportunityForTenant` ignore `ownerId`, and the reassignment path sends notifications and can need approval.
  - (c) **Application documents.** No real file is uploaded; this is the same as `scripts/application-document-smoke.ts:49`.
  - (d) **Campaign recipients, outbox rows and delivery events as history.** Launching would queue real messages.
  - (e) **Form submissions** for existing leads. The public submit path could create leads and fire automations.
  - (f) **Gamification ledger rows with past dates.** The writer stamps `now()` and the ledger is append-only.
  - (g) **The historical payout cycle.** `generateNextPayoutCycle` always starts now.
  - (h) **Document review status.** Reviewing needs the `FileObject` row that a real upload creates.
  - (i) **The wipe (D3).**

**No real outbound traffic, during the seed or after it.** The worker runs on production while the seed runs, so the demo workspace must never hold work it would act on:
- **No message providers.** No `CommunicationProviderConfig` rows, which are the only way out for email/SMS/WhatsApp.
- **Message cap of 0.** `TenantUsageLimit.maxMonthlyMessages = 0`, set at creation, turns any accidental enqueue into `SUPPRESSED` (`usage-limits.ts:168`).
- **No integrations.** No `WebhookSubscription`, marketplace install, voice bot, `CallCampaign` dialled by bot, telephony provider settings, or active `ReportSchedule`.
- **Campaigns** are never launched or test-sent; their history is inserted as SENT/FAILED rows only.
- **The journey** stays DRAFT.
- **Automations** are created **after** all records, as drafts. The only live one has a single "Create task" step.
- **No reminders.** Historical tasks have `reminderAt = null`, so the worker's reminder job doesn't fire task events. Overdue tasks still fire `TASK_OVERDUE` events, which match nothing because the one live automation listens to `LEAD_CREATED` only.
- **Resolved cases have no requester email or phone.** The case-survey job (`cases.dispatchSurveys`) emails requesters of cases resolved in the last 3 days, so those requester fields are cleared after resolving.
- **No voice-bot enquiry calls.** Leads are created with `bulkCreate: true` (skips `queueEnquiryCall`), and the Voice bots module is off.
- **Demo addresses can't be delivered.** All emails (users and leads) use the reserved `.example` domain.

**Safety:** the script refuses to run against a database host that isn't `localhost`/`127.0.0.1`/`::1` without `--confirm-production`. It only ever deletes the workspace with the fixed demo id **and** the demo name. It refuses if a demo email already belongs to a user in another workspace (`User.email` is unique across workspaces, and login looks users up by email alone, `auth-admin-postgres.ts:131-147`).

**Where to run it on production:** inside the web container (`docker compose exec web npm run demo:seed -- --confirm-production`), so `DATABASE_URL`, `DIRECT_DATABASE_URL` and `FILE_STORAGE_ROOT` (the partner invoice PDF) are the app's own.

---

### Task D1: Demo config and safety checks  (scripts/demo/config.ts)

**Why:** one place for the fixed workspace identity, the command-line flags, the "production needs an explicit flag" rule, the module selection and the sizes, all pure and tested before any database code exists.

**Files:** Create `scripts/demo/config.ts`; test `tests/demo-config.test.ts`.

**Interfaces (produced):**
```ts
export type DemoWorkspace = { id: string; name: string; emailDomain: string };
export const DEMO_WORKSPACE: DemoWorkspace;   // 7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f, "Unnati Demo University", unnati-demo.example
export const SMOKE_WORKSPACE: DemoWorkspace;  // 7d3f6a2e-5b1c-4e8a-9f20-0000000051e0, "Unnati Demo University (smoke)", unnati-demo-smoke.example
export const DEFAULT_DEMO_PASSWORD = "Unnati-Demo#2026";
export type DemoSize = "full" | "small";
export type DemoCounts = { leads: number; opportunities: number; activities: number; applications: number; cases: number; formSubmissions: number; partnerOpportunities: number };
export const DEMO_SIZES: Record<DemoSize, DemoCounts>;
export type DemoArgs = { reset: boolean; confirmProduction: boolean; size: DemoSize };
export function parseDemoArgs(argv: string[]): DemoArgs;                 // throws DemoUsageError on unknown flags
export function isLocalDatabase(url: string): boolean;
export function assertSafeTarget(urls: string[], args: DemoArgs): void; // throws DemoSafetyError
export const DEMO_MODULES_OFF: readonly string[];                        // VOICE_BOT + the unbuilt modules
export function demoModuleSelection(catalogKeys: string[]): Record<string, boolean>;
export function demoPassword(env: Record<string, string | undefined>): { password: string; isDefault: boolean };
export class DemoUsageError extends Error {}
export class DemoSafetyError extends Error {}
```

- [ ] **Step 1: failing test.** `tests/demo-config.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { assertSafeTarget, DEFAULT_DEMO_PASSWORD, DEMO_MODULES_OFF, DEMO_WORKSPACE, demoModuleSelection, demoPassword, isLocalDatabase, parseDemoArgs, SMOKE_WORKSPACE } from "../scripts/demo/config";

describe("demo workspace config", () => {
  it("has a fixed id and name, and a separate smoke workspace", () => {
    expect(DEMO_WORKSPACE).toEqual({ id: "7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f", name: "Unnati Demo University", emailDomain: "unnati-demo.example" });
    expect(SMOKE_WORKSPACE.id).not.toBe(DEMO_WORKSPACE.id);
    expect(SMOKE_WORKSPACE.emailDomain).toBe("unnati-demo-smoke.example");
  });
  it("parses flags and refuses unknown ones", () => {
    expect(parseDemoArgs([])).toEqual({ reset: false, confirmProduction: false, size: "full" });
    expect(parseDemoArgs(["--reset", "--confirm-production", "--size=small"])).toEqual({ reset: true, confirmProduction: true, size: "small" });
    expect(() => parseDemoArgs(["--rest"])).toThrow(/Unknown option --rest/);
    expect(() => parseDemoArgs(["--size=huge"])).toThrow(/--size must be full or small/);
  });
  it("needs --confirm-production for any non-local database", () => {
    expect(isLocalDatabase("postgresql://u:p@localhost:5432/crm")).toBe(true);
    expect(isLocalDatabase("postgresql://u:p@127.0.0.1/crm")).toBe(true);
    expect(isLocalDatabase("postgresql://u:p@db.internal:5432/crm")).toBe(false);
    const local = ["postgresql://a@localhost/x", "postgresql://b@127.0.0.1/x"];
    expect(() => assertSafeTarget(local, parseDemoArgs([]))).not.toThrow();
    const prod = ["postgresql://a@localhost/x", "postgresql://b@postgres:5432/crm"];
    expect(() => assertSafeTarget(prod, parseDemoArgs([]))).toThrow(/postgres.*--confirm-production/);
    expect(() => assertSafeTarget(prod, parseDemoArgs(["--confirm-production"]))).not.toThrow();
  });
  it("turns on every built module except Voice bots", () => {
    const selection = demoModuleSelection(["LEADS", "TELEPHONY", "SERVICE_DESK", "VOICE_BOT", "COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS", "PRODUCT_CATALOG"]);
    expect(selection).toEqual({ LEADS: true, TELEPHONY: true, SERVICE_DESK: true, VOICE_BOT: false, COUNSELING: false, QUALITY_MANAGEMENT: false, DEVOPS_OPS: false, PRODUCT_CATALOG: true });
    expect(DEMO_MODULES_OFF).toContain("VOICE_BOT");
  });
  it("uses DEMO_PASSWORD when set", () => {
    expect(demoPassword({})).toEqual({ password: DEFAULT_DEMO_PASSWORD, isDefault: true });
    expect(demoPassword({ DEMO_PASSWORD: "Another-Strong#1" })).toEqual({ password: "Another-Strong#1", isDefault: false });
  });
});
```
- [ ] **Step 2: run, expected failure.** `npx vitest run tests/demo-config.test.ts` → cannot find `../scripts/demo/config`.
- [ ] **Step 3: implementation.** `scripts/demo/config.ts`:
```ts
// Demo workspace identity, flags and safety rules (Part 2). Pure: no database, no env reads
// except through arguments, so it is unit-tested.
export type DemoWorkspace = { id: string; name: string; emailDomain: string };
export const DEMO_WORKSPACE: DemoWorkspace = { id: "7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f", name: "Unnati Demo University", emailDomain: "unnati-demo.example" };
// The smoke test builds and removes its own workspace, so it never touches a real demo.
export const SMOKE_WORKSPACE: DemoWorkspace = { id: "7d3f6a2e-5b1c-4e8a-9f20-0000000051e0", name: "Unnati Demo University (smoke)", emailDomain: "unnati-demo-smoke.example" };
export const DEFAULT_DEMO_PASSWORD = "Unnati-Demo#2026";

export type DemoSize = "full" | "small";
export type DemoCounts = { leads: number; opportunities: number; activities: number; applications: number; cases: number; formSubmissions: number; partnerOpportunities: number };
export const DEMO_SIZES: Record<DemoSize, DemoCounts> = {
    full: { leads: 300, opportunities: 120, activities: 600, applications: 40, cases: 24, formSubmissions: 60, partnerOpportunities: 12 },
    small: { leads: 30, opportunities: 12, activities: 60, applications: 6, cases: 4, formSubmissions: 8, partnerOpportunities: 3 },
};

export class DemoUsageError extends Error {}
export class DemoSafetyError extends Error {}

export type DemoArgs = { reset: boolean; confirmProduction: boolean; size: DemoSize };
export function parseDemoArgs(argv: string[]): DemoArgs {
    const args: DemoArgs = { reset: false, confirmProduction: false, size: "full" };
    for (const arg of argv) {
        if (arg === "--reset") args.reset = true;
        else if (arg === "--confirm-production") args.confirmProduction = true;
        else if (arg.startsWith("--size=")) {
            const size = arg.slice("--size=".length);
            if (size !== "full" && size !== "small") throw new DemoUsageError("--size must be full or small");
            args.size = size;
        } else throw new DemoUsageError(`Unknown option ${arg}. Use --reset, --size=full|small, --confirm-production.`);
    }
    return args;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export function isLocalDatabase(url: string): boolean {
    try { return LOCAL_HOSTS.has(new URL(url).hostname); } catch { return false; }
}

export function assertSafeTarget(urls: string[], args: DemoArgs): void {
    const remote = urls.filter((url) => !isLocalDatabase(url)).map((url) => { try { return new URL(url).hostname; } catch { return "an unparseable URL"; } });
    if (remote.length && !args.confirmProduction) {
        throw new DemoSafetyError(`The database host ${[...new Set(remote)].join(", ")} is not local. Re-run with --confirm-production to build the demo workspace there (other workspaces are never touched).`);
    }
}

// Voice bots are off at launch (phase A decision 24); the unbuilt catalogue modules stay off.
// When A5-8 has landed, replace the last three with `...NOT_BUILT_MODULE_KEYS` from
// "@/lib/module-availability".
export const DEMO_MODULES_OFF: readonly string[] = ["VOICE_BOT", "COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"];
export function demoModuleSelection(catalogKeys: string[]): Record<string, boolean> {
    return Object.fromEntries(catalogKeys.map((key) => [key, !DEMO_MODULES_OFF.includes(key)]));
}

export function demoPassword(env: Record<string, string | undefined>): { password: string; isDefault: boolean } {
    const fromEnv = env.DEMO_PASSWORD?.trim();
    return fromEnv ? { password: fromEnv, isDefault: false } : { password: DEFAULT_DEMO_PASSWORD, isDefault: true };
}
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-config.test.ts`.
- [ ] **Step 5: Verify.** `npx tsc --noEmit -p .` (`scripts/` is in the project, as the smoke scripts are), `npm run lint:crm`.

---

### Task D2: Realistic, deterministic admissions data  (scripts/demo/data.ts)

**Why:** demo content must look like an Indian admissions office (names, cities, sources such as Shiksha and CollegeDunia, courses, 12th-standard percentages, INR fees) and must pass the app's validation. In particular, every mobile number must be a valid +91 number by A9's own check, or `createLeadForTenant` throws `PhoneValidationError`. A seeded random generator makes every run produce the same workspace, so screenshots and talk tracks stay valid after a reset.

**Files:** Create `scripts/demo/data.ts`; test `tests/demo-data.test.ts`.

**Interfaces (produced):**
```ts
export type Rng = () => number;                         // [0, 1)
export function makeRng(seed: number): Rng;            // mulberry32
export const UNIVERSITIES: Array<{ n: number; name: string; city: string; state: string; flagship: string; programs: string[] }>; // University 1..8
export const SOURCES: readonly string[];               // Website, Meta lead ads, Shiksha, CollegeDunia, Walk-in, Referral, Partner, Google Ads, Education fair
export const COURSES: readonly string[];
export const LEAD_STATUS_FLOW: readonly string[];      // status keys from D5, in funnel order
export type LeadSpec = { name: string; email: string; phone: string; parentPhone: string; city: string; state: string; source: string; course: string; intake: string; twelfthPercent: number; budgetInr: number; entranceExam: string; statusKey: string; createdDaysAgo: number; ownerSlot: number };
export type OpportunitySpec = { leadIndex: number; universityN: number; title: string; stageIndex: number; amountInr: number; closeInDays: number; createdDaysAgo: number };
export function indianMobile(rng: Rng): string;        // valid E.164 +91 mobile
export function generateLeads(count: number, rng: Rng, ownerSlots: number): LeadSpec[];
export function generateOpportunities(leads: LeadSpec[], count: number, rng: Rng): OpportunitySpec[];
export function pick<T>(rng: Rng, items: readonly T[]): T;
export function int(rng: Rng, min: number, max: number): number; // inclusive
```
`ownerSlot` 0…`ownerSlots-1` maps to the counsellors in D6. Opportunities go to qualified-or-later leads first. `stageIndex` follows the 7 stages of D5 (0 Enquiry … 5 Fee paid (won), 6 Lost), weighted towards the early stages. Amounts are the flagship program's total fee (INR) ± scholarship.

- [ ] **Step 1: failing test.** `tests/demo-data.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { phoneForStorage } from "@/lib/phone";
import { generateLeads, generateOpportunities, indianMobile, makeRng, SOURCES, UNIVERSITIES } from "../scripts/demo/data";

describe("demo data generator", () => {
  it("is deterministic", () => {
    expect(generateLeads(20, makeRng(42), 3)).toEqual(generateLeads(20, makeRng(42), 3));
  });
  it("makes valid +91 mobiles by the app's own phone check", () => {
    const rng = makeRng(7);
    for (let i = 0; i < 500; i++) {
      const phone = indianMobile(rng);
      expect(phone).toMatch(/^\+91[6-9]\d{9}$/);
      expect(phoneForStorage(phone, "IN")).toBe(phone);
    }
  });
  it("300 leads: unique reserved-domain emails, every source used, owners spread", () => {
    const leads = generateLeads(300, makeRng(2026), 3);
    expect(new Set(leads.map((lead) => lead.email)).size).toBe(300);
    expect(leads.every((lead) => lead.email.endsWith(".example"))).toBe(true);
    expect(new Set(leads.map((lead) => lead.source))).toEqual(new Set(SOURCES));
    expect(new Set(leads.map((lead) => lead.ownerSlot))).toEqual(new Set([0, 1, 2]));
    expect(leads.every((lead) => lead.createdDaysAgo >= 0 && lead.createdDaysAgo <= 90)).toBe(true);
    expect(leads.every((lead) => lead.twelfthPercent >= 45 && lead.twelfthPercent <= 98)).toBe(true);
  });
  it("120 opportunities named after University 1 … University 8, all eight used", () => {
    const leads = generateLeads(300, makeRng(2026), 3);
    const opportunities = generateOpportunities(leads, 120, makeRng(99));
    expect(opportunities).toHaveLength(120);
    expect(opportunities.every((opportunity) => /^University [1-8] – .+ 2026$/.test(opportunity.title))).toBe(true);
    expect(new Set(opportunities.map((opportunity) => opportunity.universityN))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(UNIVERSITIES.map((university) => university.name)).toEqual(["University 1", "University 2", "University 3", "University 4", "University 5", "University 6", "University 7", "University 8"]);
    expect(new Set(opportunities.map((opportunity) => opportunity.stageIndex)).size).toBe(7);
    expect(opportunities.every((opportunity) => opportunity.amountInr >= 100_000 && opportunity.amountInr <= 2_500_000)).toBe(true);
    expect(new Set(opportunities.map((opportunity) => opportunity.leadIndex)).size).toBeGreaterThan(100);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/data.ts`:
```ts
import { phoneForStorage } from "../../src/lib/phone";

// Deterministic Indian admissions content for the demo workspace (Part 2). The same seed gives
// the same workspace, so talk tracks survive a reset.
export type Rng = () => number;
export function makeRng(seed: number): Rng {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
export const int = (rng: Rng, min: number, max: number) => min + Math.floor(rng() * (max - min + 1));
export const pick = <T,>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)];
function weighted<T>(rng: Rng, items: ReadonlyArray<readonly [T, number]>): T {
    const total = items.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = rng() * total;
    for (const [item, weight] of items) { if ((roll -= weight) < 0) return item; }
    return items[items.length - 1][0];
}

export const UNIVERSITIES = [
    { n: 1, name: "University 1", city: "Bengaluru", state: "Karnataka", flagship: "MBA", programs: ["MBA", "BBA", "M.Sc Data Science"] },
    { n: 2, name: "University 2", city: "Pune", state: "Maharashtra", flagship: "B.Tech CSE", programs: ["B.Tech CSE", "MCA", "BBA"] },
    { n: 3, name: "University 3", city: "Chennai", state: "Tamil Nadu", flagship: "MBA", programs: ["MBA", "B.Com (Hons)", "MCA"] },
    { n: 4, name: "University 4", city: "Hyderabad", state: "Telangana", flagship: "BBA", programs: ["BBA", "MBA", "B.Tech CSE"] },
    { n: 5, name: "University 5", city: "Noida", state: "Uttar Pradesh", flagship: "MCA", programs: ["MCA", "B.Tech CSE", "M.Sc Data Science"] },
    { n: 6, name: "University 6", city: "Kochi", state: "Kerala", flagship: "B.Com (Hons)", programs: ["B.Com (Hons)", "BBA", "MBA"] },
    { n: 7, name: "University 7", city: "Ahmedabad", state: "Gujarat", flagship: "M.Sc Data Science", programs: ["M.Sc Data Science", "MCA", "MBA"] },
    { n: 8, name: "University 8", city: "Jaipur", state: "Rajasthan", flagship: "MBA", programs: ["MBA", "BBA", "B.Com (Hons)"] },
] as const;

// Total programme fee in INR (catalog fee plans and opportunity amounts use the same numbers).
export const PROGRAM_FEES: Record<string, number> = { "MBA": 1_250_000, "BBA": 600_000, "B.Tech CSE": 1_600_000, "MCA": 450_000, "B.Com (Hons)": 300_000, "M.Sc Data Science": 520_000 };
export const PROGRAM_LEVEL: Record<string, "UNDERGRADUATE" | "POSTGRADUATE"> = { "MBA": "POSTGRADUATE", "BBA": "UNDERGRADUATE", "B.Tech CSE": "UNDERGRADUATE", "MCA": "POSTGRADUATE", "B.Com (Hons)": "UNDERGRADUATE", "M.Sc Data Science": "POSTGRADUATE" };

export const SOURCES = ["Website", "Meta lead ads", "Shiksha", "CollegeDunia", "Walk-in", "Referral", "Partner", "Google Ads", "Education fair"] as const;
const SOURCE_WEIGHTS = SOURCES.map((source) => [source, source === "Website" || source === "Meta lead ads" ? 5 : source === "Shiksha" || source === "CollegeDunia" || source === "Google Ads" ? 3 : 2] as const);
export const COURSES = ["MBA", "BBA", "B.Tech CSE", "MCA", "B.Com (Hons)", "M.Sc Data Science"] as const;
export const INTAKES = ["Aug 2026", "Jan 2027"] as const;
export const ENTRANCE_EXAMS = ["CAT", "MAT", "CMAT", "JEE Main", "CUET", "None"] as const;
// D5's status keys, in funnel order (NEW/CONTACTED/QUALIFIED/CONVERTED/LOST keep their keys).
export const LEAD_STATUS_FLOW = ["NEW", "CONTACTED", "COUNSELLING_SCHEDULED", "COUNSELLED", "QUALIFIED", "APPLICATION_STARTED", "CONVERTED", "LOST"] as const;
const STATUS_WEIGHTS = [["NEW", 18], ["CONTACTED", 16], ["COUNSELLING_SCHEDULED", 10], ["COUNSELLED", 12], ["QUALIFIED", 14], ["APPLICATION_STARTED", 12], ["CONVERTED", 8], ["LOST", 10]] as const;

const CITIES = [
    ["Bengaluru", "Karnataka"], ["Mysuru", "Karnataka"], ["Chennai", "Tamil Nadu"], ["Coimbatore", "Tamil Nadu"], ["Hyderabad", "Telangana"], ["Pune", "Maharashtra"],
    ["Mumbai", "Maharashtra"], ["Nagpur", "Maharashtra"], ["Kochi", "Kerala"], ["Thiruvananthapuram", "Kerala"], ["Ahmedabad", "Gujarat"], ["Jaipur", "Rajasthan"],
    ["Lucknow", "Uttar Pradesh"], ["Noida", "Uttar Pradesh"], ["Patna", "Bihar"], ["Bhopal", "Madhya Pradesh"], ["Kolkata", "West Bengal"], ["Bhubaneswar", "Odisha"],
    ["Guwahati", "Assam"], ["Chandigarh", "Chandigarh"], ["Visakhapatnam", "Andhra Pradesh"], ["Indore", "Madhya Pradesh"], ["Dehradun", "Uttarakhand"], ["Delhi", "Delhi"],
] as const;
const FIRST = ["Aarav", "Vivaan", "Aditya", "Vihaan", "Arjun", "Sai", "Reyansh", "Krishna", "Ishaan", "Shaurya", "Atharv", "Kabir", "Rohan", "Karthik", "Siddharth", "Nikhil", "Pranav", "Harsh", "Yash", "Rahul",
    "Aanya", "Diya", "Saanvi", "Ananya", "Aadhya", "Pari", "Myra", "Ira", "Kavya", "Meera", "Sneha", "Pooja", "Riya", "Nandini", "Shreya", "Lakshmi", "Divya", "Fatima", "Simran", "Tanvi"] as const;
const LAST = ["Sharma", "Verma", "Iyer", "Nair", "Reddy", "Patel", "Shah", "Kulkarni", "Deshpande", "Menon", "Pillai", "Rao", "Gupta", "Agarwal", "Mehta", "Joshi", "Chatterjee", "Banerjee", "Das", "Mukherjee",
    "Singh", "Yadav", "Khan", "Fernandes", "D'Souza", "Naidu", "Hegde", "Bhat", "Mishra", "Tiwari", "Saxena", "Kapoor", "Malhotra", "Sethi", "Ghosh", "Bose", "Gowda", "Shetty", "Ansari", "Thomas"] as const;
// Mobile series that are valid Indian mobile ranges (TRAI numbering, libphonenumber metadata).
const MOBILE_PREFIXES = ["98", "97", "96", "95", "94", "93", "91", "90", "89", "88", "87", "86", "85", "84", "83", "82", "81", "80", "79", "78", "77", "76", "75", "74", "73", "70", "63", "62"] as const;

export function indianMobile(rng: Rng): string {
    for (let attempt = 0; attempt < 50; attempt++) {
        const candidate = `+91${pick(rng, MOBILE_PREFIXES)}${String(int(rng, 0, 99_999_999)).padStart(8, "0")}`;
        try { if (phoneForStorage(candidate, "IN") === candidate) return candidate; } catch { /* not a valid range: draw again */ }
    }
    throw new Error("Could not draw a valid Indian mobile number");
}

const emailPart = (value: string) => value.toLowerCase().replace(/[^a-z]/g, "");

export type LeadSpec = { name: string; email: string; phone: string; parentPhone: string; city: string; state: string; source: string; course: string; intake: string; twelfthPercent: number; budgetInr: number; entranceExam: string; statusKey: string; createdDaysAgo: number; ownerSlot: number };
export function generateLeads(count: number, rng: Rng, ownerSlots: number): LeadSpec[] {
    const seen = new Set<string>();
    const leads: LeadSpec[] = [];
    for (let i = 0; i < count; i++) {
        const first = pick(rng, FIRST);
        const last = pick(rng, LAST);
        let email = `${emailPart(first)}.${emailPart(last)}@mail.example`;
        for (let n = 2; seen.has(email); n++) email = `${emailPart(first)}.${emailPart(last)}${n}@mail.example`;
        seen.add(email);
        const [city, state] = pick(rng, CITIES);
        const course = pick(rng, COURSES);
        // Every source appears at least once, then by weight.
        const source = i < SOURCES.length ? SOURCES[i] : weighted(rng, SOURCE_WEIGHTS);
        leads.push({
            name: `${first} ${last}`,
            email,
            phone: indianMobile(rng),
            parentPhone: indianMobile(rng),
            city, state, source, course,
            intake: weighted(rng, [["Aug 2026", 4], ["Jan 2027", 1]] as const),
            twelfthPercent: int(rng, 45, 98),
            budgetInr: Math.round(PROGRAM_FEES[course] * (0.7 + rng() * 0.6) / 10_000) * 10_000,
            entranceExam: course === "MBA" ? pick(rng, ["CAT", "MAT", "CMAT", "None"] as const) : course === "B.Tech CSE" ? pick(rng, ["JEE Main", "CUET"] as const) : pick(rng, ["CUET", "None"] as const),
            statusKey: weighted(rng, STATUS_WEIGHTS),
            createdDaysAgo: int(rng, 0, 90),
            ownerSlot: i % ownerSlots,
        });
    }
    return leads;
}

export type OpportunitySpec = { leadIndex: number; universityN: number; title: string; stageIndex: number; amountInr: number; closeInDays: number; createdDaysAgo: number };
const STAGE_WEIGHTS = [[0, 20], [1, 18], [2, 16], [3, 12], [4, 10], [5, 12], [6, 12]] as const; // Enquiry … Fee paid (won), Lost
const LATER_STATUSES = new Set(["COUNSELLED", "QUALIFIED", "APPLICATION_STARTED", "CONVERTED"]);
export function generateOpportunities(leads: LeadSpec[], count: number, rng: Rng): OpportunitySpec[] {
    const preferred = leads.map((lead, index) => ({ lead, index })).filter(({ lead }) => LATER_STATUSES.has(lead.statusKey)).map(({ index }) => index);
    const rest = leads.map((_, index) => index).filter((index) => !preferred.includes(index));
    const order = [...preferred, ...rest];
    const result: OpportunitySpec[] = [];
    for (let i = 0; i < count; i++) {
        const leadIndex = order[i % order.length];
        const university = UNIVERSITIES[i % UNIVERSITIES.length];
        const lead = leads[leadIndex];
        const stageIndex = lead.statusKey === "CONVERTED" ? 5 : lead.statusKey === "LOST" ? 6 : i < 7 ? i : weighted(rng, STAGE_WEIGHTS);
        const scholarship = pick(rng, [0, 0, 0.1, 0.15, 0.25] as const);
        result.push({
            leadIndex,
            universityN: university.n,
            title: `${university.name} – ${university.flagship} 2026`,
            stageIndex,
            amountInr: Math.round(PROGRAM_FEES[university.flagship] * (1 - scholarship)),
            closeInDays: stageIndex >= 5 ? -int(rng, 1, 40) : int(rng, 5, 120),
            createdDaysAgo: Math.min(lead.createdDaysAgo, int(rng, 0, 75)),
        });
    }
    return result;
}
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-data.test.ts`. If the phone test reports a number that `phoneForStorage` rejects, drop that prefix from `MOBILE_PREFIXES` (the generator already retries, so the seed itself never fails).
- [ ] **Step 5: Verify.** tsc, lint.

---

### Task D3: Wipe only the demo workspace  (scripts/demo/wipe.ts)

**Why:** `--reset` must remove every row of the demo workspace and nothing else, on production too. The existing smoke clean-ups (`scripts/session-revocation-smoke.ts:84-90`, `scripts/archive-items-smoke.ts:125-140`) loop "delete where tenantId" over every table six times and swallow errors. That's fine for a throw-away tenant, but on production a half-deleted demo would be left behind silently. Specifics read from the database and migrations:
- **262 tables** carry `tenantId`.
- The only foreign keys from non-tenant tables into tenant tables are `FieldPermissionV2` (cascade) and `ModuleBundle`/`ModuleEmergency`/`PlatformAdmin` → `User` (demo users never appear there).
- `CommissionLedger` and `GamificationPointsLedger` refuse DELETE through triggers (`migrations/0003_commission_ledger.sql:39-49`, `0006_gamification_points.sql:71-81`).
- `UserSession`/`PasswordHistory` are removed by user, as the smokes do.
- Partner invoice PDFs live in file storage (`FileObject.storageKey`, `migrations/0015_file_storage.sql:7-21`).

**How:**
1. **Ownership check.** Load the Tenant row. If it is missing, report "nothing to wipe". If its name isn't the demo name, **stop** (a different workspace with the demo id is never touched).
2. **List the files.** Collect the workspace's local file keys.
3. **Ledgers.** For each append-only ledger, in its own short transaction on the owner connection (`DIRECT_DATABASE_URL`): disable its trigger, delete the workspace's rows, re-enable it. `scripts/normalize-phone-data.js:137-141` does the same with the duplicate-rule trigger; the lock lasts milliseconds.
4. **Delete everything else in one transaction:**
   - Null every nullable foreign key between tenant tables for this workspace's rows, which breaks cycles and self-references. Each statement runs in a savepoint and is skipped if refused (generated columns, CHECKs).
   - Delete user sessions and password history.
   - Then repeat "delete this workspace's rows" over all tenant tables (each in a savepoint) until a pass deletes nothing.
   - **Verify** every table has zero rows for the workspace, then delete the Tenant row and commit. If anything is left, **roll back** and name the blocking tables, so the database is never left half-wiped.
5. **Remove the files.**

**Files:** Create `scripts/demo/wipe.ts`; test `tests/demo-wipe.test.ts`.

**Interfaces (produced):**
```ts
export type FkColumn = { table: string; column: string; nullable: boolean; refTable: string };
export function quoteIdent(name: string): string;                         // throws on anything but [A-Za-z_][A-Za-z0-9_]*
export function nullifyStatements(fks: FkColumn[], tenantTables: Set<string>): string[];
export const APPEND_ONLY_LEDGERS: ReadonlyArray<{ table: string; trigger: string }>;
export async function wipeDemoWorkspace(directUrl: string, workspace: DemoWorkspace, log?: (line: string) => void): Promise<{ wiped: boolean; rows: number; files: number }>;
```

- [ ] **Step 1: failing test.** `tests/demo-wipe.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { APPEND_ONLY_LEDGERS, nullifyStatements, quoteIdent } from "../scripts/demo/wipe";

describe("demo wipe planning", () => {
  it("quotes only plain identifiers", () => {
    expect(quoteIdent("Lead")).toBe('"Lead"');
    expect(() => quoteIdent('Lead"; drop table "User')).toThrow(/Unsafe identifier/);
  });
  it("nulls nullable links between tenant tables, scoped to the workspace", () => {
    const tenant = new Set(["Lead", "Opportunity", "User", "Task"]);
    const statements = nullifyStatements([
      { table: "Lead", column: "ownerId", nullable: true, refTable: "User" },
      { table: "Lead", column: "mergedIntoId", nullable: true, refTable: "Lead" },
      { table: "Opportunity", column: "leadId", nullable: false, refTable: "Lead" },
      { table: "Task", column: "tenantId", nullable: true, refTable: "Tenant" },
      { table: "Lead", column: "objectId", nullable: true, refTable: "PlatformThing" },
    ], tenant);
    expect(statements).toEqual([
      'update "Lead" set "ownerId" = null where "tenantId"::text = $1 and "ownerId" is not null',
      'update "Lead" set "mergedIntoId" = null where "tenantId"::text = $1 and "mergedIntoId" is not null',
    ]);
  });
  it("knows both append-only ledgers", () => {
    expect(APPEND_ONLY_LEDGERS).toEqual([
      { table: "CommissionLedger", trigger: "commission_ledger_no_update" },
      { table: "GamificationPointsLedger", trigger: "gamification_points_ledger_no_update" },
    ]);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/wipe.ts`:
```ts
import { createRequire } from "module";
import { deletePrivateFile } from "../../src/lib/storage/file-storage";
import { DemoSafetyError, type DemoWorkspace } from "./config";

const require = createRequire(import.meta.url);
const { Client } = require("pg") as typeof import("pg");

export type FkColumn = { table: string; column: string; nullable: boolean; refTable: string };
export function quoteIdent(name: string): string {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
    return `"${name}"`;
}
export function nullifyStatements(fks: FkColumn[], tenantTables: Set<string>): string[] {
    return fks
        .filter((fk) => fk.nullable && fk.column !== "tenantId" && tenantTables.has(fk.table) && tenantTables.has(fk.refTable))
        .map((fk) => `update ${quoteIdent(fk.table)} set ${quoteIdent(fk.column)} = null where "tenantId"::text = $1 and ${quoteIdent(fk.column)} is not null`);
}
export const APPEND_ONLY_LEDGERS: ReadonlyArray<{ table: string; trigger: string }> = [
    { table: "CommissionLedger", trigger: "commission_ledger_no_update" },
    { table: "GamificationPointsLedger", trigger: "gamification_points_ledger_no_update" },
];

const FK_SQL = `select kcu.table_name as "table", kcu.column_name as "column", (c.is_nullable = 'YES') as nullable, ccu.table_name as "refTable"
  from information_schema.table_constraints tc
  join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name and kcu.table_schema = tc.table_schema
  join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name and ccu.table_schema = tc.table_schema
  join information_schema.columns c on c.table_schema = kcu.table_schema and c.table_name = kcu.table_name and c.column_name = kcu.column_name
  where tc.constraint_type = 'FOREIGN KEY' and tc.table_schema = 'public'`;

// Removes the demo workspace and everything in it -- and nothing else (Part 2, --reset).
export async function wipeDemoWorkspace(directUrl: string, workspace: DemoWorkspace, log: (line: string) => void = () => undefined): Promise<{ wiped: boolean; rows: number; files: number }> {
    const client = new Client({ connectionString: directUrl });
    await client.connect();
    try {
        const tenant = (await client.query(`select id, name from "Tenant" where id = $1`, [workspace.id])).rows[0];
        if (!tenant) { log("No demo workspace to wipe."); return { wiped: false, rows: 0, files: 0 }; }
        if (tenant.name !== workspace.name) throw new DemoSafetyError(`Workspace ${workspace.id} is named "${tenant.name}", not "${workspace.name}". Refusing to delete it.`);

        const files = (await client.query(`select "storageKey" from "FileObject" where "tenantId" = $1 and "storageDriver" = 'local'`, [workspace.id])).rows.map((row) => row.storageKey as string);

        let rows = 0;
        for (const ledger of APPEND_ONLY_LEDGERS) {
            const exists = (await client.query(`select 1 from information_schema.tables where table_schema = 'public' and table_name = $1`, [ledger.table])).rowCount;
            if (!exists) continue;
            await client.query("begin");
            try {
                await client.query(`alter table ${quoteIdent(ledger.table)} disable trigger ${quoteIdent(ledger.trigger)}`);
                rows += (await client.query(`delete from ${quoteIdent(ledger.table)} where "tenantId"::text = $1`, [workspace.id])).rowCount ?? 0;
                await client.query(`alter table ${quoteIdent(ledger.table)} enable trigger ${quoteIdent(ledger.trigger)}`);
                await client.query("commit");
            } catch (error) { await client.query("rollback"); throw error; }
        }

        const tables = (await client.query(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId' and table_name <> 'Tenant'`)).rows.map((row) => row.table_name as string);
        const tenantTables = new Set(tables);
        const fks = (await client.query(FK_SQL)).rows as FkColumn[];
        const attempt = async (text: string, params: unknown[]) => {
            await client.query("savepoint demo_wipe");
            try { const result = await client.query(text, params); await client.query("release savepoint demo_wipe"); return result.rowCount ?? 0; }
            catch { await client.query("rollback to savepoint demo_wipe"); return -1; }
        };
        const remaining = async () => {
            const left: Array<[string, number]> = [];
            for (const table of tables) {
                const count = Number((await client.query(`select count(*)::int as n from ${quoteIdent(table)} where "tenantId"::text = $1`, [workspace.id])).rows[0].n);
                if (count) left.push([table, count]);
            }
            return left;
        };

        await client.query("begin");
        try {
            for (const statement of nullifyStatements(fks, tenantTables)) await attempt(statement, [workspace.id]);
            for (const table of ["UserSession", "PasswordHistory"]) {
                const deleted = await attempt(`delete from ${quoteIdent(table)} where "userId" in (select id from "User" where "tenantId" = $1)`, [workspace.id]);
                if (deleted > 0) rows += deleted;
            }
            for (let pass = 0; pass < 15; pass++) {
                let deletedThisPass = 0;
                for (const table of tables) {
                    const deleted = await attempt(`delete from ${quoteIdent(table)} where "tenantId"::text = $1`, [workspace.id]);
                    if (deleted > 0) deletedThisPass += deleted;
                }
                rows += deletedThisPass;
                if (!deletedThisPass) break;
            }
            const left = await remaining();
            if (left.length) throw new Error(`Demo wipe stopped; nothing was deleted. Rows still referenced in: ${left.map(([table, count]) => `${table} (${count})`).join(", ")}`);
            await client.query(`delete from "Tenant" where id = $1`, [workspace.id]);
            await client.query("commit");
        } catch (error) { await client.query("rollback"); throw error; }

        let removed = 0;
        for (const key of files) { try { await deletePrivateFile(key); removed++; } catch { /* already gone */ } }
        log(`Wiped ${workspace.name}: ${rows} rows, ${removed} files.`);
        return { wiped: true, rows, files: removed };
    } finally {
        await client.end();
    }
}
```
  Note: if the ledgers were deleted (step 3) but step 4 then rolls back, the workspace keeps everything except its ledger rows. Re-running `--reset` finishes the job, and the error names the table to look at.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-wipe.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint. The database behaviour is exercised by D13 (seed, then wipe, then "no rows left in any tenant table").

---

### Task D4: The workspace, its safety settings and its people  (scripts/demo/db.ts, scripts/demo/people.ts)

**Why:** six sign-ins that work immediately, with the access each persona needs, in a workspace configured for India, plus the backstops that stop it from ever sending anything.

**Facts used:**
- `createTenantWithAdmin` (`src/lib/repositories/auth-admin-postgres.ts:679-738`) creates the workspace, default statuses, the "Tenant Admin" role (Admin & Settings Full, All records), the admin user (`passwordChangedAt = now`), feature flags, one entitlement per catalogue module from `input.modules`, a `TenantUsageLimit` row from `input.limits`, the core object definitions and a default opportunity type. Its id is always random (`:680`).
- `createTenantScopedUser` (`src/lib/server/admin.ts:87` → repository `:429`) sets `status = 'ACTIVE'` and `passwordChangedAt = now` and sends no invite.
- Login checks status, MFA (only if the user enabled it or the policy requires it), and password expiry (`src/app/api/auth/login/route.ts:183-233`).
- The default policy has `mfaEnforcementMode: "OPTIONAL"`, `passwordExpiryDays: 90` and `maxConcurrentSessions: 3` (`src/lib/server/security-policy.ts:54-80`). With 3 sessions, presenters sharing a login would push each other out, and after 90 days the demo would demand new passwords. The demo workspace therefore gets its own policy row (`updateSecurityPolicy`, `:134-168`): expiry off, 20 sessions, MFA optional.
- Partner logins go through `createPartnerForTenant` (`src/lib/server/partners.ts:189`), which needs a role with `isPartnerRole: true` and checks the password policy.
- TEAM record access uses `User.teamId` (`src/lib/server/record-scope.ts:66-75`), so both `teamId` and the `TeamMember` row are set.

**Files:**
- Modify `src/lib/repositories/auth-admin-postgres.ts:679-680` (optional fixed id)
- Create `scripts/demo/db.ts`, `scripts/demo/people.ts`
- Test: create `tests/demo-people.test.ts`

**Interfaces (produced):**
```ts
// auth-admin-postgres.ts
export async function createTenantWithAdmin(input: CreateTenantInput, actor?: { id: string }, options?: { tenantId?: string }): Promise<{ tenantId: string; userId: string }>;
// scripts/demo/db.ts
export async function sql<T = any>(text: string, params?: unknown[]): Promise<T[]>;
export function istAt(daysAgo: number, hour: number, minute?: number): string;   // ISO for that IST wall-clock time, daysAgo before today
// scripts/demo/people.ts
export type DemoPersonKey = "admin" | "head" | "senior" | "priya" | "arjun" | "partner";
export type DemoPerson = { key: DemoPersonKey; name: string; email: string; label: string; userId: string; actor: any };
export type DemoPeople = Record<DemoPersonKey, DemoPerson> & { teamId: string; partnerProfileId: string; roleIds: Record<"head" | "senior" | "counsellor" | "partner", string> };
export const DEMO_ROLE_PERMISSIONS: Record<"head" | "senior" | "counsellor" | "partner", { recordAccess: "OWN" | "TEAM" | "ALL"; isPartnerRole?: boolean; modules: Record<string, unknown> }>;
export function demoPeopleSpec(workspace: DemoWorkspace): Array<{ key: DemoPersonKey; name: string; email: string; label: string; phone: string }>;
export function checkDemoPassword(password: string, policy: Parameters<typeof validatePasswordStrength>[1]): string[];
export async function createDemoWorkspace(workspace: DemoWorkspace, password: string): Promise<DemoPeople>;
export async function loadDemoPeople(workspace: DemoWorkspace): Promise<DemoPeople>; // for re-reading actors (smoke)
```
Counsellor slots used by D6–D9: `[priya, arjun, senior]` (Sneha, the senior counsellor, also carries a caseload).

- [ ] **Step 1: failing test.** `tests/demo-people.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { canUseApplications } from "@/lib/application-access";
import { DEFAULT_SECURITY_POLICY } from "@/lib/server/security-policy";
import { checkDemoPassword, DEMO_ROLE_PERMISSIONS, demoPeopleSpec } from "../scripts/demo/people";
import { DEFAULT_DEMO_PASSWORD, DEMO_WORKSPACE } from "../scripts/demo/config";
import { istAt } from "../scripts/demo/db";

const actor = (key: keyof typeof DEMO_ROLE_PERMISSIONS) => ({ id: "u", tenantId: "t", role: { permissions: DEMO_ROLE_PERMISSIONS[key] } });

describe("demo people", () => {
  it("six people with unique addresses on the reserved demo domain", () => {
    const people = demoPeopleSpec(DEMO_WORKSPACE);
    expect(people.map((person) => person.key)).toEqual(["admin", "head", "senior", "priya", "arjun", "partner"]);
    expect(new Set(people.map((person) => person.email)).size).toBe(6);
    expect(people.every((person) => person.email.endsWith("@unnati-demo.example"))).toBe(true);
    expect(people.every((person) => /^\+91[6-9]\d{9}$/.test(person.phone))).toBe(true);
  });
  it("only the admin is a workspace admin; the head sees all records", () => {
    for (const key of ["head", "senior", "counsellor", "partner"] as const) expect(isTenantAdminPermissions(DEMO_ROLE_PERMISSIONS[key])).toBe(false);
    expect(DEMO_ROLE_PERMISSIONS.head.recordAccess).toBe("ALL");
    expect(DEMO_ROLE_PERMISSIONS.senior.recordAccess).toBe("TEAM");
    expect(DEMO_ROLE_PERMISSIONS.counsellor.recordAccess).toBe("OWN");
    expect(DEMO_ROLE_PERMISSIONS.partner.isPartnerRole).toBe(true);
  });
  it("counsellors start applications, the head manages them, the partner can't", () => {
    expect(canUseApplications(actor("counsellor"), "create")).toBe(true);
    expect(canUseApplications(actor("counsellor"), "manage")).toBe(false);
    expect(canUseApplications(actor("head"), "manage")).toBe(true);
    expect(canUseApplications(actor("partner"), "read")).toBe(false);
  });
  it("the default password passes the default policy; a weak one doesn't", () => {
    expect(checkDemoPassword(DEFAULT_DEMO_PASSWORD, DEFAULT_SECURITY_POLICY)).toEqual([]);
    expect(checkDemoPassword("demo", DEFAULT_SECURITY_POLICY).length).toBeGreaterThan(0);
  });
  it("istAt gives the IST wall-clock time", () => {
    const value = new Date(istAt(0, 10, 30));
    expect((value.getUTCHours() * 60 + value.getUTCMinutes())).toBe(5 * 60); // 10:30 IST = 05:00 UTC
  });
});
```
- [ ] **Step 2: run, expected failure.** modules not found.
- [ ] **Step 3: implementation.**
  1. `auth-admin-postgres.ts`: signature `export async function createTenantWithAdmin(input: CreateTenantInput, actor?: { id: string }, options: { tenantId?: string } = {})` and `:680` `const tenantId = options.tenantId ?? randomUUID();` with the comment `// A fixed id only for the demo workspace script (scripts/demo/people.ts).` The `src/lib/server/admin.ts:234` pass-through and the platform-admin route don't pass it, so production provisioning is unchanged.
  2. `scripts/demo/db.ts`:
```ts
import { getPool } from "../../src/lib/db/pool";

// Raw SQL for the steps listed in "How data is written" (history dates, owners, etc.).
export async function sql<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
    return (await getPool().query(text, params)).rows as T[];
}

// That IST wall-clock time, `daysAgo` days before today (India has no daylight saving: UTC+5:30).
export function istAt(daysAgo: number, hour: number, minute = 0): string {
    const now = new Date();
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo, hour, minute) - 330 * 60_000);
    return date.toISOString();
}
```
  3. `scripts/demo/people.ts`:
```ts
import { createTenantWithAdmin, getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { createTenantRole, createTenantScopedUser, updateTenantScopedUser } from "../../src/lib/server/admin";
import { addTeamMemberForTenant, createTeamForTenant, updateGeneralSettingsForTenant } from "../../src/lib/server/admin-modules";
import { createPartnerForTenant } from "../../src/lib/server/partners";
import { updateSecurityPolicy } from "../../src/lib/server/security-policy";
import { validatePasswordStrength } from "../../src/lib/server/password-policy";
import { demoModuleSelection, type DemoWorkspace } from "./config";
import { sql } from "./db";

export type DemoPersonKey = "admin" | "head" | "senior" | "priya" | "arjun" | "partner";
export type DemoPerson = { key: DemoPersonKey; name: string; email: string; label: string; userId: string; actor: any };
export type DemoPeople = Record<DemoPersonKey, DemoPerson> & { teamId: string; partnerProfileId: string; roleIds: Record<"head" | "senior" | "counsellor" | "partner", string> };

const NONE = { forms: "none", automations: "none", payouts: "none", partners: "none", admin: "none", integrations: "none", voiceBots: "none" };
export const DEMO_ROLE_PERMISSIONS = {
    head: { recordAccess: "ALL" as const, modules: { leads: "full", opportunities: "full", activities: "full", tasks: "full", views: "full", reports: "full", dashboard: "full", ...NONE, forms: "read", automations: "read", payouts: "read", partners: "read", applications: "full" } },
    senior: { recordAccess: "TEAM" as const, modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", views: "write", reports: "read", dashboard: "write", ...NONE, applications: { read: true, create: true, update: true } } },
    counsellor: { recordAccess: "OWN" as const, modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", views: "write", reports: "read", dashboard: "read", ...NONE, applications: { read: true, create: true, update: true } } },
    partner: { recordAccess: "OWN" as const, isPartnerRole: true, modules: { leads: "write", opportunities: "read", activities: "write", tasks: "write", views: "read", reports: "none", dashboard: "read", ...NONE, payouts: "read" } },
};

export function demoPeopleSpec(workspace: DemoWorkspace) {
    const at = (local: string) => `${local}@${workspace.emailDomain}`;
    return [
        { key: "admin" as const, name: "Ananya Iyer", email: at("admin"), label: "Admin (Admin & Settings Full)", phone: "+919845012345" },
        { key: "head" as const, name: "Rahul Menon", email: at("head"), label: "Admissions head (All records)", phone: "+919845023456" },
        { key: "senior" as const, name: "Sneha Kulkarni", email: at("sneha"), label: "Senior counsellor (Team records)", phone: "+919845034567" },
        { key: "priya" as const, name: "Priya Nair", email: at("priya"), label: "Counsellor (Own records)", phone: "+919845045678" },
        { key: "arjun" as const, name: "Arjun Reddy", email: at("arjun"), label: "Counsellor (Own records)", phone: "+919845056789" },
        { key: "partner" as const, name: "Vikram Joshi", email: at("partner"), label: "Partner (EduBridge Consultants)", phone: "+919845067890" },
    ];
}

export function checkDemoPassword(password: string, policy: Parameters<typeof validatePasswordStrength>[1]): string[] {
    return validatePasswordStrength(password, policy);
}

export async function createDemoWorkspace(workspace: DemoWorkspace, password: string): Promise<DemoPeople> {
    const spec = demoPeopleSpec(workspace);
    const byKey = Object.fromEntries(spec.map((person) => [person.key, person])) as Record<DemoPersonKey, (typeof spec)[number]>;
    const clash = await sql(`select email from "User" where lower(email) = any($1::text[]) and "tenantId" is distinct from $2`, [spec.map((person) => person.email.toLowerCase()), workspace.id]);
    if (clash.length) throw new Error(`These demo emails already belong to users in another workspace: ${clash.map((row) => row.email).join(", ")}`);

    const catalog = (await sql<{ key: string }>(`select "key" from "PlatformModule" order by "key"`)).map((row) => row.key);
    const { tenantId, userId: adminId } = await createTenantWithAdmin({
        name: workspace.name, plan: "ENTERPRISE",
        adminName: byKey.admin.name, adminEmail: byKey.admin.email, adminPassword: password,
        modules: demoModuleSelection(catalog),
        // Backstop: any message that is ever queued for this workspace is suppressed, not sent.
        limits: { maxMonthlyMessages: 0 },
    }, undefined, { tenantId: workspace.id });
    const adminActor: any = await getCurrentUserById(adminId);
    // Platform admins see it labelled as a sandbox, not a customer (Tenant.environment, migration 0059).
    await sql(`update "Tenant" set environment = 'SANDBOX' where id = $1`, [tenantId]);

    await updateGeneralSettingsForTenant(adminActor, { companyName: workspace.name, timezone: "Asia/Kolkata", currency: "INR", language: "en", defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" } as any);
    // Presenters share logins and the demo lives for months: no expiry, room for 20 sessions, MFA optional.
    await updateSecurityPolicy(tenantId, { passwordExpiryDays: 0, maxConcurrentSessions: 20, mfaEnforcementMode: "OPTIONAL" });
    await sql(`update "User" set phone = $1, "phoneCountryCode" = '+91', "phoneNational" = $2 where id = $3`, [byKey.admin.phone, byKey.admin.phone.slice(3), adminId]);

    const roleIds = {
        head: (await createTenantRole(tenantId, { name: "Admissions head", description: "All records, not an admin", permissions: DEMO_ROLE_PERMISSIONS.head } as any, adminActor)).id,
        senior: (await createTenantRole(tenantId, { name: "Senior counsellor", description: "Own team's records", permissions: DEMO_ROLE_PERMISSIONS.senior } as any, adminActor)).id,
        counsellor: (await createTenantRole(tenantId, { name: "Counsellor", description: "Own records", permissions: DEMO_ROLE_PERMISSIONS.counsellor } as any, adminActor)).id,
        partner: (await createTenantRole(tenantId, { name: "Partner", description: "Partner portal", permissions: DEMO_ROLE_PERMISSIONS.partner } as any, adminActor)).id,
    };
    const user = (key: DemoPersonKey, roleId: string, extra: Record<string, unknown> = {}) =>
        createTenantScopedUser(tenantId, { name: byKey[key].name, email: byKey[key].email, password, roleId, phone: byKey[key].phone, ...extra } as any);
    const head = await user("head", roleIds.head);
    const team = await createTeamForTenant(adminActor, { name: "Admissions – South", description: "Counsellors for South India enquiries", leadId: head.id, timezone: "Asia/Kolkata" } as any);
    await updateTenantScopedUser(tenantId, head.id, { teamId: team.id } as any);
    const senior = await user("senior", roleIds.senior, { teamId: team.id, managerId: head.id });
    const priya = await user("priya", roleIds.counsellor, { teamId: team.id, managerId: senior.id });
    const arjun = await user("arjun", roleIds.counsellor, { teamId: team.id, managerId: senior.id });
    for (const member of [head, senior, priya, arjun]) await addTeamMemberForTenant(adminActor, team.id, { userId: member.id, role: "MEMBER" } as any);
    const partnerProfile: any = await createPartnerForTenant(adminActor, {
        name: byKey.partner.name, email: byKey.partner.email, password, roleId: roleIds.partner,
        legalBusinessName: "EduBridge Consultants Pvt Ltd", gstin: "29ABCDE1234F1Z5", panNumber: "ABCDE1234F",
        registeredAddress: "4th Floor, 12 MG Road, Bengaluru 560001", registeredState: "Karnataka", invoiceNumberPrefix: "EBC",
    } as any);
    return loadDemoPeople(workspace, { teamId: team.id, partnerProfileId: partnerProfile.id, roleIds });
}

export async function loadDemoPeople(workspace: DemoWorkspace, known?: { teamId: string; partnerProfileId: string; roleIds: DemoPeople["roleIds"] }): Promise<DemoPeople> {
    const spec = demoPeopleSpec(workspace);
    const rows = await sql<{ id: string; email: string }>(`select id, email from "User" where "tenantId" = $1 and lower(email) = any($2::text[])`, [workspace.id, spec.map((person) => person.email.toLowerCase())]);
    const people: any = {};
    for (const person of spec) {
        const row = rows.find((candidate) => candidate.email.toLowerCase() === person.email.toLowerCase());
        if (!row) throw new Error(`Demo user ${person.email} is missing`);
        people[person.key] = { key: person.key, name: person.name, email: person.email, label: person.label, userId: row.id, actor: await getCurrentUserById(row.id) };
    }
    const teamId = known?.teamId ?? (await sql(`select id from "Team" where "tenantId" = $1 limit 1`, [workspace.id]))[0]?.id;
    const partnerProfileId = known?.partnerProfileId ?? (await sql(`select id from "PartnerProfile" where "tenantId" = $1 limit 1`, [workspace.id]))[0]?.id;
    const roleIds = known?.roleIds ?? Object.fromEntries(await Promise.all((["head", "senior", "counsellor", "partner"] as const).map(async (key) => [key, (await sql(`select id from "Role" where "tenantId" = $1 and name = $2`, [workspace.id, { head: "Admissions head", senior: "Senior counsellor", counsellor: "Counsellor", partner: "Partner" }[key]]))[0]?.id])));
    return { ...people, teamId, partnerProfileId, roleIds };
}
```
  If `createTenantScopedUser` already writes the phone parts (A9-4), keep the `phone` field as is. Only the admin, who is created by `createTenantWithAdmin` without a phone, needs the raw phone update above. That update writes all three columns together, as migration 0149's CHECK requires.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-people.test.ts tests/tenant-provisioning*.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint, `npx tsx scripts/tenant-provisioning-smoke.ts` (unchanged random ids).

---

### Task D5: Admissions configuration  (scripts/demo/setup.ts)

**Why:** the records in D6–D11 need a workspace set up the way an admissions office would set it up, all through the admin functions the Settings screens use. That means:
- statuses in admissions language;
- custom fields for course, city, 12th-standard percentage, budget, intake, parent's phone and entrance exam;
- activity types for counselling, campus visits, parent meetings and WhatsApp follow-ups;
- the catalog (University 1–8 with programs, intakes, fees, eligibility, application stages and checklists);
- one pipeline per university, linked to its flagship program, so "Start application" (P7/P8) picks the program by itself;
- call dispositions and the service-desk setup.

**Facts used:**
- `createLeadStatusForTenant`, `updateLeadStatusForTenant` (renames the label, never the key) and `reorderLeadStatusesForTenant(user, ids)` (`src/lib/repositories/lead-statuses-postgres.ts:117`, `:134`, `:166`).
- `createCustomFieldForTenant` (`src/lib/server/admin-modules.ts:682`; "SELECT" is stored as DROPDOWN).
- `createActivityTypeForTenant` (`src/lib/server/crm.ts:2632`), `ensureSystemActivityType` (`:384`).
- `createCatalogEntityForTenant` (`src/lib/repositories/catalog-postgres.ts:172`; entity keys and fields at `:61-112`).
- `createOpportunityTypeConfigForTenant` (`admin-modules.ts:778`) adds New/Won/Lost stages; `createStageForType`/`updateStage` (`src/lib/repositories/stages-postgres.ts:122`, `:154`).
- `createApplication` needs an open first stage with no document or eligibility requirement (`applications-postgres.ts:94`).
- Eligibility levels are CLASS_10/CLASS_12/BACHELORS/MASTERS/DOCTORATE (`src/lib/application-eligibility.ts`).
- Dispositions (`src/lib/server/dispositions.ts:55`, `:134`).
- Cases: `ensureCaseDefaultsForTenant` seeds General Inquiry, Open/In Progress/Resolved/Closed, Low/Medium/High/Urgent, queue "General" and a 60/1440-minute SLA (`cases-postgres.ts:54-110`); `createCaseTypeForTenant`, `createCaseQueueForTenant`, `setCaseQueueMembers`, `createCaseSlaPolicyForTenant` (`:492`, `:648`, `:682`, `:706`).

**Files:** Create `scripts/demo/setup.ts`; test `tests/demo-setup.test.ts`.

**Interfaces (produced):**
```ts
export const ADMISSIONS_STATUSES: ReadonlyArray<{ key: string; label: string; category: "OPEN" | "CONVERTED" | "LOST"; tone: string; existing: boolean }>;
export const OPPORTUNITY_STAGES: ReadonlyArray<{ name: string; kind: "OPEN" | "WON" | "LOST"; probability: number }>; // 7, index = OpportunitySpec.stageIndex
export const APPLICATION_STAGES: ReadonlyArray<{ name: string; order: number; isClosed?: boolean; isWon?: boolean; requiresVerifiedDocuments?: boolean; requiresEligibility?: boolean }>;
export const CHECKLIST: ReadonlyArray<{ name: string; isRequired: boolean; postgraduateOnly?: boolean }>;
export type ProgramRef = { programId: string; programName: string; level: "UNDERGRADUATE" | "POSTGRADUATE"; stageIds: Record<string, string>; checklist: Array<{ id: string; name: string; isRequired: boolean }>; intakeId: string; minEducation: "CLASS_12" | "BACHELORS" };
export type DemoSetup = {
  universities: Array<{ n: number; universityId: string; programs: Record<string, ProgramRef> }>;
  pipelines: Record<number, { typeId: string; programName: string; stageIds: string[] }>;       // by University n; stageIds in OPPORTUNITY_STAGES order
  activityTypes: { call: string; counselling: string; campusVisit: string; parentMeeting: string; whatsapp: string };
  outcomes: { interested: string; wantsVisit: string; callBack: string; notInterested: string; noAnswer: string; busy: string; wrongNumber: string };
  dispositionGroupId: string;
  cases: { types: Record<"General Inquiry" | "Fee & refunds" | "Documents" | "Hostel & transport" | "Scholarship query", string>; priorities: Record<"Low" | "Medium" | "High" | "Urgent", string>; statuses: Record<"Open" | "In Progress" | "Resolved" | "Closed", string>; queueId: string };
};
export async function configureDemoWorkspace(people: DemoPeople): Promise<DemoSetup>;
```

- [ ] **Step 1: failing test.** `tests/demo-setup.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { ADMISSIONS_STATUSES, APPLICATION_STAGES, CHECKLIST, OPPORTUNITY_STAGES } from "../scripts/demo/setup";
import { LEAD_STATUS_FLOW } from "../scripts/demo/data";

describe("demo admissions configuration", () => {
  it("statuses cover the generator's funnel, keeping the built-in keys", () => {
    expect(ADMISSIONS_STATUSES.map((status) => status.key)).toEqual([...LEAD_STATUS_FLOW]);
    expect(ADMISSIONS_STATUSES.filter((status) => status.existing).map((status) => status.key)).toEqual(["NEW", "CONTACTED", "QUALIFIED", "CONVERTED", "LOST"]);
    expect(ADMISSIONS_STATUSES.find((status) => status.key === "CONVERTED")?.label).toBe("Enrolled");
  });
  it("seven pipeline stages, won and lost last", () => {
    expect(OPPORTUNITY_STAGES.map((stage) => stage.name)).toEqual(["Enquiry", "Counselling done", "Application started", "Documents submitted", "Offer issued", "Fee paid", "Lost"]);
    expect(OPPORTUNITY_STAGES.slice(-2).map((stage) => stage.kind)).toEqual(["WON", "LOST"]);
  });
  it("applications can start (first stage has no requirements) and are gated later", () => {
    const [first] = APPLICATION_STAGES;
    expect(first.isClosed || first.isWon || first.requiresVerifiedDocuments || first.requiresEligibility).toBeFalsy();
    expect(APPLICATION_STAGES.some((stage) => stage.requiresVerifiedDocuments)).toBe(true);
    expect(APPLICATION_STAGES.some((stage) => stage.requiresEligibility)).toBe(true);
    expect(APPLICATION_STAGES.filter((stage) => stage.isWon)).toHaveLength(1);
    expect(CHECKLIST.filter((item) => item.isRequired).length).toBeGreaterThanOrEqual(3);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/setup.ts`:
```ts
import { createLeadStatusForTenant, reorderLeadStatusesForTenant, updateLeadStatusForTenant } from "../../src/lib/repositories/lead-statuses-postgres";
import { createCustomFieldForTenant, createOpportunityTypeConfigForTenant, updateOpportunityTypeConfigForTenant } from "../../src/lib/server/admin-modules";
import { createActivityTypeForTenant, ensureSystemActivityType } from "../../src/lib/server/crm";
import { createCatalogEntityForTenant } from "../../src/lib/repositories/catalog-postgres";
import { createStageForType, updateStage } from "../../src/lib/repositories/stages-postgres";
import { createDispositionGroupForTenant, createDispositionOutcomeForTenant } from "../../src/lib/server/dispositions";
import { createCaseQueueForTenant, createCaseSlaPolicyForTenant, createCaseTypeForTenant, ensureCaseDefaultsForTenant, setCaseQueueMembers } from "../../src/lib/repositories/cases-postgres";
import { COURSES, ENTRANCE_EXAMS, INTAKES, PROGRAM_FEES, PROGRAM_LEVEL, UNIVERSITIES } from "./data";
import { sql } from "./db";
import type { DemoPeople } from "./people";

export const ADMISSIONS_STATUSES = [
    { key: "NEW", label: "New enquiry", category: "OPEN", tone: "info", existing: true },
    { key: "CONTACTED", label: "Contacted", category: "OPEN", tone: "neutral", existing: true },
    { key: "COUNSELLING_SCHEDULED", label: "Counselling scheduled", category: "OPEN", tone: "accent", existing: false },
    { key: "COUNSELLED", label: "Counselled", category: "OPEN", tone: "accent", existing: false },
    { key: "QUALIFIED", label: "Qualified", category: "OPEN", tone: "success", existing: true },
    { key: "APPLICATION_STARTED", label: "Application started", category: "OPEN", tone: "warning", existing: false },
    { key: "CONVERTED", label: "Enrolled", category: "CONVERTED", tone: "success", existing: true },
    { key: "LOST", label: "Not interested", category: "LOST", tone: "danger", existing: true },
] as const;
export const OPPORTUNITY_STAGES = [
    { name: "Enquiry", kind: "OPEN", probability: 10 },
    { name: "Counselling done", kind: "OPEN", probability: 25 },
    { name: "Application started", kind: "OPEN", probability: 40 },
    { name: "Documents submitted", kind: "OPEN", probability: 60 },
    { name: "Offer issued", kind: "OPEN", probability: 80 },
    { name: "Fee paid", kind: "WON", probability: 100 },
    { name: "Lost", kind: "LOST", probability: 0 },
] as const;
export const APPLICATION_STAGES = [
    { name: "Application started", order: 1 },
    { name: "Documents submitted", order: 2 },
    { name: "Under review", order: 3, requiresVerifiedDocuments: true },
    { name: "Offer issued", order: 4, requiresEligibility: true },
    { name: "Fee paid", order: 5, isWon: true },
    { name: "Withdrawn", order: 6, isClosed: true },
] as const;
export const CHECKLIST = [
    { name: "Class 12 marksheet", isRequired: true },
    { name: "Graduation marksheet", isRequired: true, postgraduateOnly: true },
    { name: "ID proof (Aadhaar)", isRequired: true },
    { name: "Passport-size photo", isRequired: true },
    { name: "Entrance exam scorecard", isRequired: false },
] as const;

export type ProgramRef = { programId: string; programName: string; level: "UNDERGRADUATE" | "POSTGRADUATE"; stageIds: Record<string, string>; checklist: Array<{ id: string; name: string; isRequired: boolean }>; intakeId: string; minEducation: "CLASS_12" | "BACHELORS" };
export type DemoSetup = {
    universities: Array<{ n: number; universityId: string; programs: Record<string, ProgramRef> }>;
    pipelines: Record<number, { typeId: string; programName: string; stageIds: string[] }>;
    activityTypes: { call: string; counselling: string; campusVisit: string; parentMeeting: string; whatsapp: string };
    outcomes: { interested: string; wantsVisit: string; callBack: string; notInterested: string; noAnswer: string; busy: string; wrongNumber: string };
    dispositionGroupId: string;
    cases: { types: Record<"General Inquiry" | "Fee & refunds" | "Documents" | "Hostel & transport" | "Scholarship query", string>; priorities: Record<"Low" | "Medium" | "High" | "Urgent", string>; statuses: Record<"Open" | "In Progress" | "Resolved" | "Closed", string>; queueId: string };
};

async function configureStatuses(admin: any) {
    const existing = await sql<{ id: string; key: string }>(`select id, key from "LeadStatusDefinition" where "tenantId" = $1`, [admin.tenantId]);
    for (const status of ADMISSIONS_STATUSES) {
        const row = existing.find((candidate) => candidate.key === status.key);
        if (row) await updateLeadStatusForTenant(admin, row.id, { label: status.label, tone: status.tone });
        else await createLeadStatusForTenant(admin, { label: status.label, category: status.category, tone: status.tone });
    }
    const all = await sql<{ id: string; key: string }>(`select id, key from "LeadStatusDefinition" where "tenantId" = $1`, [admin.tenantId]);
    await reorderLeadStatusesForTenant(admin, ADMISSIONS_STATUSES.map((status) => all.find((row) => row.key === status.key)!.id));
}

async function configureFields(admin: any) {
    const fields = [
        { key: "course_interest", label: "Course of interest", type: "SELECT", options: [...COURSES] },
        { key: "city", label: "City", type: "TEXT" },
        { key: "state", label: "State", type: "TEXT" },
        { key: "twelfth_percentage", label: "Class 12 %", type: "NUMBER" },
        { key: "budget_inr", label: "Budget (INR)", type: "CURRENCY" },
        { key: "preferred_intake", label: "Preferred intake", type: "SELECT", options: [...INTAKES] },
        { key: "parent_phone", label: "Parent's phone", type: "PHONE" },
        { key: "entrance_exam", label: "Entrance exam", type: "SELECT", options: [...ENTRANCE_EXAMS] },
    ];
    for (const [order, field] of fields.entries()) await createCustomFieldForTenant(admin, { objectType: "LEAD", ...field, order });
    await createCustomFieldForTenant(admin, { objectType: "OPPORTUNITY", key: "scholarship_requested", label: "Scholarship requested", type: "CHECKBOX", order: 0 });
}

async function configureCatalog(admin: any) {
    const universities: DemoSetup["universities"] = [];
    for (const spec of UNIVERSITIES) {
        const university = await createCatalogEntityForTenant(admin, "universities", { name: spec.name, city: spec.city, country: "India", code: `U${spec.n}`, order: spec.n });
        const programs: Record<string, ProgramRef> = {};
        for (const [order, programName] of spec.programs.entries()) {
            const level = PROGRAM_LEVEL[programName];
            const months = level === "POSTGRADUATE" ? 24 : programName === "B.Tech CSE" ? 48 : 36;
            const program = await createCatalogEntityForTenant(admin, "programs", { parentId: university.id, name: programName, level, durationMonths: months, order });
            await createCatalogEntityForTenant(admin, "courses", { parentId: program.id, name: `${programName} (full time)`, code: `${spec.n}-${order}` });
            const intake = await createCatalogEntityForTenant(admin, "intakes", { parentId: program.id, name: "Aug 2026", startDate: "2026-08-01", endDate: level === "POSTGRADUATE" ? "2028-06-30" : "2029-06-30", applicationDeadline: "2026-07-15", capacity: 120 });
            if (programName === "MBA") await createCatalogEntityForTenant(admin, "intakes", { parentId: program.id, name: "Jan 2027", startDate: "2027-01-10", applicationDeadline: "2026-12-20", capacity: 60 });
            await createCatalogEntityForTenant(admin, "fee-plans", { parentId: program.id, intakeId: intake.id, name: "Standard", currency: "INR", applicationFee: 1500, admissionFee: 25000, tuitionFeeTotal: PROGRAM_FEES[programName] });
            await createCatalogEntityForTenant(admin, "scholarship-rules", { parentId: program.id, name: "Merit scholarship (90%+)", discountType: "PERCENTAGE", discountValue: 25 });
            const minEducation = level === "POSTGRADUATE" ? "BACHELORS" : "CLASS_12";
            await createCatalogEntityForTenant(admin, "eligibility-rules", { parentId: program.id, name: `${programName} eligibility`, minEducationLevel: minEducation, minPercentage: level === "POSTGRADUATE" ? 50 : 60 });
            const stageIds: Record<string, string> = {};
            for (const stage of APPLICATION_STAGES) stageIds[stage.name] = (await createCatalogEntityForTenant(admin, "application-stages", { parentId: program.id, ...stage, slaDays: 7 })).id;
            const checklist: ProgramRef["checklist"] = [];
            for (const [itemOrder, item] of CHECKLIST.entries()) {
                if ("postgraduateOnly" in item && item.postgraduateOnly && level !== "POSTGRADUATE") continue;
                const row = await createCatalogEntityForTenant(admin, "application-checklists", { parentId: program.id, name: item.name, isRequired: item.isRequired, order: itemOrder });
                checklist.push({ id: row.id, name: item.name, isRequired: item.isRequired });
            }
            programs[programName] = { programId: program.id, programName, level, stageIds, checklist, intakeId: intake.id, minEducation };
        }
        universities.push({ n: spec.n, universityId: university.id, programs });
    }
    return universities;
}

async function configurePipelines(admin: any, universities: DemoSetup["universities"]) {
    const pipelines: DemoSetup["pipelines"] = {};
    const standard = await sql<{ id: string }>(`select id from "OpportunityType" where "tenantId" = $1`, [admin.tenantId]);
    for (const spec of UNIVERSITIES) {
        const program = universities.find((university) => university.n === spec.n)!.programs[spec.flagship];
        const type = await createOpportunityTypeConfigForTenant(admin, { name: `${spec.name} – ${spec.flagship}`, description: `${spec.flagship} admissions at ${spec.name}, ${spec.city}`, programId: program.programId, order: spec.n });
        // New/Won/Lost were added by the type; rename them, then add the open stages in between.
        const seeded = await sql<{ id: string; name: string }>(`select id, name from "StageDefinition" where "opportunityTypeId" = $1`, [type.id]);
        const rename = { New: "Enquiry", Won: "Fee paid", Lost: "Lost" } as Record<string, string>;
        for (const stage of seeded) if (rename[stage.name] && rename[stage.name] !== stage.name) await updateStage(admin, type.id, stage.id, { name: rename[stage.name] });
        for (const stage of OPPORTUNITY_STAGES.slice(1, 5)) await createStageForType(admin, type.id, { name: stage.name, kind: "OPEN", probability: stage.probability });
        await updateStage(admin, type.id, seeded.find((stage) => stage.name === "New")!.id, { probability: 10 });
        const stages = await sql<{ id: string; name: string }>(`select id, name from "StageDefinition" where "opportunityTypeId" = $1`, [type.id]);
        pipelines[spec.n] = { typeId: type.id, programName: spec.flagship, stageIds: OPPORTUNITY_STAGES.map((stage) => stages.find((row) => row.name === stage.name)!.id) };
    }
    for (const row of standard) await updateOpportunityTypeConfigForTenant(admin, row.id, { isActive: false });
    return pipelines;
}

export async function configureDemoWorkspace(people: DemoPeople): Promise<DemoSetup> {
    const admin = people.admin.actor;
    await configureStatuses(admin);
    await configureFields(admin);
    const activityTypes = {
        call: await ensureSystemActivityType(admin, "CALL"),
        counselling: (await createActivityTypeForTenant(admin, { name: "Counselling session", icon: "graduation-cap", color: "#2563eb", defaultOutcome: "SUCCESS" })).id,
        campusVisit: (await createActivityTypeForTenant(admin, { name: "Campus visit", icon: "building", color: "#16a34a" })).id,
        parentMeeting: (await createActivityTypeForTenant(admin, { name: "Parent meeting", icon: "users", color: "#9333ea" })).id,
        whatsapp: (await createActivityTypeForTenant(admin, { name: "WhatsApp follow-up", icon: "message-circle", color: "#22c55e" })).id,
    };
    const universities = await configureCatalog(admin);
    const pipelines = await configurePipelines(admin, universities);

    const group = await createDispositionGroupForTenant(admin, { name: "Admissions calls", order: 1 });
    const outcome = (name: string, extra: Record<string, unknown> = {}) => createDispositionOutcomeForTenant(admin, group.id, { name, ...extra }).then((row: any) => row.id as string);
    const interested = await outcome("Interested", { order: 1 });
    const outcomes = {
        interested,
        wantsVisit: await outcome("Wants a campus visit", { parentOutcomeId: interested }),
        callBack: await outcome("Call back later", { order: 2, requiredFields: ["callbackAt"] }),
        notInterested: await outcome("Not interested", { order: 3, requiredFields: ["reasonLost"] }),
        noAnswer: await outcome("No answer", { order: 4 }),
        busy: await outcome("Busy", { order: 5 }),
        wrongNumber: await outcome("Wrong number", { order: 6 }),
    };

    await ensureCaseDefaultsForTenant(admin.tenantId);
    for (const name of ["Fee & refunds", "Documents", "Hostel & transport", "Scholarship query"]) await createCaseTypeForTenant(admin, { name });
    const queue = await createCaseQueueForTenant(admin, { name: "Student support", description: "Questions from applicants and parents" });
    await setCaseQueueMembers(admin, queue.id, [people.head.userId, people.senior.userId]);
    const named = async (table: string) => Object.fromEntries((await sql<{ id: string; name: string }>(`select id, name from "${table}" where "tenantId" = $1`, [admin.tenantId])).map((row) => [row.name, row.id]));
    const priorities = await named("CasePriority");
    await createCaseSlaPolicyForTenant(admin, { name: "Urgent: 30 min / 4 h", casePriorityId: priorities.Urgent, firstResponseMinutes: 30, resolutionMinutes: 240, isActive: true });
    return {
        universities, pipelines, activityTypes, outcomes, dispositionGroupId: group.id,
        cases: { types: (await named("CaseType")) as any, priorities: priorities as any, statuses: (await named("CaseStatus")) as any, queueId: queue.id },
    };
}
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-setup.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint. The database calls run in D13.

---

### Task D6: Leads  (scripts/demo/leads.ts)

**Why:** ~300 students, each owned by a counsellor (partner-sourced ones by the partner), created over the last 90 days. They are created through `createLeadForTenant` (`src/lib/repositories/leads-postgres.ts:532-634`), which:
- validates the phone with A9's `tenantPhoneColumns`;
- resolves the status key against the workspace's statuses (`resolveLeadStatusForWrite`);
- saves custom fields;
- writes the audit row.

`bulkCreate: true` skips the voice-bot enquiry call (`:628`). Distribution does nothing yet, because no assignment rules exist until D11, so owners are written afterwards with their `AssignmentLog` rows (raw reason b). Dates are moved back (raw reason a), including the creation audit row, so the History tab agrees with "Created".

**Files:** Create `scripts/demo/leads.ts`; test `tests/demo-leads.test.ts`.

**Interfaces (produced):**
```ts
export const OWNER_SLOTS: readonly DemoPersonKey[];   // ["priya", "arjun", "senior"]
export function leadOwnerKey(spec: LeadSpec): DemoPersonKey;    // Partner source -> "partner"
export function leadPayload(spec: LeadSpec): Record<string, unknown>;
export function createdAtFor(index: number, daysAgo: number): string;  // IST office hours, deterministic
export type SeededLead = LeadSpec & { id: string; ownerKey: DemoPersonKey; ownerId: string; createdAt: string };
export async function seedLeads(people: DemoPeople, specs: LeadSpec[]): Promise<SeededLead[]>;
```

- [ ] **Step 1: failing test.** `tests/demo-leads.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { createdAtFor, leadOwnerKey, leadPayload, OWNER_SLOTS } from "../scripts/demo/leads";
import { generateLeads, makeRng } from "../scripts/demo/data";

describe("demo leads", () => {
  const [spec] = generateLeads(1, makeRng(1), 3);
  it("maps the generator's slot to a counsellor, partner leads to the partner", () => {
    expect(OWNER_SLOTS).toEqual(["priya", "arjun", "senior"]);
    expect(leadOwnerKey({ ...spec, source: "Website", ownerSlot: 1 })).toBe("arjun");
    expect(leadOwnerKey({ ...spec, source: "Partner", ownerSlot: 1 })).toBe("partner");
  });
  it("sends the fields createLeadForTenant accepts, custom fields by key", () => {
    const payload = leadPayload(spec);
    expect(Object.keys(payload).sort()).toEqual(["customFields", "email", "name", "phone", "source", "status"]);
    expect(payload.customFields).toEqual({
      course_interest: spec.course, city: spec.city, state: spec.state, twelfth_percentage: spec.twelfthPercent,
      budget_inr: spec.budgetInr, preferred_intake: spec.intake, parent_phone: spec.parentPhone, entrance_exam: spec.entranceExam,
    });
  });
  it("creation times fall in office hours (IST)", () => {
    for (let i = 0; i < 50; i++) {
      const at = new Date(createdAtFor(i, 10));
      const istMinutes = (at.getUTCHours() * 60 + at.getUTCMinutes() + 330) % 1440;
      expect(istMinutes).toBeGreaterThanOrEqual(9 * 60);
      expect(istMinutes).toBeLessThan(20 * 60);
    }
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/leads.ts`:
```ts
import { createLeadForTenant } from "../../src/lib/repositories/leads-postgres";
import type { LeadSpec } from "./data";
import { istAt, sql } from "./db";
import type { DemoPeople, DemoPersonKey } from "./people";

export const OWNER_SLOTS: readonly DemoPersonKey[] = ["priya", "arjun", "senior"];
export function leadOwnerKey(spec: LeadSpec): DemoPersonKey {
    return spec.source === "Partner" ? "partner" : OWNER_SLOTS[spec.ownerSlot % OWNER_SLOTS.length];
}
export function leadPayload(spec: LeadSpec): Record<string, unknown> {
    return {
        name: spec.name, email: spec.email, phone: spec.phone, source: spec.source, status: spec.statusKey,
        customFields: {
            course_interest: spec.course, city: spec.city, state: spec.state, twelfth_percentage: spec.twelfthPercent,
            budget_inr: spec.budgetInr, preferred_intake: spec.intake, parent_phone: spec.parentPhone, entrance_exam: spec.entranceExam,
        },
    };
}
export function createdAtFor(index: number, daysAgo: number): string {
    return istAt(daysAgo, 9 + ((index * 7) % 11), (index * 13) % 60);
}

export type SeededLead = LeadSpec & { id: string; ownerKey: DemoPersonKey; ownerId: string; createdAt: string };
export async function seedLeads(people: DemoPeople, specs: LeadSpec[]): Promise<SeededLead[]> {
    const admin = people.admin.actor;
    const seeded: SeededLead[] = [];
    for (const [index, spec] of specs.entries()) {
        const lead: any = await createLeadForTenant({ ...admin, bulkCreate: true }, leadPayload(spec));
        const ownerKey = leadOwnerKey(spec);
        const ownerId = people[ownerKey].userId;
        const createdAt = createdAtFor(index, spec.createdDaysAgo);
        // Raw (a, b): owner, creator and history dates; the create path stamps now() and ignores owners.
        await sql(`update "Lead" set "ownerId" = $1, "createdBy" = $1, "createdAt" = $2, "updatedAt" = $2 where id = $3 and "tenantId" = $4`, [ownerId, createdAt, lead.id, admin.tenantId]);
        await sql(`insert into "AssignmentLog" (id, "tenantId", "entityType", "entityId", "assignedToId", "assignedById", reason, "assignedAt") values (gen_random_uuid()::text, $1, 'LEAD', $2, $3, $4, $5, $6)`,
            [admin.tenantId, lead.id, ownerId, admin.id, ownerKey === "partner" ? "Partner lead" : "Assigned to counsellor", createdAt]);
        await sql(`update "AuditLog" set "createdAt" = $1 where "tenantId" = $2 and "entityId" = $3 and action = 'CREATE'`, [createdAt, admin.tenantId, lead.id]);
        seeded.push({ ...spec, id: lead.id, ownerKey, ownerId, createdAt });
    }
    return seeded;
}
```
  If `AssignmentLog.id` is a uuid column on your database, `gen_random_uuid()::text` still works (Postgres casts it back); if `gen_random_uuid()` is unavailable (Postgres < 13 without pgcrypto), pass `randomUUID()` from `crypto` as a parameter instead.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-leads.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint.

---

### Task D7: Opportunities "University N – Program 2026"  (scripts/demo/opportunities.ts)

**Why:** ~120 opportunities across the eight university pipelines, at every stage, with INR amounts, close dates and a believable stage history. Facts used:
- `createOpportunityForTenant` (`src/lib/repositories/opportunities-postgres.ts:559`) validates the type, stage and lead and writes the first stage-history row, but ignores `ownerId`.
- Trigger `opportunity_closed_at` (migration 0138) stamps `closedAt = now()` when a closed stage is set.

So each opportunity is created at "Enquiry", then moved along its path by SQL:
- the stage, owner and creation date (raw reasons a, b);
- one history row per step, dated between creation and today;
- `closedAt` set to the last step's date.

No automations exist yet, so skipping the stage-change events changes nothing.

**Files:** Create `scripts/demo/opportunities.ts`; test `tests/demo-opportunities.test.ts`.

**Interfaces (produced):**
```ts
export function stagePath(stageIndex: number): number[];                         // indexes into OPPORTUNITY_STAGES, e.g. 6 (Lost) -> [0, 1, 6]
export function stageTimeline(createdDaysAgo: number, steps: number): number[];  // days-ago per step, non-increasing, ends >= 0
export type SeededOpportunity = OpportunitySpec & { id: string; leadId: string; ownerKey: DemoPersonKey; ownerId: string; typeId: string; stageId: string; closedDaysAgo: number | null };
export async function seedOpportunities(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], specs: OpportunitySpec[]): Promise<SeededOpportunity[]>;
```

- [ ] **Step 1: failing test.** `tests/demo-opportunities.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { stagePath, stageTimeline } from "../scripts/demo/opportunities";

describe("demo opportunity history", () => {
  it("walks the pipeline in order; lost deals leave from an early stage", () => {
    expect(stagePath(0)).toEqual([0]);
    expect(stagePath(3)).toEqual([0, 1, 2, 3]);
    expect(stagePath(5)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(stagePath(6)).toEqual([0, 1, 6]);
  });
  it("dates each step between creation and today", () => {
    const days = stageTimeline(60, 5);
    expect(days[0]).toBe(60);
    expect(days.every((value, index) => index === 0 || value <= days[index - 1])).toBe(true);
    expect(days[days.length - 1]).toBeGreaterThanOrEqual(0);
    expect(stageTimeline(0, 3)).toEqual([0, 0, 0]);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/opportunities.ts`:
```ts
import { createOpportunityForTenant } from "../../src/lib/repositories/opportunities-postgres";
import { PROGRAM_FEES, type OpportunitySpec } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import type { DemoPeople, DemoPersonKey } from "./people";
import type { DemoSetup } from "./setup";

export function stagePath(stageIndex: number): number[] {
    if (stageIndex === 6) return [0, 1, 6];
    return Array.from({ length: stageIndex + 1 }, (_, index) => index);
}
export function stageTimeline(createdDaysAgo: number, steps: number): number[] {
    if (steps <= 1) return [createdDaysAgo];
    const span = Math.floor(createdDaysAgo * 0.9);
    return Array.from({ length: steps }, (_, index) => createdDaysAgo - Math.round((span * index) / (steps - 1)));
}
const dateOnly = (daysFromNow: number) => { const date = new Date(); date.setUTCDate(date.getUTCDate() + daysFromNow); return date.toISOString().slice(0, 10); };

export type SeededOpportunity = OpportunitySpec & { id: string; leadId: string; ownerKey: DemoPersonKey; ownerId: string; typeId: string; stageId: string; closedDaysAgo: number | null };
export async function seedOpportunities(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], specs: OpportunitySpec[]): Promise<SeededOpportunity[]> {
    const admin = people.admin.actor;
    const seeded: SeededOpportunity[] = [];
    for (const [index, spec] of specs.entries()) {
        const lead = leads[spec.leadIndex];
        const pipeline = setup.pipelines[spec.universityN];
        const opportunity: any = await createOpportunityForTenant(admin, {
            leadId: lead.id, opportunityTypeId: pipeline.typeId, stageId: pipeline.stageIds[0], title: spec.title,
            amount: spec.amountInr, expectedCloseDate: dateOnly(spec.closeInDays), priority: spec.amountInr >= 1_000_000 ? "HIGH" : "MEDIUM",
            customFields: { scholarship_requested: spec.amountInr < PROGRAM_FEES[pipeline.programName] },
        });
        const path = stagePath(spec.stageIndex);
        const days = stageTimeline(spec.createdDaysAgo, path.length);
        const at = (step: number) => istAt(days[step], 10 + ((index + step) % 8), (index * 11) % 60);
        const finalStageId = pipeline.stageIds[path[path.length - 1]];
        const closed = spec.stageIndex >= 5;
        const changedBy = lead.ownerKey === "partner" ? admin.id : lead.ownerId;
        // Raw (a, b): owner, final stage and dated history (create path ignores owners, stamps now()).
        await sql(`update "Opportunity" set "ownerId" = $1, "stageId" = $2, "createdAt" = $3, "updatedAt" = $4 where id = $5 and "tenantId" = $6`, [lead.ownerId, finalStageId, at(0), at(path.length - 1), opportunity.id, admin.tenantId]);
        await sql(`update "Opportunity" set "closedAt" = $1 where id = $2`, [closed ? at(path.length - 1) : null, opportunity.id]);
        await sql(`delete from "OpportunityStageHistory" where "opportunityId" = $1 and "tenantId" = $2`, [opportunity.id, admin.tenantId]);
        for (let step = 0; step < path.length; step++) {
            await sql(`insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", "changedAt", notes) values (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7)`,
                [admin.tenantId, opportunity.id, step === 0 ? null : pipeline.stageIds[path[step - 1]], pipeline.stageIds[path[step]], changedBy, at(step), path[step] === 6 ? "Chose another university" : null]);
        }
        await sql(`insert into "AssignmentLog" (id, "tenantId", "entityType", "entityId", "assignedToId", "assignedById", reason, "assignedAt") values (gen_random_uuid()::text, $1, 'OPPORTUNITY', $2, $3, $4, 'Lead owner', $5)`, [admin.tenantId, opportunity.id, lead.ownerId, admin.id, at(0)]);
        await sql(`update "AuditLog" set "createdAt" = $1 where "tenantId" = $2 and "entityId" = $3 and action = 'CREATE'`, [at(0), admin.tenantId, opportunity.id]);
        seeded.push({ ...spec, id: opportunity.id, leadId: lead.id, ownerKey: lead.ownerKey, ownerId: lead.ownerId, typeId: pipeline.typeId, stageId: finalStageId, closedDaysAgo: closed ? days[path.length - 1] : null });
    }
    return seeded;
}
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-opportunities.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint.

---

### Task D8: Calls, activities, tasks and notes over 90 days  (scripts/demo/activity.ts)

**Why:** a demo needs timelines that look worked: counsellors calling (with durations, unanswered and busy calls, outcomes chosen from the dispositions), counselling sessions, campus visits, WhatsApp follow-ups, notes, upcoming and **overdue** tasks. The volume follows how far each student has got. Everything is linked to the right lead, its opportunity and its owner. Functions used:
- `createTelephonyCallLogForTenant` (`src/lib/server/crm.ts:2264`): accepts `startedAt`/`endedAt`, needs no provider, creates the call's system Call activity.
- `logCallDispositionForTenant` (`src/lib/server/dispositions.ts:289`): with P11 it takes the call's lead and activity; with `callbackAt` it creates the callback task.
- `createActivityForTenant` (`crm.ts:398`), `createNoteForTenant` (`crm.ts:658`), `createTaskForTenant` / `updateTaskForTenant` (`src/lib/server/tasks.ts:55`, `:59`).

All of them stamp `now()`, so dates are moved back afterwards (raw reason a). Every task ends with `reminderAt = null`, so the worker's reminder job has nothing to act on (see "No real outbound traffic").

**Actor rule:** each touch is created **as the lead's owner**, so "Added by" names the counsellor. Partner-owned leads are handled by the admissions head (All records), because the partner doesn't call students from the CRM.

**Files:** Create `scripts/demo/activity.ts`; test `tests/demo-activity.test.ts`.

**Interfaces (produced):**
```ts
export type TouchKind = "call" | "counselling" | "whatsapp" | "campusVisit" | "parentMeeting" | "note";
export type CallStatus = "completed" | "no-answer" | "busy" | "missed";
export type TouchSpec = { leadIndex: number; kind: TouchKind; daysAgo: number; hour: number; minute: number; callStatus?: CallStatus; direction?: "OUTBOUND" | "INBOUND"; durationSec?: number; disposition?: "interested" | "wantsVisit" | "callBack" | "notInterested" | "noAnswer" | "busy" | null; text: string };
export type TaskSpec = { leadIndex: number; title: string; priority: "LOW" | "MEDIUM" | "HIGH" | "URGENT"; dueDaysFromNow: number; completed: boolean };
export function planTouches(leads: Array<Pick<LeadSpec, "statusKey" | "createdDaysAgo" | "name" | "course">>, total: number, rng: Rng): TouchSpec[];
export function planTasks(leads: Array<Pick<LeadSpec, "statusKey" | "name" | "course">>, rng: Rng): TaskSpec[];
export async function seedActivity(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], total: number, rng: Rng): Promise<{ calls: number; activities: number; notes: number; tasks: number; dispositions: number }>;
```

- [ ] **Step 1: failing test.** `tests/demo-activity.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { planTasks, planTouches } from "../scripts/demo/activity";
import { generateLeads, makeRng } from "../scripts/demo/data";

const leads = generateLeads(300, makeRng(2026), 3);

describe("demo activity plan", () => {
  it("exactly the requested number of touches, never before the lead existed", () => {
    const touches = planTouches(leads, 600, makeRng(5));
    expect(touches).toHaveLength(600);
    expect(touches.every((touch) => touch.daysAgo <= leads[touch.leadIndex].createdDaysAgo && touch.daysAgo >= 0)).toBe(true);
    expect(new Set(touches.map((touch) => touch.kind))).toEqual(new Set(["call", "counselling", "whatsapp", "campusVisit", "parentMeeting", "note"]));
  });
  it("calls look real: durations only when answered, outcomes match the call", () => {
    const calls = planTouches(leads, 600, makeRng(5)).filter((touch) => touch.kind === "call");
    expect(calls.length).toBeGreaterThan(250);
    for (const call of calls) {
      if (call.callStatus === "completed") expect(call.durationSec).toBeGreaterThanOrEqual(60);
      else expect(call.durationSec ?? 0).toBe(0);
      if (call.callStatus === "no-answer") expect(call.disposition).toBe("noAnswer");
      if (call.callStatus === "missed") expect(call.direction).toBe("INBOUND");
    }
    expect(new Set(calls.map((call) => call.callStatus))).toEqual(new Set(["completed", "no-answer", "busy", "missed"]));
  });
  it("advanced students have more touches than new enquiries", () => {
    const touches = planTouches(leads, 600, makeRng(5));
    const per = (status: string) => { const ids = leads.map((lead, index) => [lead, index] as const).filter(([lead]) => lead.statusKey === status).map(([, index]) => index); return touches.filter((touch) => ids.includes(touch.leadIndex)).length / Math.max(1, ids.length); };
    expect(per("APPLICATION_STARTED")).toBeGreaterThan(per("NEW"));
  });
  it("tasks: some overdue, some upcoming, some done; none for closed students", () => {
    const tasks = planTasks(leads, makeRng(8));
    expect(tasks.some((task) => !task.completed && task.dueDaysFromNow < 0)).toBe(true);
    expect(tasks.some((task) => !task.completed && task.dueDaysFromNow >= 0)).toBe(true);
    expect(tasks.some((task) => task.completed)).toBe(true);
    expect(tasks.every((task) => !["CONVERTED", "LOST"].includes(leads[task.leadIndex].statusKey) || task.completed)).toBe(true);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/activity.ts`:
```ts
import { createActivityForTenant, createNoteForTenant, createTelephonyCallLogForTenant } from "../../src/lib/server/crm";
import { createTaskForTenant, updateTaskForTenant } from "../../src/lib/server/tasks";
import { logCallDispositionForTenant } from "../../src/lib/server/dispositions";
import { int, pick, type LeadSpec, type Rng } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import type { SeededOpportunity } from "./opportunities";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export type TouchKind = "call" | "counselling" | "whatsapp" | "campusVisit" | "parentMeeting" | "note";
export type CallStatus = "completed" | "no-answer" | "busy" | "missed";
export type TouchSpec = { leadIndex: number; kind: TouchKind; daysAgo: number; hour: number; minute: number; callStatus?: CallStatus; direction?: "OUTBOUND" | "INBOUND"; durationSec?: number; disposition?: "interested" | "wantsVisit" | "callBack" | "notInterested" | "noAnswer" | "busy" | null; text: string };
export type TaskSpec = { leadIndex: number; title: string; priority: "LOW" | "MEDIUM" | "HIGH" | "URGENT"; dueDaysFromNow: number; completed: boolean };

const STATUS_WEIGHT: Record<string, number> = { NEW: 1, CONTACTED: 2, COUNSELLING_SCHEDULED: 3, COUNSELLED: 4, QUALIFIED: 4, APPLICATION_STARTED: 5, CONVERTED: 6, LOST: 2 };
const KIND_WEIGHTS: Array<[TouchKind, number]> = [["call", 55], ["whatsapp", 12], ["counselling", 12], ["note", 10], ["campusVisit", 6], ["parentMeeting", 5]];
const draw = <T,>(rng: Rng, items: Array<[T, number]>): T => { let roll = rng() * items.reduce((sum, [, weight]) => sum + weight, 0); for (const [item, weight] of items) if ((roll -= weight) < 0) return item; return items[0][0]; };

const TEXT: Record<Exclude<TouchKind, "call" | "note">, (lead: Pick<LeadSpec, "name" | "course">) => string> = {
    counselling: (lead) => `Counselling session with ${lead.name.split(" ")[0]} on ${lead.course}: discussed eligibility, fees and placements. Parents to join next session.`,
    whatsapp: (lead) => `Shared ${lead.course} brochure and fee structure on WhatsApp. Asked about hostel availability.`,
    campusVisit: () => "Campus visit with parents: toured labs, library and hostel. Liked the placement record.",
    parentMeeting: () => "Met father; concerned about total cost. Explained instalment plan and merit scholarship.",
};
const CALL_TEXT: Record<CallStatus, string> = { completed: "Discussed course details and next steps.", "no-answer": "No answer; will try again.", busy: "Line busy.", missed: "Missed call from the student." };

export function planTouches(leads: Array<Pick<LeadSpec, "statusKey" | "createdDaysAgo" | "name" | "course">>, total: number, rng: Rng): TouchSpec[] {
    const weights = leads.map((lead) => STATUS_WEIGHT[lead.statusKey] ?? 1);
    const sum = weights.reduce((a, b) => a + b, 0);
    const shares = weights.map((weight) => Math.floor((weight / sum) * total));
    for (let index = 0, left = total - shares.reduce((a, b) => a + b, 0); left > 0; index = (index + 1) % leads.length, left--) shares[index]++;
    const touches: TouchSpec[] = [];
    leads.forEach((lead, leadIndex) => {
        for (let n = 0; n < shares[leadIndex]; n++) {
            const kind = draw(rng, KIND_WEIGHTS);
            const daysAgo = int(rng, 0, lead.createdDaysAgo);
            const base = { leadIndex, kind, daysAgo, hour: int(rng, 9, 19), minute: int(rng, 0, 59) };
            if (kind === "note") { touches.push({ ...base, text: pick(rng, [`Prefers a call after 6 pm. Interested in ${lead.course} with scholarship.`, "Has offers from two other colleges; decision expected after results.", "Education loan being arranged through SBI; needs provisional admission letter."]) }); continue; }
            if (kind !== "call") { touches.push({ ...base, text: TEXT[kind](lead) }); continue; }
            const callStatus = draw<CallStatus>(rng, [["completed", 55], ["no-answer", 25], ["busy", 10], ["missed", 10]]);
            const disposition = callStatus === "no-answer" ? "noAnswer" : callStatus === "busy" ? "busy" : callStatus === "missed" ? null
                : lead.statusKey === "LOST" ? "notInterested" : draw(rng, [["interested", 5], ["wantsVisit", 2], ["callBack", 3]] as Array<[TouchSpec["disposition"], number]>);
            touches.push({ ...base, callStatus, direction: callStatus === "missed" ? "INBOUND" : rng() < 0.85 ? "OUTBOUND" : "INBOUND", durationSec: callStatus === "completed" ? int(rng, 60, 900) : 0, disposition, text: CALL_TEXT[callStatus] });
        }
    });
    return touches;
}

export function planTasks(leads: Array<Pick<LeadSpec, "statusKey" | "name" | "course">>, rng: Rng): TaskSpec[] {
    const tasks: TaskSpec[] = [];
    leads.forEach((lead, leadIndex) => {
        const closed = lead.statusKey === "CONVERTED" || lead.statusKey === "LOST";
        if (rng() > (closed ? 0.25 : 0.55)) return;
        const first = lead.name.split(" ")[0];
        const title = pick(rng, [`Call ${first} about ${lead.course} fees`, `Send scholarship form to ${first}`, `Follow up on documents with ${first}`, `Book campus visit for ${first}'s family`, `Confirm counselling slot with ${first}`]);
        const completed = closed || rng() < 0.3;
        tasks.push({ leadIndex, title, priority: pick(rng, ["LOW", "MEDIUM", "MEDIUM", "HIGH", "URGENT"] as const), dueDaysFromNow: completed ? -int(rng, 1, 40) : rng() < 0.35 ? -int(rng, 1, 10) : int(rng, 0, 14), completed });
    });
    return tasks;
}

export async function seedActivity(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], total: number, rng: Rng) {
    const tenantId = people.admin.actor.tenantId;
    const actorFor = (lead: SeededLead) => (lead.ownerKey === "partner" ? people.head.actor : people[lead.ownerKey].actor);
    const opportunityOf = new Map(opportunities.map((opportunity) => [opportunity.leadId, opportunity]));
    const counts = { calls: 0, activities: 0, notes: 0, tasks: 0, dispositions: 0 };
    const officeNumber = "+919845000123";

    for (const [index, touch] of planTouches(leads, total, rng).entries()) {
        const lead = leads[touch.leadIndex];
        const actor = actorFor(lead);
        const opportunity = opportunityOf.get(lead.id);
        const opportunityId = opportunity && rng() < 0.5 ? opportunity.id : null;
        const at = istAt(touch.daysAgo, touch.hour, touch.minute);
        if (touch.kind === "call") {
            const ended = new Date(new Date(at).getTime() + ((touch.durationSec ?? 0) + 20) * 1000).toISOString();
            const outbound = touch.direction === "OUTBOUND";
            const log: any = await createTelephonyCallLogForTenant(actor, {
                provider: "manual", callId: `demo-${tenantId.slice(0, 8)}-${index}`, direction: touch.direction,
                fromNumber: outbound ? officeNumber : lead.phone, toNumber: outbound ? lead.phone : officeNumber,
                status: touch.callStatus, duration: touch.durationSec || null, startedAt: at, endedAt: ended,
                leadId: lead.id, opportunityId, agentId: actor.id, metadata: { source: "demo" },
            });
            await sql(`update "TelephonyCallLog" set "createdAt" = $1 where id = $2`, [at, log.id]);
            if (log.activityId) await sql(`update "Activity" set "createdAt" = $1, "completedAt" = $2, "updatedAt" = $2, notes = coalesce(notes, '') || $3 where id = $4`, [at, ended, `\n${touch.text}`, log.activityId]);
            counts.calls++;
            if (touch.disposition) {
                const callbackAt = touch.disposition === "callBack" ? istAt(touch.daysAgo - 2, 18, 0) : null;
                const disposition: any = await logCallDispositionForTenant(actor, {
                    callLogId: log.id, leadId: lead.id, opportunityId, dispositionOutcomeId: setup.outcomes[touch.disposition],
                    interestLevel: touch.disposition === "interested" || touch.disposition === "wantsVisit" ? pick(rng, ["HOT", "WARM"] as const) : touch.disposition === "notInterested" ? "COLD" : null,
                    reasonLost: touch.disposition === "notInterested" ? pick(rng, ["Chose another university", "Fees too high", "Moving abroad for studies"] as const) : null,
                    nextAction: touch.disposition === "callBack" ? "Discuss scholarship and fee instalments" : null,
                    callbackAt, notes: touch.text,
                });
                await sql(`update "CallDisposition" set "createdAt" = $1 where id = $2`, [ended, disposition.id]);
                if (disposition.taskId) await sql(`update "Task" set "createdAt" = $1, "updatedAt" = $1 where id = $2`, [ended, disposition.taskId]);
                counts.dispositions++;
            }
        } else if (touch.kind === "note") {
            const note: any = await createNoteForTenant(actor, "LEAD", lead.id, touch.text);
            await sql(`update "Note" set "createdAt" = $1, "updatedAt" = $1 where id = $2`, [at, note.id]);
            counts.notes++;
        } else {
            const typeId = setup.activityTypes[touch.kind];
            const activity: any = await createActivityForTenant(actor, { typeId, leadId: lead.id, opportunityId, outcome: touch.kind === "whatsapp" ? "FOLLOW_UP_NEEDED" : "SUCCESS", notes: touch.text });
            await sql(`update "Activity" set "createdAt" = $1, "completedAt" = $1, "updatedAt" = $1 where id = $2`, [at, activity.id]);
            counts.activities++;
        }
    }

    for (const task of planTasks(leads, rng)) {
        const lead = leads[task.leadIndex];
        const actor = actorFor(lead);
        const due = istAt(-task.dueDaysFromNow, 17, 0);
        const created: any = await createTaskForTenant(actor, { title: task.title, priority: task.priority, leadId: lead.id, opportunityId: opportunityOf.get(lead.id)?.id ?? null, dueAt: due, reminderAt: null } as any);
        if (task.completed) await updateTaskForTenant(actor, created.id, { status: "COMPLETED", completionNote: "Done" } as any);
        const createdAt = istAt(Math.max(0, -task.dueDaysFromNow) + int(rng, 1, 5), 11, 0);
        await sql(`update "Task" set "createdAt" = $1, "updatedAt" = $1, "completedAt" = case when status = 'COMPLETED' then $2::timestamptz else "completedAt" end where id = $3`, [createdAt, istAt(Math.max(0, -task.dueDaysFromNow), 16, 30), created.id]);
        counts.tasks++;
    }
    // No reminders for the worker to fire on demo data.
    await sql(`update "Task" set "reminderAt" = null where "tenantId" = $1 and "reminderAt" is not null`, [tenantId]);
    return counts;
}
```
  The seed never uses `Math.random`: every choice comes from the seeded `rng`, so a reset rebuilds the same workspace.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-activity.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint.

---

### Task D9: Applications, service-desk cases and the knowledge base  (scripts/demo/service.ts)

**Why:** the admissions core and the service desk must have something to show.
- **Applications** at every stage, with checklist documents in every state (missing, pending, rejected, verified) and eligibility evaluated, linked to their lead and opportunity and owned by the record owner (P7).
- **Cases** with SLAs met, at risk and breached, requesters filled from the lead (P5), public replies and internal notes.
- **Help articles.**

Functions used:
- Applications: `createApplication`, `transitionApplication` (needs **manage** to enter a won/closed stage, so the admissions head moves them), `saveApplicationEligibility` (`src/lib/repositories/applications-postgres.ts:77`, `:175`, `:338`).
- Cases: `createCaseForTenant`, `updateCaseForTenant`, `addCommentToCase` (`cases-postgres.ts:290`, `:364`, `:409`).
- Knowledge base: `createKnowledgeBaseCategoryForTenant`, `createKnowledgeBaseArticleVersion` (`src/lib/repositories/knowledge-base-postgres.ts:49`, `:112`).

Raw SQL:
- **Documents** without a real file (raw reason c, exactly like `scripts/application-document-smoke.ts:49-58`).
- **History and SLA dates** (raw reason a).
- **Resolved cases lose their requester email and phone,** so the worker's satisfaction-survey job (`cases.dispatchSurveys`, which emails requesters of cases resolved in the last 3 days) has no one to write to.

**Files:** Create `scripts/demo/service.ts`; test `tests/demo-service.test.ts`.

**Interfaces (produced):**
```ts
export type AppTarget = "Application started" | "Documents submitted" | "Offer issued" | "Fee paid";
export function applicationTarget(opportunityStageIndex: number): AppTarget | null;   // 2 -> started, 3 -> documents, 4 -> offer, 5 -> fee paid; else null
export function documentStates(target: AppTarget, checklist: Array<{ isRequired: boolean }>, rng: Rng): Array<"MISSING" | "PENDING" | "REJECTED" | "VERIFIED">;
export type CaseState = "breached" | "at-risk" | "in-progress" | "resolved";
export function casePlan(count: number): CaseState[];
export async function seedApplications(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], count: number, rng: Rng): Promise<number>;
export async function seedCases(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], count: number, rng: Rng): Promise<number>;
export async function seedKnowledgeBase(people: DemoPeople): Promise<number>;
```

- [ ] **Step 1: failing test.** `tests/demo-service.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { applicationTarget, casePlan, documentStates } from "../scripts/demo/service";
import { makeRng } from "../scripts/demo/data";

const checklist = [{ isRequired: true }, { isRequired: true }, { isRequired: true }, { isRequired: false }];

describe("demo applications and cases", () => {
  it("an application exists from the 'Application started' stage of the pipeline", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(applicationTarget)).toEqual([null, null, "Application started", "Documents submitted", "Offer issued", "Fee paid", null]);
  });
  it("documents match how far the application is", () => {
    expect(documentStates("Offer issued", checklist, makeRng(1)).slice(0, 3)).toEqual(["VERIFIED", "VERIFIED", "VERIFIED"]);
    expect(documentStates("Fee paid", checklist, makeRng(1)).slice(0, 3)).toEqual(["VERIFIED", "VERIFIED", "VERIFIED"]);
    const submitted = documentStates("Documents submitted", checklist, makeRng(1));
    expect(submitted.slice(0, 3).every((state) => state !== "MISSING")).toBe(true);
    expect(submitted).toContain("PENDING");
    expect(documentStates("Application started", checklist, makeRng(1))).toContain("MISSING");
  });
  it("cases cover every SLA state", () => {
    const plan = casePlan(24);
    expect(plan).toHaveLength(24);
    expect(new Set(plan)).toEqual(new Set(["breached", "at-risk", "in-progress", "resolved"]));
    expect(casePlan(4)).toEqual(["breached", "at-risk", "in-progress", "resolved"]);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/service.ts`:
```ts
import { randomUUID } from "crypto";
import { createApplication, saveApplicationEligibility, transitionApplication } from "../../src/lib/repositories/applications-postgres";
import { addCommentToCase, createCaseForTenant, updateCaseForTenant } from "../../src/lib/repositories/cases-postgres";
import { createKnowledgeBaseArticleVersion, createKnowledgeBaseCategoryForTenant } from "../../src/lib/repositories/knowledge-base-postgres";
import { int, pick, type Rng } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import type { SeededOpportunity } from "./opportunities";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export type AppTarget = "Application started" | "Documents submitted" | "Offer issued" | "Fee paid";
export function applicationTarget(opportunityStageIndex: number): AppTarget | null {
    return ({ 2: "Application started", 3: "Documents submitted", 4: "Offer issued", 5: "Fee paid" } as Record<number, AppTarget>)[opportunityStageIndex] ?? null;
}
export function documentStates(target: AppTarget, checklist: Array<{ isRequired: boolean }>, rng: Rng): Array<"MISSING" | "PENDING" | "REJECTED" | "VERIFIED"> {
    return checklist.map((item, index) => {
        if (target === "Offer issued" || target === "Fee paid") return item.isRequired || rng() < 0.5 ? "VERIFIED" : "MISSING";
        if (target === "Documents submitted") return index === 0 ? "PENDING" : item.isRequired ? (rng() < 0.2 ? "REJECTED" : rng() < 0.5 ? "VERIFIED" : "PENDING") : "MISSING";
        return index === 0 ? "PENDING" : "MISSING";
    });
}
export type CaseState = "breached" | "at-risk" | "in-progress" | "resolved";
const CASE_STATES: CaseState[] = ["breached", "at-risk", "in-progress", "resolved"];
export function casePlan(count: number): CaseState[] {
    return Array.from({ length: count }, (_, index) => CASE_STATES[index % CASE_STATES.length]);
}

export async function seedApplications(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], count: number, rng: Rng): Promise<number> {
    const tenantId = people.admin.actor.tenantId;
    const head = people.head.actor;
    const reviewerId = people.head.userId;
    const candidates = opportunities.filter((opportunity) => applicationTarget(opportunity.stageIndex)).slice(0, count);
    for (const [index, opportunity] of candidates.entries()) {
        const lead = leads.find((candidate) => candidate.id === opportunity.leadId)!;
        const target = applicationTarget(opportunity.stageIndex)!;
        const pipeline = setup.pipelines[opportunity.universityN];
        const program = setup.universities.find((university) => university.n === opportunity.universityN)!.programs[pipeline.programName];
        const creator = lead.ownerKey === "partner" ? head : people[lead.ownerKey].actor;
        const { record } = await createApplication(creator, { leadId: lead.id, programId: program.programId, stageId: program.stageIds["Application started"], intakeId: program.intakeId, opportunityId: opportunity.id, requestKey: randomUUID() });
        const applicationId = record.id as string;
        const startedDaysAgo = Math.max(1, Math.min(lead.createdDaysAgo, int(rng, 10, 45)));

        // Raw (c): checklist documents without a real file (as the document smoke does).
        const states = documentStates(target, program.checklist, rng);
        for (const [itemIndex, item] of program.checklist.entries()) {
            const state = states[itemIndex];
            if (state === "MISSING") continue;
            await sql(`insert into "ApplicationDocument" (id, "tenantId", "applicationId", "checklistItemId", name, "uploadStatus", "fileStoragePath", "verificationStatus", "reviewerId", "verifiedAt", "rejectionReason", "createdAt", "updatedAt")
                       values ($1, $2, $3, $4, $5, 'UPLOADED', 'demo/no-file', $6, $7, $8, $9, $10, $10)`,
                [randomUUID(), tenantId, applicationId, item.id, `${item.name}.pdf`, state === "PENDING" ? "PENDING" : state, state === "VERIFIED" ? reviewerId : null, state === "VERIFIED" ? istAt(startedDaysAgo - 3, 12) : null, state === "REJECTED" ? "Scan is blurred; please upload a clearer copy" : null, istAt(startedDaysAgo - 1, 15)]);
        }
        const meets = target === "Offer issued" || target === "Fee paid";
        await saveApplicationEligibility(creator, applicationId, { version: 0, facts: { educationLevel: program.minEducation, percentage: meets ? Math.max(lead.twelfthPercent, 72) : lead.twelfthPercent, entranceExams: lead.entranceExam === "None" ? [] : [lead.entranceExam], examInformationProvided: true, notes: "" } });

        let current = program.stageIds["Application started"];
        const move = async (stageName: string, reason: string) => {
            await transitionApplication(head, applicationId, { expectedStageId: current, stageId: program.stageIds[stageName], reason });
            current = program.stageIds[stageName];
        };
        if (target !== "Application started") await move("Documents submitted", "All documents received from the student");
        if (meets) { await move("Under review", "Documents verified"); await move("Offer issued", "Eligibility met; offer letter issued"); }
        if (target === "Fee paid") await move("Fee paid", "First-semester fee received");

        // Raw (a): spread the application's history over its weeks.
        await sql(`update "Application" set "createdAt" = $1, "updatedAt" = $1 where id = $2`, [istAt(startedDaysAgo, 11, index % 60), applicationId]);
        const history = await sql<{ id: string }>(`select id from "ApplicationStageHistory" where "applicationId" = $1 order by "changedAt", id`, [applicationId]);
        for (const [step, row] of history.entries()) await sql(`update "ApplicationStageHistory" set "changedAt" = $1 where id = $2`, [istAt(Math.max(0, startedDaysAgo - step * 4), 12, step * 7), row.id]);
    }
    return candidates.length;
}

const CASE_SUBJECTS: Array<[string, keyof DemoSetup["cases"]["types"]]> = [
    ["Fee receipt not received after payment", "Fee & refunds"], ["Refund of application fee", "Fee & refunds"], ["Aadhaar copy rejected; how to re-upload?", "Documents"],
    ["Offer letter has a spelling mistake in the name", "Documents"], ["Hostel room allocation for first year", "Hostel & transport"], ["Bus route from Whitefield to campus", "Hostel & transport"],
    ["Status of merit scholarship application", "Scholarship query"], ["Can I switch from BBA to B.Com (Hons)?", "General Inquiry"],
];

export async function seedCases(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], count: number, rng: Rng): Promise<number> {
    const head = people.head.actor;
    const advanced = leads.filter((lead) => ["COUNSELLED", "QUALIFIED", "APPLICATION_STARTED", "CONVERTED"].includes(lead.statusKey));
    const { statuses, priorities, types, queueId } = setup.cases;
    for (const [index, state] of casePlan(count).entries()) {
        const lead = advanced[index % advanced.length];
        const opportunity = opportunities.find((candidate) => candidate.leadId === lead.id);
        const [subject, type] = CASE_SUBJECTS[index % CASE_SUBJECTS.length];
        const priority = state === "breached" ? pick(rng, ["High", "Urgent"] as const) : pick(rng, ["Low", "Medium", "Medium", "High"] as const);
        // P5 fills the requester (name, email, phone) from the lead.
        const created: any = await createCaseForTenant(head, { subject, description: `${subject}. Raised by ${lead.name.split(" ")[0]} over the phone.`, typeId: types[type], priorityId: priorities[priority], queueId, relatedLeadId: lead.id, relatedOpportunityId: opportunity?.id ?? null });
        const ageHours = state === "breached" ? int(rng, 30, 72) : state === "at-risk" ? int(rng, 1, 2) : int(rng, 8, 120);
        const createdAt = new Date(Date.now() - ageHours * 3_600_000);
        const responseMinutes = priority === "Urgent" ? 30 : 60;
        const resolutionMinutes = priority === "Urgent" ? 240 : 1440;
        const due = (minutes: number) => new Date(createdAt.getTime() + minutes * 60_000).toISOString();
        if (state === "in-progress" || state === "resolved") {
            await addCommentToCase(head, created.id, { body: "Thanks for writing in. We are checking with the accounts team and will update you shortly.", isInternal: false });
            await addCommentToCase(head, created.id, { body: "Accounts confirmed the payment on the gateway report.", isInternal: true });
            await updateCaseForTenant(head, created.id, { statusId: state === "resolved" ? statuses.Resolved : statuses["In Progress"], resolutionNotes: state === "resolved" ? "Receipt re-sent and confirmed with the student." : null });
        }
        // Raw (a): SLA timeline for this case's state; resolved cases drop requester contacts (no survey email).
        await sql(`update "Case" set "createdAt" = $1, "updatedAt" = $1, "firstResponseDueAt" = $2, "resolutionDueAt" = $3,
                   "firstRespondedAt" = case when $4 then $5::timestamptz else null end,
                   "resolvedAt" = case when $6 then $7::timestamptz else null end, "closedAt" = case when $6 then $7::timestamptz else null end,
                   "requesterEmail" = case when $6 then null else "requesterEmail" end, "requesterPhone" = case when $6 then null else "requesterPhone" end
                   where id = $8`,
            [createdAt.toISOString(), due(responseMinutes), due(resolutionMinutes), state === "in-progress" || state === "resolved", due(responseMinutes / 2), state === "resolved", due(resolutionMinutes / 2), created.id]);
        await sql(`update "CaseComment" set "createdAt" = $1 where "caseId" = $2`, [due(responseMinutes / 2), created.id]);
    }
    return count;
}

const ARTICLES: Array<[string, string, string]> = [
    ["Admissions", "How to apply: step by step", "1. Register on the portal.\n2. Choose your program and intake.\n3. Upload your Class 12 marksheet, ID proof and photo.\n4. Pay the application fee of ₹1,500.\n\nYou will hear from your counsellor within two working days."],
    ["Admissions", "Eligibility for MBA programs", "A bachelor's degree with at least 50% marks, and a CAT, MAT or CMAT score. Final-year students may apply provisionally."],
    ["Fees & scholarships", "Fee instalment plans", "Tuition can be paid in two instalments per year. Education-loan letters are issued within 3 working days of the offer."],
    ["Fees & scholarships", "Merit scholarship rules", "Students with 90% or more in Class 12 receive a 25% tuition waiver for the first year, renewed on a CGPA of 8 or more."],
    ["Documents", "Accepted documents and formats", "PDF, PNG or JPEG up to 5 MB. Aadhaar or passport as ID proof. Scans must be clear and in colour."],
    ["Documents", "Why was my document rejected?", "The most common reasons are blurred scans, cropped edges and name mismatches. Upload a clear copy from the application page."],
];
export async function seedKnowledgeBase(people: DemoPeople): Promise<number> {
    const admin = people.admin.actor;
    const categories: Record<string, string> = {};
    for (const [order, name] of ["Admissions", "Fees & scholarships", "Documents"].entries()) categories[name] = (await createKnowledgeBaseCategoryForTenant(admin, { name, order })).id;
    for (const [category, title, body] of ARTICLES) await createKnowledgeBaseArticleVersion(admin, { title, body, categoryId: categories[category], visibility: category === "Documents" ? "EXTERNAL" : "INTERNAL" });
    return ARTICLES.length;
}
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-service.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint.

---

### Task D10: Partner commissions, payouts and an invoice; gamification  (scripts/demo/partners.ts)

**Why:** the partner portal and the payouts screens need a partner who earned commission, a past payout cycle that was approved, invoiced (a real PDF) and paid, and a current cycle in draft. The leaderboard and badges need points over the last weeks.

**Facts used:**
- Commission and payout ids point at the partner **user** (`CommissionRule.partnerId`, `CommissionLedger.partnerId`, `Payout.partnerId`); attribution is "the opportunity's owner is the partner user".
- `createCommissionRuleForTenant` and `writeCommissionLedgerEntry` (which accepts `createdAt`) live in `src/lib/server/commission.ts:56`, `:219`.
- `upsertPartnerPayoutSettingsForTenant` (`src/lib/server/payouts.ts:65`) must run first.
- `generateNextPayoutCycle` (`:237`) always starts now, so the **past** cycle is inserted with the same columns it uses (`:258-264`, raw reason g).
- Then `computePayoutsForCycle` (`:276`), `approvePayout` (`:638`), `generatePartnerInvoiceForPayout` (`src/lib/server/partner-invoices.ts:163`, which needs the payout APPROVED and the settings' company name and state, and writes the PDF) and `markPayoutPaid` (`:871`, which needs the issued invoice).
- Gamification: `upsertGamificationSettingsForTenant`, `createGamificationRuleForTenant` (`src/lib/server/gamification.ts:117`, `:211`), `createBadgeForTenant`, `evaluateBadgesForEvent` (`src/lib/server/badges.ts:41`, `:152`).
- Points are inserted with past dates using the exact columns of `writeGamificationPointsLedgerEntry` (`gamification.ts:328-360`). The ledger is append-only, so dates must be right at insert (raw reason f).
- `getLeaderboard` sums the ledger by user over the requested dates (`src/lib/server/leaderboard.ts:18`).

**Files:** Create `scripts/demo/partners.ts`; test `tests/demo-partners.test.ts`.

**Interfaces (produced):**
```ts
export const COMMISSION_PERCENT = 8;
export type LedgerPlanItem = { opportunityId: string; baseAmount: number; commission: number; daysAgo: number };
export function partnerLedgerPlan(won: Array<{ id: string; amountInr: number; closedDaysAgo: number | null }>): LedgerPlanItem[]; // at least one in the past cycle (31–59 days ago), the rest in the current one (0–29)
export function pointsFor(systemKey: string | null): { points: number; triggerEvent: string };
export async function seedPartnersAndPayouts(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], target: number): Promise<{ partnerOpportunities: number; ledgerEntries: number; payouts: number; invoices: number }>;
export async function seedGamification(people: DemoPeople): Promise<{ ledgerEntries: number; badges: number }>;
```

- [ ] **Step 1: failing test.** `tests/demo-partners.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { COMMISSION_PERCENT, partnerLedgerPlan, pointsFor } from "../scripts/demo/partners";

describe("demo partner commissions", () => {
  const won = [
    { id: "o1", amountInr: 1_250_000, closedDaysAgo: 5 },
    { id: "o2", amountInr: 600_000, closedDaysAgo: 12 },
    { id: "o3", amountInr: 450_000, closedDaysAgo: 2 },
  ];
  it("8% of the fee, at least one entry in the past cycle", () => {
    const plan = partnerLedgerPlan(won);
    expect(plan[0]).toEqual({ opportunityId: "o1", baseAmount: 1_250_000, commission: 1_250_000 * COMMISSION_PERCENT / 100, daysAgo: expect.any(Number) });
    expect(plan.filter((item) => item.daysAgo >= 31 && item.daysAgo <= 59).length).toBeGreaterThanOrEqual(1);
    expect(plan.filter((item) => item.daysAgo <= 29).length).toBeGreaterThanOrEqual(1);
  });
  it("calls earn 2 points, other activities 5", () => {
    expect(pointsFor("CALL")).toEqual({ points: 2, triggerEvent: "CALL_COMPLETED" });
    expect(pointsFor(null)).toEqual({ points: 5, triggerEvent: "ACTIVITY_CREATED" });
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/partners.ts`:
```ts
import { randomUUID } from "crypto";
import { createCommissionRuleForTenant, writeCommissionLedgerEntry } from "../../src/lib/server/commission";
import { approvePayout, computePayoutsForCycle, generateNextPayoutCycle, markPayoutPaid, upsertPartnerPayoutSettingsForTenant } from "../../src/lib/server/payouts";
import { generatePartnerInvoiceForPayout } from "../../src/lib/server/partner-invoices";
import { createGamificationRuleForTenant, upsertGamificationSettingsForTenant } from "../../src/lib/server/gamification";
import { createBadgeForTenant, evaluateBadgesForEvent } from "../../src/lib/server/badges";
import { UNIVERSITIES } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import { seedOpportunities, type SeededOpportunity } from "./opportunities";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export const COMMISSION_PERCENT = 8;
export type LedgerPlanItem = { opportunityId: string; baseAmount: number; commission: number; daysAgo: number };
export function partnerLedgerPlan(won: Array<{ id: string; amountInr: number; closedDaysAgo: number | null }>): LedgerPlanItem[] {
    return won.map((opportunity, index) => ({
        opportunityId: opportunity.id,
        baseAmount: opportunity.amountInr,
        commission: Math.round(opportunity.amountInr * COMMISSION_PERCENT) / 100,
        // First half earned in the past cycle (31–59 days ago), the rest in the current one.
        daysAgo: index < Math.max(1, Math.floor(won.length / 2)) ? 35 + (index % 20) : Math.min(29, opportunity.closedDaysAgo ?? 3),
    }));
}
export function pointsFor(systemKey: string | null): { points: number; triggerEvent: string } {
    return systemKey === "CALL" ? { points: 2, triggerEvent: "CALL_COMPLETED" } : { points: 5, triggerEvent: "ACTIVITY_CREATED" };
}

export async function seedPartnersAndPayouts(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], target: number) {
    const admin = people.admin.actor;
    const partnerId = people.partner.userId;
    // Partner-sourced students with a paid fee: reuse D7's, add won ones on partner leads up to `target`.
    let won = opportunities.filter((opportunity) => opportunity.ownerKey === "partner" && opportunity.stageIndex === 5);
    // Partner leads without an opportunity first; a partner lead may get a second one if needed.
    const hasOpportunity = (leadId: string) => opportunities.some((opportunity) => opportunity.leadId === leadId);
    const partnerLeads = leads.map((lead, index) => ({ lead, index })).filter(({ lead }) => lead.ownerKey === "partner")
        .sort((a, b) => Number(hasOpportunity(a.lead.id)) - Number(hasOpportunity(b.lead.id)));
    const wanted = Math.max(1, target) - won.length;
    const extraSpecs = Array.from({ length: Math.max(0, wanted) }, (_, n) => partnerLeads[n % Math.max(1, partnerLeads.length)]).filter((item): item is { lead: SeededLead; index: number } => !!item).map(({ lead, index }, n) => {
        const university = UNIVERSITIES[(n + 2) % UNIVERSITIES.length];
        return { leadIndex: index, universityN: university.n, title: `${university.name} – ${university.flagship} 2026`, stageIndex: 5, amountInr: [1_250_000, 600_000, 1_600_000, 450_000, 300_000, 520_000][n % 6], closeInDays: -(3 + n * 4), createdDaysAgo: Math.min(lead.createdDaysAgo, 50) };
    });
    if (extraSpecs.length) won = won.concat(await seedOpportunities(people, setup, leads, extraSpecs));

    const rule: any = await createCommissionRuleForTenant(admin, { name: `EduBridge ${COMMISSION_PERCENT}% on fee paid`, ruleType: "PERCENTAGE", value: COMMISSION_PERCENT, partnerId, priority: 1, isActive: true } as any);
    const plan = partnerLedgerPlan(won);
    for (const item of plan) {
        await writeCommissionLedgerEntry(admin, { partnerId, entryType: "EARNED", commissionAmount: item.commission, opportunityId: item.opportunityId, commissionRuleId: rule.id, baseAmount: item.baseAmount, triggerEvent: "STAGE_CHANGED", calculationSnapshot: { percent: COMMISSION_PERCENT }, createdAt: istAt(item.daysAgo, 13) } as any);
    }

    await upsertPartnerPayoutSettingsForTenant(admin, {
        cycleFrequency: "MONTHLY", cycleAnchorDay: 1, defaultHsnSacCode: "998599",
        companyLegalName: "Unnati Demo University", companyGstin: "29AAACU1234B1Z2", companyAddress: "Electronic City Phase 1, Bengaluru 560100", companyState: "Karnataka",
        gstRatePercent: 18, minimumPayoutAmount: 1000, approvalMode: "MANUAL", requireInvoiceBeforePayment: true, allowPartnerSelfInvoice: true,
    } as any);
    // Raw (g): the previous cycle, 60 to 30 days ago (generateNextPayoutCycle only starts "now").
    const start = istAt(60, 0), end = istAt(30, 0);
    const label = new Date(start).toLocaleString("en-IN", { month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
    const [past] = await sql<{ id: string }>(`insert into "PayoutCycle" (id, "tenantId", "cycleLabel", "startDate", "endDate", status, "generatedAt", "createdBy", "createdAt") values ($1, $2, $3, $4, $5, 'OPEN', $5, $6, $5) returning id`, [randomUUID(), admin.tenantId, label, start, end, admin.id]);
    await computePayoutsForCycle(admin, past.id);
    let invoices = 0;
    for (const payout of await sql<{ id: string }>(`select id from "Payout" where "payoutCycleId" = $1`, [past.id])) {
        await approvePayout(admin, payout.id);
        await generatePartnerInvoiceForPayout(admin, payout.id);
        await markPayoutPaid(admin, payout.id, `UTR${String(Date.now()).slice(-10)}`);
        invoices++;
    }
    await sql(`update "PayoutCycle" set status = 'CLOSED' where id = $1`, [past.id]);
    const current: any = await generateNextPayoutCycle(admin);
    await computePayoutsForCycle(admin, current.id);
    const payouts = Number((await sql(`select count(*)::int as n from "Payout" where "tenantId" = $1`, [admin.tenantId]))[0].n);
    return { partnerOpportunities: won.length, ledgerEntries: plan.length, payouts, invoices };
}

export async function seedGamification(people: DemoPeople) {
    const admin = people.admin.actor;
    await upsertGamificationSettingsForTenant(admin, {
        participantConfig: { mode: "ALL" },
        redemptionCatalog: [
            { key: "amazon-voucher-500", name: "Amazon voucher ₹500", pointsCost: 500, rewardType: "THIRD_PARTY_REWARD", monetaryAmount: 500, thirdPartyProvider: "Amazon", isActive: true },
            { key: "extra-day-off", name: "Extra day off", pointsCost: 1500, rewardType: "INTERNAL_PERK", isActive: true },
        ],
    } as any);
    const rules: Record<string, string> = {};
    for (const [name, triggerEventType, pointsAwarded] of [["Call logged", "CALL_COMPLETED", 2], ["Counselling or visit logged", "ACTIVITY_CREATED", 5], ["Fee paid", "STAGE_CHANGED", 25]] as const) {
        rules[triggerEventType] = (await createGamificationRuleForTenant(admin, { name, triggerEventType, pointsAwarded, audienceScope: "ALL", isActive: true } as any)).id;
    }
    // Raw (f): points earned over the last 30 days (append-only ledger; the writer stamps now()).
    const touches = await sql<{ id: string; createdBy: string; createdAt: string; systemKey: string | null }>(
        `select a.id, a."createdBy", a."createdAt", t."systemKey" from "Activity" a join "ActivityType" t on t.id = a."typeId"
         where a."tenantId" = $1 and a."createdAt" > now() - interval '30 days' and a."createdBy" = any($2::text[])`,
        [admin.tenantId, [people.priya.userId, people.arjun.userId, people.senior.userId, people.head.userId]]);
    const wins = await sql<{ id: string; ownerId: string; closedAt: string }>(`select o.id, o."ownerId", o."closedAt" from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where o."tenantId" = $1 and s."isWon" and o."closedAt" > now() - interval '30 days'`, [admin.tenantId]);
    const rows = [
        ...touches.map((touch) => ({ userId: touch.createdBy, ...pointsFor(touch.systemKey), sourceEntityType: "ACTIVITY", sourceEntityId: touch.id, createdAt: touch.createdAt })),
        ...wins.map((win) => ({ userId: win.ownerId, points: 25, triggerEvent: "STAGE_CHANGED", sourceEntityType: "OPPORTUNITY", sourceEntityId: win.id, createdAt: win.closedAt })),
    ];
    for (const row of rows) {
        await sql(`insert into "GamificationPointsLedger" (id, "tenantId", "userId", "gamificationRuleId", points, "entryType", "sourceEntityType", "sourceEntityId", "triggerEvent", "redemptionId", "createdBy", "createdAt") values ($1, $2, $3, $4, $5, 'EARNED', $6, $7, $8, null, $9, $10)`,
            [randomUUID(), admin.tenantId, row.userId, rules[row.triggerEvent] ?? null, row.points, row.sourceEntityType, row.sourceEntityId, row.triggerEvent, admin.id, row.createdAt]);
    }
    await createBadgeForTenant(admin, { name: "Call champion", description: "25 calls logged", criteriaRules: { eventType: "CALL_COMPLETED", threshold: 25 }, iconEmoji: "📞", audienceScope: "ALL" } as any);
    await createBadgeForTenant(admin, { name: "Counselling star", description: "10 counselling sessions or visits", criteriaRules: { eventType: "ACTIVITY_CREATED", threshold: 10 }, iconEmoji: "🎓", audienceScope: "ALL" } as any);
    await createBadgeForTenant(admin, { name: "Closer", description: "3 students paid their fee", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 3 }, iconEmoji: "🏆", audienceScope: "ALL" } as any);
    for (const key of ["priya", "arjun", "senior", "head", "partner"] as const) {
        for (const eventType of ["CALL_COMPLETED", "ACTIVITY_CREATED", "STAGE_CHANGED"]) await evaluateBadgesForEvent(admin, people[key].userId, key === "partner", eventType);
    }
    const badges = Number((await sql(`select count(*)::int as n from "UserBadge" where "tenantId" = $1`, [admin.tenantId]))[0].n);
    return { ledgerEntries: rows.length, badges };
}
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-partners.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint. If `computePayoutsForCycle` creates no payout for the past cycle (the cycle window is `[start, end)` on ledger `createdAt`), check the plan's first entry is 35 days ago, inside 30–60.

---

### Task D11: Marketing, journey, automations, forms, reports, dashboards, views, lists, distribution and scoring  (scripts/demo/growth.ts)

**Why:** every built module should open onto something real, but nothing may leave the building. This runs **after** all records exist, so creating automations and assignment rules can't act on the seed's own records.

**Facts used (functions and safety):**
- Templates: `upsertCommunicationTemplateForTenant` (`src/lib/server/communications.ts:423`).
- Campaigns: `upsertMarketingCampaignForTenant` always creates a DRAFT; `updateMarketingCampaignStatusForTenant` changes status without sending (`src/lib/server/marketing-communications.ts:176`, `:330`).
  - Only `launchMarketingCampaignForTenant` and the test-send queue messages, so they are never called.
  - The finished campaign's history is inserted with the exact columns of the outbox (`communications.ts:877-882`), recipient (`marketing-communications.ts:524-526`) and delivery-event (`communications.ts:1193-1195`) writers, as SENT/FAILED/SUPPRESSED rows the worker ignores, with at most one event per message (raw reason d).
- Journey: `createJourneyForTenant` (`src/lib/server/marketing-journeys.ts:78`) creates a DRAFT journey and a hidden, inactive automation. Its steps are saved with `updateAutomationForTenant` (`src/lib/repositories/automations-postgres.ts:1370`) and it is **not** published or activated.
- Automations: `createAutomationForTenant` (`automations-postgres.ts:1249`) with `asDraft: true` is off; without it, it is live. The one live automation has only a `create_task` step, triggered by `LEAD_CREATED` from Walk-in, so it can't send anything.
- Forms: `createFormForTenant`/`updateFormForTenant` (`src/lib/repositories/forms-postgres.ts:271`, `:325`). Submissions are inserted for existing leads (raw reason e), because `submitPublicForm` would create leads and fire automations.
- Reports, dashboards, views and lists:
  - `createCustomReportForTenant`, `createDashboardWidgetForTenant` (`src/lib/repositories/reports-dashboards-postgres.ts:224`, `:90`);
  - `seedDashboardPresetForTenant` (`src/lib/server/crm.ts:746`);
  - `createSavedViewForTenant` (`src/lib/repositories/views-postgres.ts:400`);
  - `createLeadListForTenant` (`src/lib/repositories/lead-lists-postgres.ts:93`).
- No `ReportSchedule` is created, because the schedule worker emails recipients.
- Distribution: `createAssignmentRuleForTenant` (`src/lib/server/admin-modules.ts:371`) creates **active** rules, so leads created live in the demo are assigned round-robin.
- Scoring: `createLeadScoringRuleForTenant` and `recomputeLeadScoresForTenant` (`admin-modules.ts:545`, `:592`). Rules match raw Lead columns only (name, email, phone, company, status, source). No `ScoringSettings` row is created, so model scores stay off.

**Files:** Create `scripts/demo/growth.ts`; test `tests/demo-growth.test.ts`.

**Interfaces (produced):**
```ts
export const SAFE_LIVE_STEP_TYPES: ReadonlySet<string>;   // trigger, create_task, notify_user, update_field
export type DemoAutomation = { name: string; live: boolean; trigger: { type: string; conditions?: unknown[] }; steps: Array<{ type: string; [key: string]: unknown }> };
export const DEMO_AUTOMATIONS: readonly DemoAutomation[];
export function automationWorkflow(automation: DemoAutomation): { nodes: unknown[]; edges: unknown[] };
export type RecipientOutcome = { status: "SENT" | "FAILED" | "SUPPRESSED"; event: "OPENED" | "CLICKED" | null };
export function campaignHistoryPlan(count: number, rng: Rng): RecipientOutcome[];
export async function seedGrowth(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], formSubmissions: number, rng: Rng): Promise<{ campaigns: number; automations: number; forms: number; submissions: number; reports: number; widgets: number; views: number; lists: number; rules: number; scoringRules: number }>;
```

- [ ] **Step 1: failing test.** `tests/demo-growth.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { automationWorkflow, campaignHistoryPlan, DEMO_AUTOMATIONS, SAFE_LIVE_STEP_TYPES } from "../scripts/demo/growth";
import { makeRng } from "../scripts/demo/data";

describe("demo growth content is safe", () => {
  it("a live automation can only create tasks, notify or update fields", () => {
    const live = DEMO_AUTOMATIONS.filter((automation) => automation.live);
    expect(live.length).toBe(1);
    for (const automation of live) expect(automation.steps.every((step) => SAFE_LIVE_STEP_TYPES.has(step.type))).toBe(true);
    expect(DEMO_AUTOMATIONS.some((automation) => !automation.live && automation.steps.some((step) => step.type === "send_email"))).toBe(true);
  });
  it("workflows are a trigger followed by the steps, chained in order", () => {
    const workflow = automationWorkflow(DEMO_AUTOMATIONS[0]) as any;
    expect(workflow.nodes[0].data.type).toBe("trigger");
    expect(workflow.edges).toHaveLength(workflow.nodes.length - 1);
    expect(workflow.edges.every((edge: any, index: number) => edge.source === workflow.nodes[index].id && edge.target === workflow.nodes[index + 1].id)).toBe(true);
  });
  it("campaign history: mostly sent, at most one event per message, events only on sent", () => {
    const plan = campaignHistoryPlan(200, makeRng(3));
    expect(plan.filter((item) => item.status === "SENT").length).toBeGreaterThan(170);
    expect(plan.every((item) => item.status === "SENT" || item.event === null)).toBe(true);
    expect(plan.some((item) => item.event === "OPENED") && plan.some((item) => item.event === "CLICKED")).toBe(true);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.** `scripts/demo/growth.ts`:
```ts
import { randomUUID } from "crypto";
import { upsertCommunicationTemplateForTenant } from "../../src/lib/server/communications";
import { updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant } from "../../src/lib/server/marketing-communications";
import { createJourneyForTenant } from "../../src/lib/server/marketing-journeys";
import { createAutomationForTenant, updateAutomationForTenant } from "../../src/lib/repositories/automations-postgres";
import { createFormForTenant, updateFormForTenant } from "../../src/lib/repositories/forms-postgres";
import { createCustomReportForTenant, createDashboardWidgetForTenant } from "../../src/lib/repositories/reports-dashboards-postgres";
import { seedDashboardPresetForTenant } from "../../src/lib/server/crm";
import { createSavedViewForTenant } from "../../src/lib/repositories/views-postgres";
import { createLeadListForTenant } from "../../src/lib/repositories/lead-lists-postgres";
import { createAssignmentRuleForTenant, createLeadScoringRuleForTenant, recomputeLeadScoresForTenant } from "../../src/lib/server/admin-modules";
import { COURSES, int, type Rng } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export const SAFE_LIVE_STEP_TYPES: ReadonlySet<string> = new Set(["trigger", "create_task", "notify_user", "update_field"]);
export type DemoAutomation = { name: string; live: boolean; trigger: { type: string; conditions?: unknown[] }; steps: Array<{ type: string; [key: string]: unknown }> };
export const DEMO_AUTOMATIONS: readonly DemoAutomation[] = [
    { name: "Walk-in: call within the hour", live: true, trigger: { type: "LEAD_CREATED", conditions: [{ field: "source", operator: "equals", value: "Walk-in" }] }, steps: [{ type: "create_task", label: "Create task", title: "Call the walk-in student within the hour", priority: "HIGH" }] },
    { name: "Fee paid: welcome email (draft)", live: false, trigger: { type: "STAGE_CHANGED" }, steps: [{ type: "send_email", label: "Send email", channel: "EMAIL", subject: "Welcome to the 2026 batch!", body: "Hi {{lead.name}}, your seat is confirmed." }] },
    { name: "No answer twice: WhatsApp nudge (draft)", live: false, trigger: { type: "DISPOSITION_SELECTED" }, steps: [{ type: "send_email", label: "Send WhatsApp", channel: "WHATSAPP", body: "Hi {{lead.name}}, we tried calling you about your application. Reply with a good time to call." }] },
    { name: "Lost: ask for feedback (draft)", live: false, trigger: { type: "LEAD_UPDATED", conditions: [{ field: "status", operator: "equals", value: "LOST" }] }, steps: [{ type: "create_task", label: "Create task", title: "Ask why the student chose another college", priority: "LOW" }] },
];
export function automationWorkflow(automation: DemoAutomation) {
    const nodes = [{ id: "n0", type: "trigger", position: { x: 0, y: 0 }, data: { type: "trigger", label: automation.trigger.type } },
        ...automation.steps.map((step, index) => ({ id: `n${index + 1}`, type: step.type, position: { x: 0, y: (index + 1) * 140 }, data: { ...step } }))];
    const edges = nodes.slice(1).map((node, index) => ({ id: `e${index}`, source: nodes[index].id, target: node.id }));
    return { nodes, edges };
}

export type RecipientOutcome = { status: "SENT" | "FAILED" | "SUPPRESSED"; event: "OPENED" | "CLICKED" | null };
export function campaignHistoryPlan(count: number, rng: Rng): RecipientOutcome[] {
    return Array.from({ length: count }, () => {
        const roll = rng();
        if (roll < 0.03) return { status: "FAILED" as const, event: null };
        if (roll < 0.06) return { status: "SUPPRESSED" as const, event: null };
        const engagement = rng();
        return { status: "SENT" as const, event: engagement < 0.15 ? "CLICKED" as const : engagement < 0.48 ? "OPENED" as const : null };
    });
}

async function finishedCampaignHistory(tenantId: string, campaignId: string, templateId: string, recipients: SeededLead[], createdBy: string, rng: Rng) {
    // Raw (d): what a finished send leaves behind, as rows the worker ignores (never QUEUED/SENDING).
    const sentAt = istAt(12, 10, 0);
    for (const [index, outcome] of campaignHistoryPlan(recipients.length, rng).entries()) {
        const lead = recipients[index];
        const outboxId = randomUUID();
        await sql(`insert into "CommunicationOutbox" (id, "tenantId", channel, "templateId", recipient, subject, body, payload, status, attempts, "nextAttemptAt", "sentAt", error, "sourceType", "sourceId", "entityType", "entityId", "createdBy", "createdAt", "updatedAt")
                   values ($1, $2, 'EMAIL', $3, $4, $5, $6, '{}'::jsonb, $7, 1, $8, $9, $10, 'MARKETING_CAMPAIGN', $11, 'LEAD', $12, $13, $8, $8)`,
            [outboxId, tenantId, templateId, lead.email, "Last 30 seats: MBA Aug 2026", "Applications close on 15 July.", outcome.status, sentAt, outcome.status === "SENT" ? sentAt : null, outcome.status === "FAILED" ? "Mailbox unavailable" : null, campaignId, lead.id, createdBy]);
        await sql(`insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "outboxId", metadata, "createdAt", "updatedAt") values ($1, $2, $3, 'LEAD', $4, $5, $6, $7, '{}'::jsonb, $8, $8)`,
            [randomUUID(), tenantId, campaignId, lead.id, lead.email, outcome.status, outboxId, sentAt]);
        if (outcome.event) {
            await sql(`insert into "CommunicationDeliveryEvent" (id, "tenantId", "outboxId", channel, "eventType", "providerMessageId", "providerPayload", "entityType", "entityId", "occurredAt", "createdAt") values ($1, $2, $3, 'EMAIL', $4, null, '{}'::jsonb, 'LEAD', $5, $6, $6)`,
                [randomUUID(), tenantId, outboxId, outcome.event, lead.id, istAt(12 - int(rng, 0, 3), 14, int(rng, 0, 59))]);
        }
    }
}

export async function seedGrowth(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], formSubmissions: number, rng: Rng) {
    const admin = people.admin.actor;
    const tenantId = admin.tenantId;
    const counts = { campaigns: 0, automations: 0, forms: 0, submissions: 0, reports: 0, widgets: 0, views: 0, lists: 0, rules: 0, scoringRules: 0 };

    // Lists (also the campaign and journey audiences).
    const mbaLeads = leads.filter((lead) => lead.course === "MBA");
    const shortlist: any = await createLeadListForTenant(admin, { name: "MBA 2026 shortlist", description: "Students interested in MBA for the Aug 2026 intake", type: "STATIC", leadIds: mbaLeads.map((lead) => lead.id) } as any);
    await createLeadListForTenant(admin, { name: "Walk-ins", description: "Every walk-in enquiry", type: "SMART", filters: [{ field: "source", operator: "equals", value: "Walk-in" }] } as any);
    counts.lists = 2;

    // Campaigns: one finished (history only), one approved, one awaiting approval, one draft drip.
    const template: any = await upsertCommunicationTemplateForTenant(admin, { channel: "EMAIL", name: "MBA last seats", subject: "Last 30 seats: MBA Aug 2026", body: "Hi {{lead.name}}, applications for MBA (Aug 2026) close on 15 July. Book a counselling slot: reply to this email." } as any);
    const finished: any = await upsertMarketingCampaignForTenant(admin, { name: "MBA Aug 2026 – last seats", description: "Reminder to the MBA shortlist", channel: "EMAIL", campaignType: "BROADCAST", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, templateId: template.id, subject: template.subject, body: template.body } as any);
    await sql(`update "MarketingCampaign" set status = 'COMPLETED', "approvedBy" = $1, "approvedAt" = $2, "launchState" = '{"done": true}'::jsonb, "createdAt" = $3, "updatedAt" = $2 where id = $4 and "tenantId" = $5`, [admin.id, istAt(12, 9), istAt(15, 11), finished.id, tenantId]);
    await finishedCampaignHistory(tenantId, finished.id, template.id, mbaLeads.slice(0, 200), admin.id, rng);
    const webinar: any = await upsertMarketingCampaignForTenant(admin, { name: "Scholarship webinar invite", channel: "WHATSAPP", campaignType: "BROADCAST", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, body: "Join our scholarship webinar this Saturday at 11 am. Reply YES to get the link." } as any);
    await updateMarketingCampaignStatusForTenant(admin, webinar.id, "PENDING_APPROVAL");
    await updateMarketingCampaignStatusForTenant(admin, webinar.id, "APPROVED");
    const nudge: any = await upsertMarketingCampaignForTenant(admin, { name: "Document checklist nudge", channel: "SMS", campaignType: "BROADCAST", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, body: "Unnati: please upload your Class 12 marksheet to complete your application." } as any);
    await updateMarketingCampaignStatusForTenant(admin, nudge.id, "PENDING_APPROVAL");
    await upsertMarketingCampaignForTenant(admin, { name: "New enquiry welcome series", channel: "EMAIL", campaignType: "DRIP", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, steps: [
        { stepOrder: 1, delayMinutes: 0, channel: "EMAIL", subject: "Thanks for your enquiry", body: "Here is our program guide." },
        { stepOrder: 2, delayMinutes: 2 * 24 * 60, channel: "EMAIL", subject: "Meet your counsellor", body: "Book a free counselling session." },
    ] } as any);
    counts.campaigns = 4;

    // Journey: draft only (an active journey would enrol and send on the worker's next tick).
    const journey: any = await createJourneyForTenant(admin, { name: "Enquiry nurture – MBA 2026", description: "Brochure, counselling invite, then a scholarship reminder", targetModule: "LEAD", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, continuousEnrollment: false } as any);
    await updateAutomationForTenant(admin, journey.automationId, { workflow: automationWorkflow({ name: "journey", live: false, trigger: { type: "MANUAL" }, steps: [
        { type: "send_email", label: "Send brochure", channel: "EMAIL", subject: "Your MBA brochure", body: "Hi {{lead.name}}, here is the MBA brochure." },
        { type: "wait", label: "Wait 2 days", delayMinutes: 2880 },
        { type: "send_email", label: "Counselling invite", channel: "EMAIL", subject: "Book a counselling session", body: "Pick a slot that suits you." },
    ] }) });

    // Automations: created after all records; drafts, plus one safe live one.
    for (const automation of DEMO_AUTOMATIONS) {
        await createAutomationForTenant(admin, { name: automation.name, trigger: automation.trigger, workflow: automationWorkflow(automation), ...(automation.live ? { isActive: true } : { asDraft: true }) });
        counts.automations++;
    }

    // Form + submissions from website leads (raw e).
    const form: any = await createFormForTenant(admin, { name: "Website enquiry", description: "Enquiry form on the admissions website" });
    const fields = [
        { id: "f-name", type: "text", label: "Full name", required: true, sourceModule: "lead", mapping: "name" },
        { id: "f-email", type: "email", label: "Email", required: true, sourceModule: "lead", mapping: "email" },
        { id: "f-phone", type: "phone", label: "Mobile", required: true, sourceModule: "lead", mapping: "phone" },
        { id: "f-course", type: "select", label: "Course of interest", required: true, options: [...COURSES], sourceModule: "lead", mapping: "lead.course_interest" },
        { id: "f-city", type: "text", label: "City", required: false, sourceModule: "lead", mapping: "lead.city" },
    ];
    await updateFormForTenant(admin, form.id, { fields, config: { fields, submitButtonText: "Send enquiry", successMessage: "Thank you! A counsellor will call you within a day.", duplicateAction: "UPDATE" } });
    counts.forms = 1;
    const webLeads = leads.filter((lead) => lead.source === "Website").slice(0, formSubmissions);
    for (const lead of webLeads) {
        await sql(`insert into "FormSubmission" (id, "tenantId", "formId", "leadId", data, "utmParams", status, "createdAt") values ($1, $2, $3, $4, $5, $6, 'PROCESSED', $7)`,
            [randomUUID(), tenantId, form.id, lead.id, JSON.stringify({ name: lead.name, email: lead.email, phone: lead.phone, course_interest: lead.course, city: lead.city }), JSON.stringify({ utm_source: "google", utm_medium: "cpc", utm_campaign: "admissions-2026" }), lead.createdAt]);
        counts.submissions++;
    }

    // Reports, dashboards, views.
    const leadReport = { name: "Enquiries by source and course", module: "LEAD", chartType: "TABLE", config: { queryDefinition: { root: "lead", savedViewId: null, fields: [{ object: "lead", field: "name" }, { object: "lead", field: "source" }, { object: "lead", field: "status" }, { object: "lead", field: "createdAt" }], filters: [], orderBy: { object: "lead", field: "createdAt", direction: "desc" }, limit: 500 } } };
    const pipelineReport = { name: "Open pipeline by university", module: "OPPORTUNITY", chartType: "TABLE", config: { queryDefinition: { root: "opportunity", savedViewId: null, fields: [{ object: "opportunity", field: "title" }, { object: "opportunity", field: "amount" }, { object: "opportunity", field: "expectedCloseDate" }], filters: [], orderBy: { object: "opportunity", field: "amount", direction: "desc" }, limit: 500 } } };
    for (const report of [leadReport, pipelineReport]) { await createCustomReportForTenant(admin, report as any); counts.reports++; }
    for (const [key, persona] of [["admin", "admin"], ["head", "manager"], ["senior", "rep"], ["priya", "rep"], ["arjun", "rep"], ["partner", "partner"]] as const) await seedDashboardPresetForTenant(people[key].actor, persona);
    for (const widget of [
        { title: "Enquiries by source", type: "BAR", config: { module: "LEADS", groupBy: "source" } },
        { title: "Admissions funnel", type: "FUNNEL", config: { module: "OPPORTUNITIES" } },
        { title: "New enquiries (7 days)", type: "TREND", config: { module: "LEADS" } },
    ]) { await createDashboardWidgetForTenant(people.head.actor, { ...widget, visibility: "TENANT" } as any); counts.widgets++; }
    const condition = (field: string, operator: string, value: unknown) => ({ id: randomUUID(), field, operator, value });
    for (const view of [
        { name: "Ready to apply", module: "LEADS", filters: { logic: "AND", conditions: [condition("status", "in", ["QUALIFIED", "COUNSELLED"])] } },
        { name: "Partner leads", module: "LEADS", filters: { logic: "AND", conditions: [condition("source", "equals", "Partner")] } },
        { name: "Applications in progress", module: "LEADS", filters: { logic: "AND", conditions: [condition("status", "equals", "APPLICATION_STARTED")] } },
    ]) { await createSavedViewForTenant(admin, { ...view, scope: "SHARED" } as any); counts.views++; }

    // Distribution: active from now on, for leads created during the demo.
    const pool = [people.priya.userId, people.arjun.userId, people.senior.userId];
    await createAssignmentRuleForTenant(admin, { name: "Website & lead ads → counsellors", entityType: "LEAD", priority: 1, isActive: true, type: "ROUND_ROBIN", config: { userPool: pool, conditions: [{ field: "source", operator: "in", value: ["Website", "Meta lead ads", "Google Ads", "Shiksha", "CollegeDunia"] }] } });
    await createAssignmentRuleForTenant(admin, { name: "Walk-ins and referrals → Sneha", entityType: "LEAD", priority: 2, isActive: true, type: "ROUND_ROBIN", config: { userPool: [people.senior.userId], conditions: [{ field: "source", operator: "in", value: ["Walk-in", "Referral"] }] } });
    await createAssignmentRuleForTenant(admin, { name: "Everything else", entityType: "LEAD", priority: 9, isActive: true, isDefault: true, type: "ROUND_ROBIN", config: { userPool: pool, conditions: [] } });
    counts.rules = 3;

    // Rule-based scores (model scores stay off: no ScoringSettings row).
    for (const rule of [
        { name: "Walk-in", fieldKey: "source", operator: "EQUALS", value: "Walk-in", scoreChange: 25 },
        { name: "Referral", fieldKey: "source", operator: "EQUALS", value: "Referral", scoreChange: 20 },
        { name: "Has a phone", fieldKey: "phone", operator: "IS_SET", scoreChange: 10 },
        { name: "Has an email", fieldKey: "email", operator: "IS_SET", scoreChange: 5 },
        { name: "Qualified", fieldKey: "status", operator: "EQUALS", value: "QUALIFIED", scoreChange: 20 },
        { name: "Application started", fieldKey: "status", operator: "EQUALS", value: "APPLICATION_STARTED", scoreChange: 30 },
        { name: "Not interested", fieldKey: "status", operator: "EQUALS", value: "LOST", scoreChange: -40 },
    ]) { await createLeadScoringRuleForTenant(admin, { ...rule, isActive: true }); counts.scoringRules++; }
    await recomputeLeadScoresForTenant(admin);
    return counts;
}
```
  If `upsertMarketingCampaignForTenant` validates that EMAIL campaigns have a sender or provider before saving, add `senderIdentityId: null` explicitly; never create a `CommunicationProviderConfig` to satisfy it. Also make sure no `MarketingCampaign` row is left with `status = 'RUNNING'`; after this function, D12's safety audit checks that.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-growth.test.ts`.
- [ ] **Step 5: Verify.** tsc, lint.

---

### Task D12: The runner, npm scripts, safety audit and credentials  (scripts/demo/build.ts, scripts/demo-workspace.ts)

**Why:** one command, `npm run demo:seed`, builds the workspace; `npm run demo:reset` rebuilds it. It must refuse what's unsafe, check the password before anything is written, finish with a **safety audit** (nothing in the workspace that the worker could send) and print every sign-in.

**Files:**
- Create `scripts/demo/build.ts` (the whole build, reused by the smoke), `scripts/demo-workspace.ts` (command line)
- Modify `package.json` `scripts` (after `"db:seed:local"`): `"demo:seed": "tsx scripts/demo-workspace.ts"`, `"demo:reset": "tsx scripts/demo-workspace.ts --reset"`. This edits only the scripts block, adds no dependency and needs no lockfile change (`tsx` is already used by `"worker"`).
- Modify `scripts/seed-demo-test-data.js:1` (superseded note)
- Test: create `tests/demo-build.test.ts`

**Interfaces (produced):**
```ts
// scripts/demo/build.ts
export type SafetyCounts = { providers: number; pendingOutbox: number; activeSchedules: number; runningCampaigns: number; activeJourneys: number; webhooks: number; pendingAutomationJobs: number; voiceBots: number; voiceBotModuleOn: boolean };
export function safetyViolations(counts: SafetyCounts): string[];
export function formatCredentials(workspace: DemoWorkspace, people: Array<{ label: string; email: string; name: string }>, password: string, appUrl: string): string;
export async function auditDemoSafety(tenantId: string): Promise<SafetyCounts>;
export type DemoBuildResult = { people: DemoPeople; counts: Record<string, number> };
export async function buildDemoWorkspace(workspace: DemoWorkspace, args: DemoArgs, password: string, directUrl: string, log: (line: string) => void): Promise<DemoBuildResult>;
```

- [ ] **Step 1: failing test.** `tests/demo-build.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { formatCredentials, safetyViolations } from "../scripts/demo/build";
import { DEMO_WORKSPACE } from "../scripts/demo/config";

const clean = { providers: 0, pendingOutbox: 0, activeSchedules: 0, runningCampaigns: 0, activeJourneys: 0, webhooks: 0, pendingAutomationJobs: 0, voiceBots: 0, voiceBotModuleOn: false };

describe("demo build", () => {
  it("a clean workspace has no safety violations", () => {
    expect(safetyViolations(clean)).toEqual([]);
  });
  it("names everything the worker could send", () => {
    expect(safetyViolations({ ...clean, providers: 1, pendingOutbox: 3, runningCampaigns: 1, voiceBotModuleOn: true })).toEqual([
      "1 message provider(s) configured",
      "3 queued message(s) in the outbox",
      "1 running campaign(s)",
      "the Voice bots module is on",
    ]);
  });
  it("prints every sign-in with the one password", () => {
    const text = formatCredentials(DEMO_WORKSPACE, [{ label: "Admin (Admin & Settings Full)", email: "admin@unnati-demo.example", name: "Ananya Iyer" }], "Unnati-Demo#2026", "https://crm.example");
    expect(text).toContain("Unnati Demo University is ready (workspace 7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f)");
    expect(text).toContain("https://crm.example/login");
    expect(text).toContain("password: Unnati-Demo#2026");
    expect(text).toMatch(/Admin \(Admin & Settings Full\)\s+admin@unnati-demo\.example\s+Ananya Iyer/);
  });
});
```
- [ ] **Step 2: run, expected failure.** module not found.
- [ ] **Step 3: implementation.**
  1. `scripts/demo/build.ts`:
```ts
import { DEMO_SIZES, type DemoArgs, type DemoWorkspace } from "./config";
import { generateLeads, generateOpportunities, makeRng } from "./data";
import { sql } from "./db";
import { createDemoWorkspace, type DemoPeople } from "./people";
import { configureDemoWorkspace } from "./setup";
import { seedLeads } from "./leads";
import { seedOpportunities } from "./opportunities";
import { seedActivity } from "./activity";
import { seedApplications, seedCases, seedKnowledgeBase } from "./service";
import { seedGamification, seedPartnersAndPayouts } from "./partners";
import { seedGrowth } from "./growth";
import { wipeDemoWorkspace } from "./wipe";

export type SafetyCounts = { providers: number; pendingOutbox: number; activeSchedules: number; runningCampaigns: number; activeJourneys: number; webhooks: number; pendingAutomationJobs: number; voiceBots: number; voiceBotModuleOn: boolean };
export function safetyViolations(counts: SafetyCounts): string[] {
    const problems: string[] = [];
    if (counts.providers) problems.push(`${counts.providers} message provider(s) configured`);
    if (counts.pendingOutbox) problems.push(`${counts.pendingOutbox} queued message(s) in the outbox`);
    if (counts.activeSchedules) problems.push(`${counts.activeSchedules} active report schedule(s)`);
    if (counts.runningCampaigns) problems.push(`${counts.runningCampaigns} running campaign(s)`);
    if (counts.activeJourneys) problems.push(`${counts.activeJourneys} active journey(s)`);
    if (counts.webhooks) problems.push(`${counts.webhooks} webhook subscription(s)`);
    if (counts.pendingAutomationJobs) problems.push(`${counts.pendingAutomationJobs} pending automation job(s)`);
    if (counts.voiceBots) problems.push(`${counts.voiceBots} voice bot(s)`);
    if (counts.voiceBotModuleOn) problems.push("the Voice bots module is on");
    return problems;
}

export function formatCredentials(workspace: DemoWorkspace, people: Array<{ label: string; email: string; name: string }>, password: string, appUrl: string): string {
    const width = Math.max(...people.map((person) => person.label.length)) + 2;
    const emailWidth = Math.max(...people.map((person) => person.email.length)) + 2;
    return [
        `${workspace.name} is ready (workspace ${workspace.id})`,
        `Sign in at ${appUrl.replace(/\/$/, "")}/login with password: ${password}`,
        ...people.map((person) => `  ${person.label.padEnd(width)}${person.email.padEnd(emailWidth)}${person.name}`),
    ].join("\n");
}

const count = async (text: string, params: unknown[]) => Number((await sql(text, params))[0]?.n ?? 0);
export async function auditDemoSafety(tenantId: string): Promise<SafetyCounts> {
    const exists = async (table: string) => (await sql(`select 1 from information_schema.tables where table_schema = 'public' and table_name = $1`, [table])).length > 0;
    const safe = async (table: string, where: string) => (await exists(table)) ? count(`select count(*)::int as n from "${table}" where "tenantId" = $1 and ${where}`, [tenantId]) : 0;
    return {
        providers: await safe("CommunicationProviderConfig", "true"),
        pendingOutbox: await safe("CommunicationOutbox", `status in ('QUEUED', 'SENDING')`),
        activeSchedules: await safe("ReportSchedule", `"isActive" = true`),
        runningCampaigns: await safe("MarketingCampaign", `status = 'RUNNING'`),
        activeJourneys: await safe("MarketingJourney", `status = 'ACTIVE'`),
        webhooks: await safe("WebhookSubscription", "true"),
        pendingAutomationJobs: await safe("AutomationQueue", `status = 'PENDING'`),
        voiceBots: await safe("VoiceBot", "true"),
        voiceBotModuleOn: (await safe("TenantModuleEntitlement", `"moduleKey" = 'VOICE_BOT' and status in ('ENABLED', 'TRIAL')`)) > 0,
    };
}

export type DemoBuildResult = { people: DemoPeople; counts: Record<string, number> };
export async function buildDemoWorkspace(workspace: DemoWorkspace, args: DemoArgs, password: string, directUrl: string, log: (line: string) => void): Promise<DemoBuildResult> {
    const existing = (await sql(`select name from "Tenant" where id = $1`, [workspace.id]))[0];
    if (existing && !args.reset) throw new Error(`${workspace.name} already exists. Run "npm run demo:reset" to rebuild it.`);
    if (existing) await wipeDemoWorkspace(directUrl, workspace, log);

    const size = DEMO_SIZES[args.size];
    const rng = makeRng(2026);
    log("Workspace and people…");
    const people = await createDemoWorkspace(workspace, password);
    log("Admissions setup (statuses, fields, catalog, pipelines, dispositions, service desk)…");
    const setup = await configureDemoWorkspace(people);
    log(`${size.leads} leads…`);
    const leadSpecs = generateLeads(size.leads, rng, 3);
    const leads = await seedLeads(people, leadSpecs);
    log(`${size.opportunities} opportunities…`);
    const opportunities = await seedOpportunities(people, setup, leads, generateOpportunities(leadSpecs, size.opportunities, rng));
    log(`${size.activities} calls, activities and notes, plus tasks…`);
    const activity = await seedActivity(people, setup, leads, opportunities, size.activities, rng);
    log("Applications, cases, knowledge base…");
    const applications = await seedApplications(people, setup, leads, opportunities, size.applications, rng);
    const cases = await seedCases(people, setup, leads, opportunities, size.cases, rng);
    const articles = await seedKnowledgeBase(people);
    log("Partner, commissions, payouts, gamification…");
    const partners = await seedPartnersAndPayouts(people, setup, leads, opportunities, size.partnerOpportunities);
    const gamification = await seedGamification(people);
    log("Campaigns, journey, automations, forms, reports, dashboards, views, rules…");
    const growth = await seedGrowth(people, setup, leads, size.formSubmissions, rng);

    const problems = safetyViolations(await auditDemoSafety(workspace.id));
    if (problems.length) throw new Error(`Demo safety check failed (${problems.join("; ")}). Nothing will be sent, but fix the cause and run "npm run demo:reset".`);
    const tableCount = (table: string) => count(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [workspace.id]);
    return {
        people,
        counts: {
            leads: await tableCount("Lead"), opportunities: await tableCount("Opportunity"), activities: await tableCount("Activity"),
            calls: activity.calls, tasks: await tableCount("Task"), notes: activity.notes, applications, cases, articles,
            payouts: partners.payouts, invoices: partners.invoices, gamificationPoints: gamification.ledgerEntries, badges: gamification.badges, ...growth,
        },
    };
}
```
  2. `scripts/demo-workspace.ts`:
```ts
/**
 * Builds (or with --reset, rebuilds) the separate demo workspace "Unnati Demo University".
 *   npm run demo:seed                         # local
 *   npm run demo:reset                        # local, rebuild
 *   npm run demo:seed -- --confirm-production # any non-local database (run inside the web container)
 *   DEMO_PASSWORD='…' npm run demo:seed       # choose the password (default Unnati-Demo#2026)
 * Never touches another workspace and never sends anything (see docs/phase-a/d-demo-prefill.md).
 */
import { createRequire } from "module";
import { getPool } from "../src/lib/db/pool";
import { getEffectiveSecurityPolicy } from "../src/lib/server/security-policy";
import { appBaseUrl } from "../src/lib/server/system-email";
import { assertSafeTarget, DEMO_WORKSPACE, demoPassword, parseDemoArgs } from "./demo/config";
import { checkDemoPassword } from "./demo/people";
import { buildDemoWorkspace, formatCredentials } from "./demo/build";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  const args = parseDemoArgs(process.argv.slice(2));
  assertSafeTarget([d.appDatabaseUrl(), d.directDatabaseUrl()], args);
  const { password, isDefault } = demoPassword(process.env);
  const problems = checkDemoPassword(password, await getEffectiveSecurityPolicy(null));
  if (problems.length) throw new Error(`DEMO_PASSWORD doesn't meet the password policy: ${problems.join("; ")}`);
  if (isDefault && args.confirmProduction) console.warn("Using the default demo password. Set DEMO_PASSWORD to choose another.");
  const started = Date.now();
  const result = await buildDemoWorkspace(DEMO_WORKSPACE, args, password, d.directDatabaseUrl(), (line) => console.log(line));
  console.log("");
  console.log(formatCredentials(DEMO_WORKSPACE, (["admin", "head", "senior", "priya", "arjun", "partner"] as const).map((key) => result.people[key]), password, appBaseUrl()));
  console.log(`Counts: ${Object.entries(result.counts).map(([key, value]) => `${value} ${key}`).join(" · ")}`);
  console.log(`Done in ${Math.round((Date.now() - started) / 1000)} s.`);
  await getPool().end();
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
```
  3. `scripts/seed-demo-test-data.js`: insert as the first line:
```js
/* Superseded for demos by `npm run demo:seed` (scripts/demo-workspace.ts; docs/phase-a/d-demo-prefill.md).
 * Kept only as the CI data source of scripts/ci-seed.ts until CI moves to the new seed. Don't extend it. */
```
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/demo-build.test.ts`.
- [ ] **Step 5: Verify.**
  - tsc, lint.
  - Locally: `npm run demo:seed` → the credential block and counts print. Run it again → "already exists. Run npm run demo:reset". `npm run demo:reset` → rebuilds with the same content (same names, same University N titles).
  - Point `DATABASE_URL` at a non-local host **without** the flag → it stops before connecting to write anything, naming the host.
  - Sign in as each of the six users. Then check:
    - Ananya sees Settings.
    - Rahul sees every lead but not Settings.
    - Sneha sees her team's leads.
    - Priya/Arjun see only their own.
    - Vikram lands in the partner portal with his leads, commissions and the paid invoice (PDF opens).
  - Settings › Modules: Voice bots and the unbuilt modules are off.
  - Marketing shows 4 campaigns (one completed with sent/open/click numbers).
  - No email arrives anywhere: there is no provider, and the outbox shows only the completed campaign's SENT/FAILED/SUPPRESSED rows.

---

### Task D13: Real-database smoke: seed, sign in as everyone, wipe  (scripts/demo-seed-smoke.ts)

**Why:** proves on a real database that the whole seed runs through the app's validation, that every login works immediately (through the real login route, not only a hash check), that the result is safe, and that the wipe leaves no row behind. It uses its own workspace (`SMOKE_WORKSPACE`) and the small size, so it never touches a developer's demo and stays quick in CI (where every `scripts/*-smoke.ts` runs, `.github/workflows/ci.yml:99-107`).

**Files:** Create `scripts/demo-seed-smoke.ts`.

- [ ] **Step 1: failing smoke.** Create `scripts/demo-seed-smoke.ts`:
```ts
/**
 * Local-only real-database check of the demo workspace seed (Part 2):
 *   - the small seed builds a separate smoke workspace through the app's own functions;
 *   - counts, links and phones are right; the safety audit is clean;
 *   - all six users sign in through the real login route and their session works;
 *   - only the admin is a workspace admin;
 *   - the wipe removes every row of that workspace and nothing else.
 * Run: npx tsx scripts/demo-seed-smoke.ts
 */
import { createRequire } from "module";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { getPool } from "../src/lib/db/pool";
import { getUserFromToken } from "../src/lib/server/auth";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { DEFAULT_DEMO_PASSWORD, SMOKE_WORKSPACE } from "./demo/config";
import { auditDemoSafety, buildDemoWorkspace, safetyViolations } from "./demo/build";
import { wipeDemoWorkspace } from "./demo/wipe";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const n = async (text: string, params: unknown[] = [SMOKE_WORKSPACE.id]) => Number((await q(text, params))[0].n);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const otherTenantsBefore = await n(`select count(*)::int as n from "Tenant" where id <> $1`);
  try {
    await wipeDemoWorkspace(d.directDatabaseUrl(), SMOKE_WORKSPACE);
    const { people } = await buildDemoWorkspace(SMOKE_WORKSPACE, { reset: true, confirmProduction: false, size: "small" }, DEFAULT_DEMO_PASSWORD, d.directDatabaseUrl(), () => undefined);
    const t = SMOKE_WORKSPACE.id;

    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1`) === 30, "30 leads");
    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1 and "ownerId" is null`) === 0, "every lead has an owner");
    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1 and phone !~ '^\\+91[6-9][0-9]{9}$'`) === 0, "every lead phone is E.164 +91");
    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1 and email not like '%.example'`) === 0, "every lead email is on a reserved domain");
    check(await n(`select count(*)::int as n from "Opportunity" where "tenantId" = $1`) >= 12, "at least 12 opportunities");
    check(await n(`select count(*)::int as n from "Opportunity" where "tenantId" = $1 and title !~ '^University [1-8] – '`) === 0, "every opportunity is named University N – …");
    check(await n(`select count(*)::int as n from "Activity" where "tenantId" = $1`) >= 40, "activities and call activities exist");
    check(await n(`select count(*)::int as n from "Activity" where "tenantId" = $1 and "leadId" is null and "opportunityId" is null`) === 0, "every activity is linked to a record");
    check(await n(`select count(*)::int as n from "Activity" where "tenantId" = $1 and "createdAt" < now() - interval '1 day'`) > 0, "activity history is spread back in time");
    check(await n(`select count(*)::int as n from "TelephonyCallLog" where "tenantId" = $1 and duration > 0`) > 0, "answered calls have durations");
    check(await n(`select count(*)::int as n from "Task" where "tenantId" = $1 and status not in ('COMPLETED', 'CANCELLED') and "dueAt" < now()`) > 0, "there are overdue tasks");
    check(await n(`select count(*)::int as n from "Task" where "tenantId" = $1 and "reminderAt" is not null`) === 0, "no task reminders for the worker");
    check(await n(`select count(*)::int as n from "Application" where "tenantId" = $1`) >= 1, "applications exist");
    check(await n(`select count(*)::int as n from "Case" where "tenantId" = $1`) === 4, "4 cases");
    check(await n(`select count(*)::int as n from "Case" where "tenantId" = $1 and "resolvedAt" is not null and ("requesterEmail" is not null or "requesterPhone" is not null)`) === 0, "resolved cases have no requester contact (no survey email)");
    check(await n(`select count(*)::int as n from "PartnerInvoice" where "tenantId" = $1`) >= 1, "a partner invoice exists");
    check(await n(`select count(*)::int as n from "GamificationPointsLedger" where "tenantId" = $1`) >= 1, "gamification points exist");
    check(await n(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1`) === 4, "4 campaigns");
    check(await n(`select count(*)::int as n from "AssignmentRule" where "tenantId" = $1`) === 3, "3 assignment rules");
    check(await n(`select count(*)::int as n from "LeadScoringRule" where "tenantId" = $1`) === 7, "7 scoring rules");
    check(safetyViolations(await auditDemoSafety(t)).length === 0, "nothing the worker could send");

    for (const key of ["admin", "head", "senior", "priya", "arjun", "partner"] as const) {
      const person = people[key];
      const [row] = await q(`select password, status, "mfaEnabled" from "User" where id = $1`, [person.userId]);
      check(row.status === "ACTIVE" && !row.mfaEnabled && (await bcrypt.compare(DEFAULT_DEMO_PASSWORD, row.password)), `${person.email}: active, no MFA, password matches`);
      const { POST } = await import("../src/app/api/auth/login/route");
      const response: any = await POST(new Request("http://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.9.0.${checks % 250}` }, body: JSON.stringify({ email: person.email, password: DEFAULT_DEMO_PASSWORD }) }));
      const body = await response.json();
      check(response.status === 200 && body.user?.id === person.userId && !body.passwordExpired && !body.mfaRequired, `${person.email}: signs in through the login route`);
      const token = response.cookies?.get?.("token")?.value;
      const signedIn: any = token ? await getUserFromToken(token) : null;
      check(signedIn?.tenantId === t, `${person.email}: the session works`);
      const actor: any = await getCurrentUserById(person.userId);
      check(!!actor.isTenantAdmin === (key === "admin"), `${person.email}: admin only if Admin & Settings Full`);
    }

    await wipeDemoWorkspace(d.directDatabaseUrl(), SMOKE_WORKSPACE);
    const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    let left = 0;
    for (const table of tables) left += await n(`select count(*)::int as n from "${table}" where "tenantId"::text = $1`);
    check(left === 0 && (await n(`select count(*)::int as n from "Tenant" where id = $1`)) === 0, "the wipe leaves no row of the smoke workspace");
    check((await n(`select count(*)::int as n from "Tenant" where id <> $1`)) === otherTenantsBefore, "no other workspace was touched");

    console.log(`demo-seed-smoke: ${checks} checks passed`);
  } finally {
    await wipeDemoWorkspace(d.directDatabaseUrl(), SMOKE_WORKSPACE).catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```
- [ ] **Step 2: run, expected failure (before D1–D12).** `npx tsx scripts/demo-seed-smoke.ts` fails importing `./demo/build`. With D1–D12 built, continue.
- [ ] **Step 3: implementation.** None beyond D1–D12. Each failing check names the task to fix (counts: D6–D11; logins: D4; wipe: D3).
- [ ] **Step 4: run, expected pass.** `npx tsx scripts/demo-seed-smoke.ts` → `demo-seed-smoke: 47 checks passed` (21 data checks + 4 × 6 sign-in checks + 2 wipe checks). Expect about one to three minutes, most of it in the per-record side effects of the create functions (next-best-action refresh, audit rows).
- [ ] **Step 5: Verify (section gate for Part 2).** `npx tsc --noEmit -p .`, `npm run lint:crm`, `npm run test`, every `scripts/*-smoke.ts`, then the manual checks in D12 Step 5.

---

## Decisions needed from the owner

| # | Question | Options | Plan's default |
|---|---|---|---|
| D-1 | **The demo password on production.** The default `Unnati-Demo#2026` is written in this repository. | (a) Allow it with a warning. (b) On a non-local database, refuse to run unless `DEMO_PASSWORD` is set. | (a). D12 already warns. Choosing (b) is a two-line change in `scripts/demo-workspace.ts`. |
| D-2 | **Lead phone numbers.** They are random numbers in valid Indian mobile ranges, because A9 rejects anything else. Some will belong to real people. The demo has no telephony or messaging provider, so nothing dials, but a presenter tapping **WhatsApp** on a lead opens wa.me for that real number. | (a) Keep random valid numbers. (b) Give every lead one of a few numbers the company owns (less realistic; duplicate rules on phone would then flag them). | (a), and tell presenters not to tap WhatsApp/tel links on demo leads. |
| D-3 | **Application owner when started from an opportunity whose owner differs from the lead's owner** (P7). | (a) The lead's owner first, then the opportunity's. (b) The opportunity's owner first. | (a). The student's counsellor owns the application. Either way, the creator must still be able to see it. |
| D-4 | **CI and the old seed.** `scripts/ci-seed.ts` still feeds CI from `seed-demo-test-data.js`. | (a) Keep it until after phase A (D12 marks it superseded). (b) Switch CI to `buildDemoWorkspace` (size small) now and delete the old script. Check the API regression's expectations first. | (a). |

## Risks / notes

- **Line numbers drift.** Every range above was read on 2026-12-05, after A9/A1-1…A1-3/A6-1. Later phase-A tasks edit `crm.ts` (click-to-call: A6-2b, A6-3a), `dispositions.ts`, `cases-postgres.ts`, `leads-postgres.ts` and `activities-postgres.ts` (A7). Find code by function name.
- **Signatures in Part 2 were read, not run.** The demo modules call about 60 app functions, using signatures read on 2026-12-05. Several inputs are cast `as any` because the functions take loose `Record<string, unknown>` inputs. `npx tsc` catches renamed exports. D13 is the real test that each call is accepted. If a call is rejected, fix the input, never the app function, unless the app function is wrong.
- **Two assumptions to confirm while building P11:**
  - whether `TelephonyCallLog` has an `updatedAt` column (P11 says to drop it from the update if not);
  - that `leadId`/`opportunityId`/`activityId` are uuid columns (P11 compares with `id::text` and reads them `::text`).
- **The wipe on production:**
  - It needs `DIRECT_DATABASE_URL` to be the tables' owner, because it runs `alter table … disable trigger` on the two ledgers, as `normalize-phone-data.js` already does during migrations. If it isn't, the wipe stops at the first ledger, before deleting anything else.
  - The ledger statement briefly takes an exclusive lock on `CommissionLedger`/`GamificationPointsLedger` (milliseconds). Avoid running `demo:reset` during a payout run.
  - If the main transaction rolls back after the ledgers were cleared, the demo keeps everything except its ledger rows until the next `--reset`.
- **Run on the server inside the web container**, so `FILE_STORAGE_ROOT` (partner invoice PDF), `DATABASE_URL` and `DIRECT_DATABASE_URL` are the app's. On a fresh production database the seed takes several minutes: every create runs the app's side effects (audit, next-best-action refresh, report-rollup invalidation).
- **The worker keeps running during the seed.** The design leaves it nothing to act on, and D12's safety audit checks that. It covers:
  - providers;
  - outbox rows that are queued or sending;
  - active schedules;
  - running campaigns;
  - active journeys;
  - webhooks;
  - pending automation jobs;
  - voice bots, and the Voice bots module being on.

  `TenantUsageLimit.maxMonthlyMessages = 0` suppresses any message that would still be queued.
- **Live parts of the demo, on purpose:**
  - three active assignment rules, so leads created during a demo get an owner;
  - one live automation that only creates a task.

  Anything a presenter adds by hand (for example, activating a draft automation with a send step, or adding a provider in Settings) works as in a real workspace. Don't add providers to the demo workspace.
- **Findings outside this section** (not fixed here; raise them as follow-ups):
  - `GET /api/integrations/telephony/call-logs` returns the newest calls of the **whole workspace** to any signed-in user, with no record scoping (`listTelephonyCallLogsForTenant`, `crm.ts:2249-2262`). P11's single-call endpoint is scoped; the list isn't.
  - `GET /api/case-types`, `/api/case-priorities` and `/api/case-statuses` are admin-only, so the Cases list page's filters and create form fail to load for non-admins (`cases/page.tsx:67-86`, "configError"). P5's `GET /api/cases/options` can back the create form there too.
  - `createCaseForTenant` doesn't check that `relatedLeadId`/`relatedOpportunityId` are visible to the caller. P5 keeps that behaviour and only fills from records the caller can see.
  - Found while researching the seed (code reading only):
    - `updateGamificationRedemptionStatus` filters on a `deletedAt` column that `GamificationRedemption` doesn't have;
    - case SLA pause/resume can't work because `CASE_COLUMNS` omits `slaPausedAt`.

    The seed avoids both paths.
- **P4 removes the leads/opportunities lists from `SmartViewReferenceOptions`.** `columnsForTab` (`src/app/dashboard/views/page.tsx:1058`) receives the same reference object. If it uses `references.leads` to show a lead's name in a Tasks view column, show the task's own `lead.name` instead. Check this while building P4; `tsc` flags any remaining use.
- **P12 polling:** one small request every 3 s (then every 10 s) per user, only while a click-to-call is being watched, stopping after 45 minutes or when the call ends. It is negligible next to the call center's 20-second refresh.
- **CI time:** `demo-seed-smoke.ts` adds about 1–3 minutes to the smoke loop, and `contextual-prefill-smoke.ts` a few seconds.

## Owner answers (2026-12-05)

1. **Order:** contextual prefill (P1–P14) first, then the demo workspace (D1–D13), as planned.
2. **Production password — Amended:** on a non-local database the script REFUSES to run unless `DEMO_PASSWORD` is passed explicitly (the default `Unnati-Demo#2026` is local-only). This overrides the plan's "allow with a warning" wherever a D task says so.
3. **Lead phone numbers:** keep random valid Indian mobiles, no presenter warnings, no disabled links (only the owner demos).
4. **Application owner when lead and opportunity owners differ:** the lead's owner wins (plan default).
5. **CI seed:** move CI to the new seed after phase A (plan default); `scripts/seed-demo-test-data.js` stays for CI until then.
