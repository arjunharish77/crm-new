# A7: Activity and History tabs (who changed what, from where)

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


## Section summary

Written 2026-12-03/04 from the current code (after the owner's phone work: migration `0148_phone_standardization.sql` is already in `migrations/`). Plan only; no code has been changed. Read the global constraints in [`../PHASE_A_STOP_SHIP_PLAN.md`](../PHASE_A_STOP_SHIP_PLAN.md) first. This section builds on A2-5 (`writeFormSubmission`), A3-3 (`resolveAutomationActor`, `applyAutomationFieldUpdates`), A5-3/A5-4 (lead/opportunity updates write only the fields sent and lock the row) and must run **after** A2, A3 and A5.

**What the code does today (checked 2026-12-03):**

| Area | Today | Problem for the owner's requirements |
|---|---|---|
| Activity tab | `RecordActivityFeed` (`src/components/detail-shell/record-activity-feed.tsx`) loads 25 activities from `/api/activities` and **all** notes from `/api/notes`, merges them in the browser, and `Timeline` (`src/components/timeline/timeline.tsx`) shows each item with a "Details" link. | Notes are not paged and are mixed into whatever page of activities is loaded, so older notes appear above newer activities. The row is not the expand target. Call and message facts are only free text inside `notes`. No "last modified by". Deleted items vanish. |
| History tab | `RecordHistory` (`src/components/governance/record-history.tsx`) shows every `AuditLog` row for the record as a card, unpaged, with field keys turned into labels by regex (`ownerId` → "Owner", custom fields by key), stage/type ids resolved, statuses "humanized", owners shown as ids. | Not paged, ids instead of names, option keys instead of labels, dates unformatted. **Hidden custom fields leak:** `getGovernanceHistoryForTenant` (`src/lib/server/crm.ts:417-488`) strips hidden fields by key, but diffs store custom fields as `customFields.<key>` and snapshots as a nested `customFields` object, so neither is stripped. |
| Who made a change | `AuditLog.userId` (NOT NULL, FK to `User`) plus `metadata.source`, which only the voice bot sets today (`user.changeSource`, wave E). | Automations, forms, imports, Plivo callbacks, delivery events, assignment rules and campaigns all write under a stand-in user (the record owner, the workspace's first user, the form's default owner, or the **assignee** for assignment rules), so the feed names the wrong person. Many of these paths write no audit row at all (automation `assign_owner`/`change_stage`/`clear_field`/tags/score, Plivo and telephony activity updates, message delivery updates, the form "update existing lead" branch). |
| Activity edits | `updateActivityForTenant` writes an UPDATE audit with a diff of core fields only, outside any transaction, with `metadata = null`. `Activity` has `createdBy` but no `updatedBy`. `hydrateActivities` resolves audit users only from activity **creators**, so an editor who did not create the activity shows as "Unknown User". | Custom field edits are invisible; "last modified by" can't be shown. |
| Notes | `PATCH /api/notes/[id]`, pin and `DELETE` write **no audit row**. DELETE succeeds silently when nothing matched. | Note edits and deletions leave no trace. |
| Activity deletes | No API deletes an activity. The only deletes are GDPR erasure (`privacy-postgres.ts:200`, which must leave no trace) and test scripts. | Tombstones are needed for notes now and for any future activity delete. |
| Imports | `ImportJob."filePath"` is always the literal `'inline.csv'` (`crm.ts:1800`); the browser never sends the file name. | "Import: <file name>" needs the name stored. |

**What we do (task list):**

| Task | What | Effort |
|---|---|---|
| A7-1 | `ChangeSource` vocabulary: one type, `describeChangeSource`, `auditMetadataFor`, legacy reader (`src/lib/change-source.ts`) | 0.5 d |
| A7-2 | Migrations **0162** (Activity `createdSource`/`updatedBy`/`updatedSource`, Note `updatedBy`/`updatedSource`, backfill) and **0163** (AuditLog indexes for history paging and tombstones) | 0.5 d |
| A7-3 | Every audit writer stores the source (leads, opportunities, activities, automations, forms, assignment) and system sources skip the per-user anomaly flag | 0.5 d |
| A7-4 | Activities record who/what created and last changed them; edits audit custom fields; one `applyActivitySystemChange` helper for telephony, Plivo, delivery events and voice bots | 1 d |
| A7-5 | Notes: edit, pin and delete are audited with the before snapshot (delete = tombstone) | 0.5 d |
| A7-6 | Automations and journeys: the run carries its source; every record write a step makes is audited with before/after (replaces A3-3's `AUTOMATION_UPDATE` row); campaign/automation messages carry their source | 1 d |
| A7-7 | Web forms and imports carry their source (form "update existing lead" now audited; import file name stored; import updates audited with before/after) | 0.75 d |
| A7-8 | API keys, marketplace apps, inbound webhooks, assignment rules, website tracking, demo data, retention, voice bot: source at write time | 0.75 d |
| A7-9 | Change-history builder (server): field catalogue, labels, option labels, user names, hidden-field filtering, legacy formats, grouping | 1 d |
| A7-10 | Record feed API for the Activity tab: activities + notes + tombstones merged and paged on the server, call and message facts, change history, batched | 1.25 d |
| A7-11 | History API: paged, grouped field changes for leads and opportunities | 0.5 d |
| A7-12 | Shared UI: `FeedRow` (compact summary, whole row expands, several open), value formatter | 0.75 d |
| A7-13 | Activity tab uses the new feed | 0.5 d |
| A7-14 | History tab uses the same pattern | 0.5 d |
| A7-15 | Real-database smoke test for the whole section | 0.5 d |

**Effort:** about **10–11 developer-days** (one developer, ~2 weeks). Order: A7-1 → A7-2 → A7-3 → (A7-4, A7-5, A7-6, A7-7, A7-8 in any order) → A7-9 → A7-10 → A7-11 → A7-12 → A7-13 → A7-14 → A7-15.

**Migrations:** `0162_activity_change_owner.sql`, `0163_audit_history_indexes.sql`. Nothing else.

**What users will see:**
- **Activity tab** (lead and opportunity pages): one list, newest first, 25 at a time ("Load older"), grouped by day. Each item is one compact line: icon, type ("Call", "Note", "Email"), outcome, the first line of its notes, **added by** (a person, or e.g. "Automation: Welcome flow", "Web form: Admissions enquiry", "Plivo (call)", "Campaign: Diwali offer"), and the time. Clicking or pressing Enter/Space anywhere on the line opens it in place; several can be open. Open, it shows everything not already on the line: full notes, due/completed, duration, call facts (direction, from/to in the workspace phone format, agent, a "Play recording" link), message facts (channel, recipient, subject, delivery status), linked records, custom fields with labels and formatted values, SLA, repeats, added by + exact time, last modified by + exact time, and the item's own change history ("Priya · 3 Dec, 14:05 — Outcome: Follow-up needed → Success").
- Notes and activities deleted elsewhere stay as "Note deleted by Priya · 14:05"; opening it shows its last content.
- **History tab:** the same compact lines for the record's own field changes: "Status changed: New → Contacted · Priya · 14:05" or "3 fields changed · Automation: Welcome flow · 14:05". Open: every changed field "Label: old → new" with names, option labels, formatted dates and money, and where the change came from (linked).
- Hidden fields never appear, in either tab.
- Imports now show their file name; admins re-importing see "Import: march-leads.csv" on each record they touched.

---

### Task A7-1: One vocabulary for "who or what made this change"

**Why:** Today the only non-person source is the voice bot's `changeSource` (`src/lib/repositories/leads-postgres.ts:25`, `opportunities-postgres.ts:25`, set in `voice-bot-calls.ts:724,748`), and legacy rows carry ad-hoc strings (`metadata.source = "FORM"` from `forms-postgres.ts:130`, `"distribution_engine"` / `"manual_reassignment"` from `distribution-engine.ts:597`, and A3-3's `diff.source = "AUTOMATION"`). Every later task writes and reads one shape, so it is defined once here. The file is client-safe (no server imports) because the feed components format the same values.

**Files:**
- Create `src/lib/change-source.ts`.
- Create `tests/change-source.test.ts`.

**Interfaces:**
- Consumes: nothing.
- Produces (all exported from `src/lib/change-source.ts`):
  - `type ChangeSourceKind` and `type ChangeSource = { kind; id?; label?; botId?; callId?; channel? }`. Stored as JSON in `AuditLog.metadata.source`, `Activity."createdSource"`, `Activity."updatedSource"`, `Note."updatedSource"`. The wave-E voice bot shape `{ kind: "VOICE_BOT", label, botId, callId }` is a valid `ChangeSource`, so existing rows keep working.
  - `isSystemSource(source)`: true for every kind except `USER` and `API_KEY` (a person is behind an API key).
  - `auditMetadataFor(user)`: the `AuditLog.metadata` object for a write (`apiKeyId` / `impersonatedBy` exactly as today, plus `source`). Replaces the three hand-written copies.
  - `normalizeStoredSource(metadata, diff)`: reads new and legacy rows.
  - `describeChangeSource(source, person, options)` → `{ text, href, kind, isPerson }`: "Automation: Welcome flow", "Plivo (call update)", or the person's name. `href` is dropped for admin-only settings pages when `options.isAdmin` is false.
  - `telephonySource(provider, phase)`, `messageProviderSource(channel)`, `userIdForWrite(user)`.

- [ ] Step 1: failing test. Create `tests/change-source.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import {
  auditMetadataFor,
  describeChangeSource,
  isSystemSource,
  messageProviderSource,
  normalizeStoredSource,
  telephonySource,
  userIdForWrite,
} from "@/lib/change-source";

const priya = { name: "Priya Nair", email: "priya@example.com" };

describe("describeChangeSource", () => {
  it("names the person when no system made the change", () => {
    expect(describeChangeSource(null, priya)).toEqual({ text: "Priya Nair", href: null, kind: "USER", isPerson: true });
    expect(describeChangeSource({ kind: "USER" }, { name: null, email: "x@y.z" }).text).toBe("x@y.z");
    expect(describeChangeSource(null, null).text).toBe("Unknown user");
  });

  it("names the specific source and links to it", () => {
    expect(describeChangeSource({ kind: "AUTOMATION", id: "a1", label: "Welcome flow" }, priya)).toEqual({
      text: "Automation: Welcome flow", href: "/dashboard/automations-v2/a1", kind: "AUTOMATION", isPerson: false,
    });
    expect(describeChangeSource({ kind: "WEB_FORM", id: "f1", label: "Admissions enquiry" }, priya).text).toBe("Web form: Admissions enquiry");
    expect(describeChangeSource({ kind: "WEB_FORM", id: "f1", label: "Admissions enquiry" }, priya).href).toBe("/dashboard/forms/f1");
    expect(describeChangeSource({ kind: "CAMPAIGN", id: "c1", label: "Diwali" }, priya).href).toBe("/dashboard/marketing/campaigns/c1");
    expect(describeChangeSource({ kind: "JOURNEY", id: "j1", label: "Nurture" }, priya).text).toBe("Journey: Nurture");
    expect(describeChangeSource({ kind: "IMPORT", id: "i1", label: "march.csv" }, priya).text).toBe("Import: march.csv");
    expect(describeChangeSource({ kind: "VOICE_BOT", botId: "b1", label: "Aarti" }, priya)).toMatchObject({ text: "Voice bot: Aarti", href: "/dashboard/voice-bots/b1" });
    expect(describeChangeSource(telephonySource("plivo", "update"), priya).text).toBe("Plivo (call update)");
    expect(describeChangeSource(messageProviderSource("EMAIL"), priya).text).toBe("Email provider (delivery update)");
    expect(describeChangeSource({ kind: "SCIM" }, priya).text).toBe("SCIM");
    expect(describeChangeSource({ kind: "SYSTEM" }, priya).text).toBe("System");
  });

  it("falls back to the kind when the name is unknown (deleted automation)", () => {
    expect(describeChangeSource({ kind: "AUTOMATION", id: "gone", label: null }, priya).text).toBe("Automation (deleted)");
  });

  it("hides links to admin-only settings from non-admins", () => {
    const key = { kind: "API_KEY" as const, id: "k1", label: "Zapier" };
    expect(describeChangeSource(key, priya, { isAdmin: true }).href).toBe("/dashboard/settings/security/api-keys");
    expect(describeChangeSource(key, priya, { isAdmin: false }).href).toBeNull();
    expect(describeChangeSource(key, priya).text).toBe("API key: Zapier");
  });

  it("shows a platform admin acting as the user", () => {
    expect(describeChangeSource(null, priya, { impersonator: { name: "Ops Admin" } }).text).toBe("Ops Admin (as Priya Nair)");
  });
});

describe("isSystemSource / userIdForWrite", () => {
  it("treats people and API keys as people", () => {
    expect(isSystemSource(undefined)).toBe(false);
    expect(isSystemSource({ kind: "USER" })).toBe(false);
    expect(isSystemSource({ kind: "API_KEY", id: "k" })).toBe(false);
    expect(isSystemSource({ kind: "AUTOMATION", id: "a" })).toBe(true);
  });

  it("gives no user id for a system write or a stand-in id", () => {
    expect(userIdForWrite({ id: "u1" })).toBe("u1");
    expect(userIdForWrite({ id: "u1", changeSource: { kind: "AUTOMATION", id: "a" } })).toBeNull();
    for (const id of ["system", "public-form", "automation-worker"]) expect(userIdForWrite({ id })).toBeNull();
  });
});

describe("auditMetadataFor", () => {
  it("keeps today's apiKeyId and impersonation fields and adds the source", () => {
    expect(auditMetadataFor({ apiKeyId: "k1" })).toEqual({ apiKeyId: "k1" });
    expect(auditMetadataFor({ isImpersonating: true, impersonatedBy: "pa-1" })).toEqual({ impersonatedBy: "pa-1" });
    expect(auditMetadataFor({})).toBeNull();
    expect(auditMetadataFor({ changeSource: { kind: "WEB_FORM", id: "f1", label: "x".repeat(500) } })).toEqual({
      source: { kind: "WEB_FORM", id: "f1", label: "x".repeat(200) },
    });
  });

  it("drops a source of an unknown kind", () => {
    expect(auditMetadataFor({ changeSource: { kind: "NOPE" } as any })).toBeNull();
  });
});

describe("normalizeStoredSource (legacy rows)", () => {
  it("reads the new object shape and the wave-E voice bot shape", () => {
    expect(normalizeStoredSource({ source: { kind: "AUTOMATION", id: "a1", label: "W" } })).toEqual({ kind: "AUTOMATION", id: "a1", label: "W" });
    expect(normalizeStoredSource({ source: { kind: "VOICE_BOT", label: "Aarti", botId: "b1", callId: "c1" } })).toEqual({ kind: "VOICE_BOT", label: "Aarti", botId: "b1", callId: "c1" });
  });

  it("maps the old strings", () => {
    expect(normalizeStoredSource({ source: "FORM" })).toEqual({ kind: "WEB_FORM", id: null, label: null });
    expect(normalizeStoredSource({ source: "distribution_engine" }, { ruleId: "r1" })).toEqual({ kind: "ASSIGNMENT_RULE", id: "r1", label: null });
    expect(normalizeStoredSource({ source: "manual_reassignment" })).toBeNull();
    expect(normalizeStoredSource(null, { source: "AUTOMATION", automationId: "a9" })).toEqual({ kind: "AUTOMATION", id: "a9", label: null });
    expect(normalizeStoredSource({ apiKeyId: "k1" })).toEqual({ kind: "API_KEY", id: "k1", label: null });
    expect(normalizeStoredSource(null, null)).toBeNull();
  });
});
```
- [ ] Step 2: run `npx vitest run tests/change-source.test.ts`. Expected failure: `Failed to resolve import "@/lib/change-source"`.
- [ ] Step 3: implementation. Create `src/lib/change-source.ts`:
```ts
// Who or what made a change (activity-history plan A7). Stored at write time in
// AuditLog.metadata.source, Activity."createdSource"/"updatedSource" and Note."updatedSource", so
// the Activity and History tabs can say "Automation: Welcome flow" instead of the stand-in user a
// system write runs under (AuditLog."userId" must be a real user). Client-safe: no server imports.

export type ChangeSourceKind =
  | "USER" | "AUTOMATION" | "JOURNEY" | "CAMPAIGN" | "WEB_FORM" | "IMPORT" | "TELEPHONY"
  | "MESSAGE_PROVIDER" | "VOICE_BOT" | "API_KEY" | "APP" | "INBOUND_WEBHOOK" | "SCIM"
  | "ASSIGNMENT_RULE" | "WEBSITE_TRACKING" | "RETENTION" | "DEMO_DATA" | "SYSTEM";

export type ChangeSource = {
  kind: ChangeSourceKind;
  // The automation, journey, campaign, form, import job, key, app, rule or bot it came from.
  id?: string | null;
  // Its name when the change was made (kept when it is renamed or deleted later).
  label?: string | null;
  botId?: string | null; // VOICE_BOT (wave E shape)
  callId?: string | null; // VOICE_BOT, TELEPHONY
  channel?: string | null; // MESSAGE_PROVIDER
};

export type ChangeActor = { text: string; href: string | null; kind: ChangeSourceKind; isPerson: boolean };

const KINDS = new Set<ChangeSourceKind>([
  "USER", "AUTOMATION", "JOURNEY", "CAMPAIGN", "WEB_FORM", "IMPORT", "TELEPHONY", "MESSAGE_PROVIDER",
  "VOICE_BOT", "API_KEY", "APP", "INBOUND_WEBHOOK", "SCIM", "ASSIGNMENT_RULE", "WEBSITE_TRACKING",
  "RETENTION", "DEMO_DATA", "SYSTEM",
]);

// Ids the code uses for writes with no signed-in person (A2/A3): never a "User" row.
const STAND_IN_IDS = new Set(["system", "public-form", "automation-worker"]);

function text(value: unknown, max = 200) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

export function cleanSource(value: unknown): ChangeSource | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!KINDS.has(raw.kind as ChangeSourceKind)) return null;
  const source: ChangeSource = { kind: raw.kind as ChangeSourceKind };
  for (const key of ["id", "label", "botId", "callId", "channel"] as const) {
    if (key in raw) source[key] = text(raw[key]);
  }
  return source;
}

// People act directly or through their API key; everything else is the CRM acting on its own.
export function isSystemSource(source: ChangeSource | null | undefined) {
  return !!source && source.kind !== "USER" && source.kind !== "API_KEY";
}

// The value for "updatedBy"/"createdBy"-style user columns: null when no person made the change.
export function userIdForWrite(user: { id: string; changeSource?: ChangeSource | null }) {
  if (isSystemSource(user.changeSource) || STAND_IN_IDS.has(user.id)) return null;
  return user.id;
}

type AuditUser = { apiKeyId?: string | null; isImpersonating?: boolean | null; impersonatedBy?: string | null; changeSource?: ChangeSource | null };

// AuditLog.metadata for a write: the API key or the impersonating platform admin (as before) and
// the source. The one copy of what leads-, opportunities-, activities- and automations-postgres
// each wrote by hand.
export function auditMetadataFor(user: AuditUser) {
  const metadata: Record<string, unknown> = {};
  if (user.apiKeyId) metadata.apiKeyId = user.apiKeyId;
  else if (user.isImpersonating && user.impersonatedBy) metadata.impersonatedBy = user.impersonatedBy;
  const source = cleanSource(user.changeSource);
  if (source) metadata.source = source;
  return Object.keys(metadata).length ? metadata : null;
}

// New and legacy rows. Legacy: metadata.source "FORM" (forms), "distribution_engine" /
// "manual_reassignment" (assignment), A3-3's diff.source "AUTOMATION", metadata.apiKeyId only.
export function normalizeStoredSource(metadata: unknown, diff?: unknown): ChangeSource | null {
  const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, any>) : {};
  const changes = diff && typeof diff === "object" ? (diff as Record<string, any>) : {};
  const stored = cleanSource(meta.source);
  if (stored) return stored;
  if (meta.source === "FORM") return { kind: "WEB_FORM", id: null, label: null };
  if (meta.source === "distribution_engine") return { kind: "ASSIGNMENT_RULE", id: text(changes.ruleId), label: null };
  if (changes.source === "AUTOMATION") return { kind: "AUTOMATION", id: text(changes.automationId), label: null };
  if (meta.apiKeyId) return { kind: "API_KEY", id: String(meta.apiKeyId), label: null };
  return null;
}

const PROVIDER_NAMES: Record<string, string> = { plivo: "Plivo", exotel: "Exotel", twilio: "Twilio", knowlarity: "Knowlarity" };

// Calls: "Plivo (call)" when the CRM logs the call, "Plivo (call update)" for later changes.
export function telephonySource(provider: string | null | undefined, phase: "create" | "update", callId?: string | null): ChangeSource {
  const key = String(provider ?? "").toLowerCase();
  const name = PROVIDER_NAMES[key] ?? (key ? key[0].toUpperCase() + key.slice(1) : "Phone system");
  return { kind: "TELEPHONY", label: `${name} (${phase === "create" ? "call" : "call update"})`, callId: callId ?? null };
}

const CHANNEL_NAMES: Record<string, string> = { EMAIL: "Email", WHATSAPP: "WhatsApp", SMS: "SMS" };

export function messageProviderSource(channel: string | null | undefined): ChangeSource {
  const key = String(channel ?? "").toUpperCase();
  return { kind: "MESSAGE_PROVIDER", channel: key || null, label: `${CHANNEL_NAMES[key] ?? "Message"} provider (delivery update)` };
}

type Person = { name?: string | null; email?: string | null } | null | undefined;

const ADMIN_ONLY_KINDS = new Set<ChangeSourceKind>(["API_KEY", "APP", "INBOUND_WEBHOOK", "SCIM", "ASSIGNMENT_RULE", "IMPORT"]);

function named(prefix: string, label: string | null | undefined) {
  return label ? `${prefix}: ${label}` : `${prefix} (deleted)`;
}

function hrefFor(source: ChangeSource): string | null {
  const id = source.id ? encodeURIComponent(source.id) : null;
  switch (source.kind) {
    case "AUTOMATION": return id ? `/dashboard/automations-v2/${id}` : null;
    case "JOURNEY": return "/dashboard/marketing?tab=journeys";
    case "CAMPAIGN": return id ? `/dashboard/marketing/campaigns/${id}` : null;
    case "WEB_FORM": return id ? `/dashboard/forms/${id}` : null;
    case "VOICE_BOT": return source.botId ?? source.id ? `/dashboard/voice-bots/${encodeURIComponent(String(source.botId ?? source.id))}` : null;
    case "IMPORT":
    case "INBOUND_WEBHOOK": return "/dashboard/settings/integrations";
    case "API_KEY": return "/dashboard/settings/security/api-keys";
    case "APP": return "/dashboard/settings/integrations/marketplace";
    case "SCIM": return "/dashboard/settings/access/provisioning";
    case "ASSIGNMENT_RULE": return "/dashboard/settings/automation/assignment-rules";
    default: return null;
  }
}

function sourceText(source: ChangeSource): string {
  switch (source.kind) {
    case "AUTOMATION": return named("Automation", source.label);
    case "JOURNEY": return named("Journey", source.label);
    case "CAMPAIGN": return named("Campaign", source.label);
    case "WEB_FORM": return source.label ? `Web form: ${source.label}` : "Web form";
    case "IMPORT": return source.label ? `Import: ${source.label}` : "Import";
    case "VOICE_BOT": return named("Voice bot", source.label);
    case "API_KEY": return source.label ? `API key: ${source.label}` : "API key";
    case "APP": return named("App", source.label);
    case "INBOUND_WEBHOOK": return named("Inbound webhook", source.label);
    case "ASSIGNMENT_RULE": return source.label ? `Assignment rule: ${source.label}` : "Assignment rules";
    case "TELEPHONY": return source.label ?? "Phone system (call update)";
    case "MESSAGE_PROVIDER": return source.label ?? "Message provider (delivery update)";
    case "SCIM": return "SCIM";
    case "WEBSITE_TRACKING": return "Website tracking";
    case "RETENTION": return "Data retention policy";
    case "DEMO_DATA": return "Demo data";
    default: return source.label ?? "System";
  }
}

export function describeChangeSource(
  source: ChangeSource | null | undefined,
  person: Person,
  options: { isAdmin?: boolean; impersonator?: Person } = {},
): ChangeActor {
  if (!source || source.kind === "USER") {
    const name = person?.name || person?.email || "Unknown user";
    const impersonator = options.impersonator?.name || options.impersonator?.email;
    return { text: impersonator ? `${impersonator} (as ${name})` : name, href: null, kind: "USER", isPerson: true };
  }
  const href = hrefFor(source);
  const hidden = ADMIN_ONLY_KINDS.has(source.kind) && options.isAdmin === false;
  return { text: sourceText(source), href: hidden ? null : href, kind: source.kind, isPerson: source.kind === "API_KEY" };
}
```
  Note for the test "API key: Zapier" with no options: `isAdmin` undefined keeps the link (the server always passes `isAdmin`; see A7-9).
- [ ] Step 4: run `npx vitest run tests/change-source.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .` and `npm run lint:crm`. No UI yet.


### Task A7-2: Migrations 0162 and 0163: who last changed an activity or note, and indexes for history

**Why:** The feed must show "added by" and "last modified by" on every row of every page without reading the audit log for the summary, and system writes (Plivo, delivery events, automations, forms) need a place to say what made them, because `Activity."createdBy"` and `AuditLog."userId"` must be real users.

**Choice: columns, not "derive from the newest AuditLog row".** Justification:
- Several activity writers insert directly with no CREATE audit row (`createMessageActivity`, automation `add_activity`, the form activity insert); a column records their source at the same statement as the row, so it can't be missing.
- `updatedBy`/`updatedSource` are written in the same `update` as the change, so "last modified" can never disagree with the row, and the summary needs no audit lookup.
- The audit log still holds the full change history (A7-4..A7-8 make every path write one), and A7-15 checks both are written together.

`Activity."updatedBy"` is null for system changes (the source says what did it). `Note` gets the same pair; notes are only created by people, so no `createdSource` on `Note`.

Indexes (0163): the History tab pages by `(createdAt, id)` per record; tombstones are found by the deleted row's link (`before->>'leadId'`, `before->>'opportunityId'`, or a note's `before->>'entityType'`/`'entityId'`). Partial indexes on DELETE rows only are tiny.

**Files:**
- Create `migrations/0162_activity_change_owner.sql`, `migrations/0163_audit_history_indexes.sql`.
- Create `scripts/activity-history-schema-smoke.ts`.

**Interfaces:**
- Produces columns `Activity."createdSource" jsonb`, `Activity."updatedBy" text → User`, `Activity."updatedSource" jsonb`, `Note."updatedBy" text → User`, `Note."updatedSource" jsonb`; indexes `AuditLog_entity_history_idx`, `AuditLog_activity_tombstone_lead_idx`, `AuditLog_activity_tombstone_opportunity_idx`, `AuditLog_note_tombstone_idx`.

- [ ] Step 1: failing test. Create `scripts/activity-history-schema-smoke.ts`:
```ts
/**
 * Local-only check that migrations 0162/0163 are applied (activity-history plan A7-2).
 * Run: npx tsx scripts/activity-history-schema-smoke.ts
 */
import { createRequire } from "module";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const columns = await pool.query(
    `select table_name, column_name, data_type from information_schema.columns
      where table_schema = 'public' and ((table_name = 'Activity' and column_name in ('createdSource', 'updatedBy', 'updatedSource'))
         or (table_name = 'Note' and column_name in ('updatedBy', 'updatedSource')))`,
  );
  const found = new Map(columns.rows.map((row: any) => [`${row.table_name}.${row.column_name}`, row.data_type]));
  for (const [key, type] of [["Activity.createdSource", "jsonb"], ["Activity.updatedBy", "text"], ["Activity.updatedSource", "jsonb"], ["Note.updatedBy", "text"], ["Note.updatedSource", "jsonb"]]) {
    assert.equal(found.get(key), type, `${key} should be ${type}`);
  }
  const indexes = await pool.query(`select indexname from pg_indexes where schemaname = 'public' and tablename = 'AuditLog'`);
  const names = new Set(indexes.rows.map((row: any) => row.indexname));
  for (const name of ["AuditLog_entity_history_idx", "AuditLog_activity_tombstone_lead_idx", "AuditLog_activity_tombstone_opportunity_idx", "AuditLog_note_tombstone_idx"]) {
    assert.ok(names.has(name), `missing index ${name}`);
  }
  const fk = await pool.query(
    `select conname from pg_constraint where conrelid = '"Activity"'::regclass and contype = 'f' and pg_get_constraintdef(oid) like '%("updatedBy")%REFERENCES "User"(id) ON DELETE SET NULL%'`,
  );
  assert.equal(fk.rowCount, 1, "Activity.updatedBy must reference User with on delete set null");
  console.log("activity-history schema smoke: 10 checks passed");
  await pool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
```
- [ ] Step 2: run `npx tsx scripts/activity-history-schema-smoke.ts`. Expected failure: `AssertionError: Activity.createdSource should be jsonb` (undefined).
- [ ] Step 3: implementation.
  Create `migrations/0162_activity_change_owner.sql`:
```sql
-- Activity history plan A7 (2026-12-03): who created and last changed an activity or note, and,
-- when no person did, what did (automation, web form, import, Plivo, email provider...). The
-- shape is src/lib/change-source.ts's ChangeSource. "updatedBy" is null for a system change.
alter table "Activity" add column if not exists "createdSource" jsonb;
alter table "Activity" add column if not exists "updatedBy" text references "User"(id) on delete set null;
alter table "Activity" add column if not exists "updatedSource" jsonb;
alter table "Note" add column if not exists "updatedBy" text references "User"(id) on delete set null;
alter table "Note" add column if not exists "updatedSource" jsonb;

-- Last modified by: the newest UPDATE audit row of activities edited in the app so far.
update "Activity" a
   set "updatedBy" = l."userId",
       "updatedSource" = case when jsonb_typeof(l.metadata->'source') = 'object' then l.metadata->'source' end
  from (select distinct on ("tenantId", "entityId") "tenantId", "entityId", "userId", metadata
          from "AuditLog"
         where "entityType" = 'ACTIVITY' and action = 'UPDATE'
         order by "tenantId", "entityId", "createdAt" desc) l
 where l."tenantId" = a."tenantId" and l."entityId" = a.id and a."updatedBy" is null;

-- What created the CRM's own activities: campaign messages and dialled calls. Automation and
-- journey messages can't be told apart afterwards ("sourceId" is the record, not the
-- automation), so they keep showing the person they ran under until they are sent again.
update "Activity" a
   set "createdSource" = jsonb_build_object('kind', 'CAMPAIGN', 'id', o."sourceId", 'label', c.name)
  from "CommunicationOutbox" o
  left join "MarketingCampaign" c on c.id = o."sourceId" and c."tenantId" = o."tenantId"
 where o."activityId" = a.id and o."tenantId" = a."tenantId" and o."sourceType" = 'MARKETING_CAMPAIGN'
   and a."createdSource" is null;

update "Activity" a
   set "createdSource" = jsonb_build_object('kind', 'TELEPHONY', 'label', initcap(t.provider) || ' (call)', 'callId', t."callId")
  from "TelephonyCallLog" t
 where t."activityId"::text = a.id and t."tenantId"::text = a."tenantId" and t.provider <> 'manual'
   and a."createdSource" is null;
```
  Create `migrations/0163_audit_history_indexes.sql`:
```sql
-- Activity history plan A7 (2026-12-03). The History tab pages a record's audit rows newest first
-- by ("createdAt", id); the Activity tab finds deleted activities and notes (tombstones) by the
-- record they belonged to. DELETE rows are rare, so the partial indexes stay small.
create index if not exists "AuditLog_entity_history_idx"
  on "AuditLog" ("tenantId", "entityType", "entityId", "createdAt" desc, id desc);
create index if not exists "AuditLog_activity_tombstone_lead_idx"
  on "AuditLog" ("tenantId", (before->>'leadId'), "createdAt" desc)
  where action = 'DELETE' and "entityType" = 'ACTIVITY';
create index if not exists "AuditLog_activity_tombstone_opportunity_idx"
  on "AuditLog" ("tenantId", (before->>'opportunityId'), "createdAt" desc)
  where action = 'DELETE' and "entityType" = 'ACTIVITY';
create index if not exists "AuditLog_note_tombstone_idx"
  on "AuditLog" ("tenantId", (before->>'entityType'), (before->>'entityId'), "createdAt" desc)
  where action = 'DELETE' and "entityType" = 'NOTE';
```
  The old `AuditLog_tenantId_entityType_entityId_idx` stays: other readers use it.
- [ ] Step 4: run `npm run db:migrate:local`, then `npx tsx scripts/activity-history-schema-smoke.ts`. Expected: `activity-history schema smoke: 10 checks passed`. Run `npm run db:migrate:local` a second time: it does nothing (every statement is `if not exists`; the backfills only touch null columns).
- [ ] Step 5: Verify. Before deploying, on production (read-only): `select count(*) from "AuditLog";` If it is over ~5 million rows, schedule deploy 2 at a quiet time: 0163 builds the indexes inside the migration transaction and blocks AuditLog writes (every save) while it runs. No UI change.


### Task A7-3: Every audit writer stores where the change came from

**Why:** Five places insert `AuditLog` rows by hand, each with its own `metadata`: `leads-postgres.ts:221-259` (the shared `createAuditLog`, voice bot source only), `opportunities-postgres.ts:532-540` (local copy), `activities-postgres.ts` local `createAuditLog` (`metadata = null`, no transaction client), `automations-postgres.ts:63-70` (`metadata = null`), `forms-postgres.ts:130-145` (`{ source: "FORM" }` string) and `distribution-engine.ts:587-603` (ASSIGN row: `metadata.source` a string, no previous owner, `userId` = the **assignee** when no actor is given). One small writer, `writeAuditRow`, takes the user (with its `changeSource`) and writes the row; the five callers keep their own signatures and call it. System sources also stop tripping the per-user anomaly flag (`flagAuditLogIfAnomalous`, `leads-postgres.ts:264`): a campaign updating 2,000 activities would otherwise flag the stand-in user after 20 writes, and each write costs a Redis round trip.

**Files:**
- Create `src/lib/server/audit-write.ts`.
- Modify `src/lib/repositories/leads-postgres.ts` (`TenantUser.changeSource` type `:25`, `createAuditLog` `:221-259`).
- Modify `src/lib/repositories/opportunities-postgres.ts` (`TenantUser.changeSource` `:25`, `createAuditLog` `:532-540`).
- Modify `src/lib/repositories/activities-postgres.ts` (`TenantUser` `:15-22`, local `createAuditLog`).
- Modify `src/lib/repositories/automations-postgres.ts` (`TenantUser` `:11-17`, `createAuditLog` `:63-70`).
- Modify `src/lib/repositories/forms-postgres.ts` (`createFormAuditLog` `:130-145` and every caller, which after A2-5 are in `writeFormSubmission`, `createOpportunityFromFormModule`, `createActivityFromFormModule`, `upsertTaskFromFormModule`).
- Modify `src/lib/server/distribution-engine.ts` (`writeAssignmentLog` `:561-603` and its two callers `:793`, `:897`).
- Modify `src/lib/server/crm.ts` (`TenantUser` `:30-42`: add `changeSource?: ChangeSource | null; apiKeyId?: string`).
- Create `tests/audit-source.test.ts`.

**Interfaces:**
- Consumes: `auditMetadataFor`, `isSystemSource`, `ChangeSource` (A7-1).
- Produces: `export async function writeAuditRow(user: AuditWriter, row: { action: string; entityType: string; entityId: string; before?: unknown; after?: unknown; diff?: unknown; extraMetadata?: Record<string, unknown> | null }, client?: Queryable): Promise<string>` (returns the new row id). `AuditWriter = { id: string; tenantId: string | null; apiKeyId?; isImpersonating?; impersonatedBy?; changeSource? }`.
- `createFormAuditLog` becomes `createFormAuditLog(client, { tenantId, actorId, action, entityType, entityId, before?, after, diff?, source })`.
- `writeAssignmentLog` input gains `previousOwnerId?: string | null; source?: ChangeSource | null`. The ASSIGN row keeps `userId` and `diff` exactly as today, because the Distribution fairness report reads them (`inbuilt-reports.ts:3395-3420`: `userId` as assignee, `diff.reason`). It now also stores `before = { ownerId: previousOwnerId }` and `metadata.source`.

- [ ] Step 1: failing test. Create `tests/audit-source.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const executeMock = vi.hoisted(() => vi.fn());
const rateLimitMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  execute: executeMock,
  jsonbParam: (value: unknown) => value,
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({}) }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: rateLimitMock }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  customFieldInputOf: () => null,
  customFieldsByRecord: vi.fn(async () => new Map()),
  saveCustomFieldValues: vi.fn(async () => []),
  customFieldFilterColumns: vi.fn(async () => new Map()),
  loadCustomFieldValues: vi.fn(async () => Object.assign(new Map(), { labels: {} })),
}));

import { writeAuditRow } from "@/lib/server/audit-write";

const auditInsert = () => executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AuditLog"'))!;

describe("writeAuditRow", () => {
  beforeEach(() => {
    executeMock.mockReset().mockResolvedValue(1);
  });

  it("stores the source in metadata", async () => {
    await writeAuditRow(
      { id: "u1", tenantId: "t1", changeSource: { kind: "AUTOMATION", id: "a1", label: "Welcome" } },
      { action: "UPDATE", entityType: "LEAD", entityId: "l1", before: { status: "NEW" }, after: { status: "CONTACTED" }, diff: { status: { before: "NEW", after: "CONTACTED" } } },
    );
    const [sql, values] = auditInsert();
    expect(sql).toContain('"userId"');
    expect(values[1]).toBe("t1");
    expect(values[2]).toBe("u1");
    expect(values[3]).toBe("UPDATE");
    expect(values[9]).toEqual({ source: { kind: "AUTOMATION", id: "a1", label: "Welcome" } });
  });

  it("keeps apiKeyId and merges extra metadata", async () => {
    await writeAuditRow({ id: "u1", tenantId: "t1", apiKeyId: "k1" }, { action: "ASSIGN", entityType: "LEAD", entityId: "l1", extraMetadata: { ruleId: "r1" } });
    expect(auditInsert()[1][9]).toEqual({ apiKeyId: "k1", ruleId: "r1" });
  });

  it("writes null metadata for a plain person", async () => {
    await writeAuditRow({ id: "u1", tenantId: "t1" }, { action: "CREATE", entityType: "NOTE", entityId: "n1", after: { content: "x" } });
    expect(auditInsert()[1][9]).toBeNull();
  });
});

describe("createAuditLog anomaly flag", () => {
  beforeEach(() => {
    executeMock.mockReset().mockResolvedValue(1);
    rateLimitMock.mockReset().mockResolvedValue({ allowed: true });
  });

  it("checks people", async () => {
    const { createAuditLog } = await import("@/lib/repositories/leads-postgres");
    await createAuditLog({ id: "u1", tenantId: "t1" }, "UPDATE", "LEAD", "l1", null, null, null);
    expect(rateLimitMock).toHaveBeenCalledTimes(1);
  });

  it("skips system sources", async () => {
    const { createAuditLog } = await import("@/lib/repositories/leads-postgres");
    await createAuditLog({ id: "u1", tenantId: "t1", changeSource: { kind: "MESSAGE_PROVIDER", channel: "EMAIL" } }, "UPDATE", "ACTIVITY", "a1", null, null, null);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(auditInsert()[1][9]).toEqual({ source: { kind: "MESSAGE_PROVIDER", channel: "EMAIL" } });
  });
});
```
- [ ] Step 2: run `npx vitest run tests/audit-source.test.ts`. Expected failure: `Failed to resolve import "@/lib/server/audit-write"`.
- [ ] Step 3: implementation.
  1. Create `src/lib/server/audit-write.ts`:
```ts
import { randomUUID } from "crypto";
import { execute, type Queryable } from "@/lib/db/query";
import { auditMetadataFor, type ChangeSource } from "@/lib/change-source";

export type AuditWriter = {
  id: string;
  tenantId: string | null;
  apiKeyId?: string | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  // What made the change when no person did (activity-history plan A7). See change-source.ts.
  changeSource?: ChangeSource | null;
};

// The one insert into "AuditLog" for record changes. "userId" must be a real user (FK); for a
// system change it is the stand-in the caller resolved (resolveAutomationActor, the record's
// owner...) and metadata.source says what really did it. Pass `client` inside a transaction.
export async function writeAuditRow(
  user: AuditWriter,
  row: { action: string; entityType: string; entityId: string; before?: unknown; after?: unknown; diff?: unknown; extraMetadata?: Record<string, unknown> | null },
  client?: Queryable,
) {
  const base = auditMetadataFor(user);
  const metadata = base || row.extraMetadata ? { ...(base ?? {}), ...(row.extraMetadata ?? {}) } : null;
  const id = randomUUID();
  await execute(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [id, user.tenantId, user.id, row.action, row.entityType, row.entityId, row.before ?? null, row.after ?? null, row.diff ?? null, metadata, new Date().toISOString()],
    client,
  );
  return id;
}
```
  2. `leads-postgres.ts`: import `{ isSystemSource, type ChangeSource } from "@/lib/change-source"` and `{ writeAuditRow } from "@/lib/server/audit-write"`. In `TenantUser` replace the `changeSource?: { kind: "VOICE_BOT"; … }` line with `changeSource?: ChangeSource | null;` (keep the comment, reworded: "Who really made a change done under this user (automation, form, import, voice bot...); see change-source.ts."). Replace the body of `createAuditLog` after the comment block with:
```ts
  const id = await writeAuditRow(user, { action, entityType, entityId, before, after, diff }, client);
  // Per-user anomaly flags are about people; a campaign or provider updating thousands of rows
  // under one stand-in user isn't an anomaly (activity-history plan A7).
  if (isSystemSource(user.changeSource)) return;
  await flagAuditLogIfAnomalous(id, user.id, action, client).catch(() => undefined);
```
  3. `opportunities-postgres.ts`: same `TenantUser.changeSource` type change; replace the local `createAuditLog` body with
```ts
  await writeAuditRow(user, { action, entityType: "OPPORTUNITY", entityId, before, after, diff }, tx);
```
  4. `activities-postgres.ts`: add to `TenantUser`: `apiKeyId?: string; isImpersonating?: boolean; impersonatedBy?: string | null; changeSource?: ChangeSource | null;`. Replace the local `createAuditLog` with:
```ts
async function createAuditLog(user: TenantUser, action: string, entityId: string, before: unknown, after: unknown, diff: unknown, client?: Queryable) {
  await writeAuditRow(user, { action, entityType: "ACTIVITY", entityId, before, after, diff }, client);
}
```
  5. `automations-postgres.ts`: add `apiKeyId?: string; changeSource?: ChangeSource | null;` to `TenantUser`; replace the local `createAuditLog` body with `await writeAuditRow(user, { action, entityType, entityId, before, after, diff }, client);`.
  6. `forms-postgres.ts`: replace `createFormAuditLog` with:
```ts
// Audit rows of a form submission: "userId" is the form's default owner / an active user
// (resolveFormActorId); metadata.source names the form (activity-history plan A7).
async function createFormAuditLog(
  client: Queryable | undefined,
  row: { tenantId: string; actorId: string | null; action: string; entityType: string; entityId: string; before?: unknown; after: unknown; diff?: unknown; source: ChangeSource },
) {
  if (!row.actorId) return;
  await bestEffort(client, "form_audit", () =>
    writeAuditRow({ id: row.actorId!, tenantId: row.tenantId, changeSource: row.source }, row, client),
  );
}
```
  (`bestEffort` is A3-1's savepoint helper in `src/lib/db/transaction-safety.ts`, which A2-3 already uses in this file; check its argument order there and match it. The old `.catch(() => undefined)` on a transaction client would abort the whole submission on failure.) Update each caller to the object form, passing `source: input.source` (A7-7 adds `source` to the inputs; until then pass `{ kind: "WEB_FORM", id: form.id, label: form.name }` where `form` is in scope).
  7. `distribution-engine.ts`, `writeAssignmentLog`: add to its input type `previousOwnerId?: string | null; source?: ChangeSource | null;`, and replace the `insert into "AuditLog"` call with:
```ts
  // "userId" and diff stay as before: the distribution fairness report reads them
  // (inbuilt-reports.ts). The record's history reads before.ownerId and metadata.source.
  await writeAuditRow(
    { id: input.actorId ?? input.assignedUserId, tenantId: input.tenantId, changeSource: input.source ?? null },
    {
      action: "ASSIGN",
      entityType: input.entityType,
      entityId: input.entityId,
      before: { ownerId: input.previousOwnerId ?? null },
      after: { ownerId: input.assignedUserId },
      diff: { ruleId: input.ruleId, strategy: input.strategy, reason: input.reason, assignedById: input.assignedById ?? null },
    },
    client,
  );
```
  In `distributeRecord` (`:780-806`, or A2-1's version), read the previous owner inside the transaction before the `update`, and pass the rule:
```ts
      const previous = await queryOne<{ ownerId: string | null }>(`select "ownerId" from ${table} where "tenantId" = $1 and id = $2 for update`, [tenantId, entityId], client);
      // ...existing update...
      const ruleName = resolved.trace.find((step) => step.ruleId === resolved.result.ruleId)?.ruleName ?? null;
      await writeAssignmentLog({
        // ...existing fields...
        previousOwnerId: previous?.ownerId ?? null,
        source: { kind: "ASSIGNMENT_RULE", id: resolved.result.ruleId, label: ruleName },
      }, client);
```
  In the manual reassignment caller (`:897`) add `previousOwnerId` (already computed as `previousOwnerId`) and no `source` (a person did it).
- [ ] Step 4: run `npx vitest run tests/audit-source.test.ts tests/leads-postgres.test.ts tests/opportunities-postgres.test.ts tests/activities-postgres.test.ts`. Expected: all pass. If a test asserted `metadata` was `null` at a specific index for a voice bot row, it now gets the same object (unchanged shape).
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. `/usr/bin/grep -rn 'insert into "AuditLog"' src` no longer lists `leads-postgres.ts`, `opportunities-postgres.ts`, `activities-postgres.ts`, `automations-postgres.ts`, `forms-postgres.ts` or `distribution-engine.ts` (the remaining hits are unrelated writers and `audit-write.ts`; A7-8 adds one in `stages-postgres.ts`). Run `npx tsx scripts/duplicate-rules-smoke.ts` (touches assignment) on the local DB. No UI change yet.


### Task A7-4: Activities record who or what created and last changed them

> **Amended after owner A7 decision 3 (2026-12-04):** when the retention policy clears an activity's notes:
> - set "last modified" to the source "Data retention policy";
> - **also** write an audit row whose diff records only that the field was cleared, as `{ notes: { before: null, after: null, cleared: true } }` with no old text, and with `metadata.source` = retention;
> - the History builder (A7-9) shows it as "Notes cleared by Data retention policy".
>
> The erased text must never be stored in the audit row. Add a test asserting the audit row's `before` and `diff` contain no trace of the original notes.

**Why:** Requirement 4 ("every item has an owner and timestamp, even for system changes") and the "last modified by" line. Today:
- `updateActivityForTenant` (`activities-postgres.ts`) reads the row outside a transaction, writes the audit row after the update on a different connection, diffs core fields only (custom field edits are invisible), and stores no source.
- Four writers change activities with raw SQL and no audit row: the phone-system callback (`telephony-webhook.ts:332`, outcome + regenerated notes), the Plivo recording note (`plivo.ts:403`), message delivery events (`updateMessageActivityForEvent`, last statement), and retention (`retention-postgres.ts:165`, clears notes).
- `hydrateActivities` resolves audit authors only from activity creators, so an editor who didn't create the activity is "Unknown User".

One helper, `applyActivitySystemChange`, makes every CRM-made change the same way: lock the row, skip no-op changes, write the columns plus `updatedBy = null` and `updatedSource`, and write an UPDATE audit row with the source and a before/after diff. Retention is the exception: it clears notes in bulk to remove personal data, so it records only `updatedSource` (an audit row would keep a copy of what was erased).

**Files:**
- Modify `src/lib/repositories/activities-postgres.ts`: `ACTIVITY_COLUMNS`, `createActivityForTenant`, the `diff` function (becomes exported `activityDiff`), `updateActivityForTenant`, `hydrateActivities` (audit authors), `createMessageActivity` (input `changeSource`), `updateMessageActivityForEvent`; add `applyActivitySystemChange`.
- Modify `src/lib/server/telephony-webhook.ts` (`syncCallActivity`, `:326-351`).
- Modify `src/lib/server/plivo.ts` (`savePlivoRecording` → `syncActivity`, `:400-406`).
- Modify `src/lib/server/voice-bot-calls.ts` (`:832`, the bot's activity).
- Modify `src/lib/server/crm.ts` (`createTelephonyCallLogForTenant`, `:2254`).
- Modify `src/lib/repositories/retention-postgres.ts` (`:165`).
- Create `tests/activity-change-tracking.test.ts`; modify `tests/activities-postgres.test.ts` (add a `withTransaction` mock).

**Interfaces:**
- Consumes: `ChangeSource`, `userIdForWrite`, `telephonySource`, `messageProviderSource`, `cleanSource` (A7-1); migration 0162 columns (A7-2); `writeAuditRow` via the local `createAuditLog` (A7-3).
- Produces (exported from `activities-postgres.ts`):
  - `activityDiff(before, after): Record<string, { before; after }> | null`: core fields plus `customFields.<key>`.
  - `applyActivitySystemChange(input: { tenantId: string; activityId: string; patch?: Partial<Record<"outcome" | "notes" | "completedAt" | "slaStatus", unknown>>; appendNote?: { text: string; unlessContains: string } | null; source: ChangeSource; actorId?: string | null }, client?: Queryable): Promise<boolean>` (true when something changed).
  - `createMessageActivity` input gains `changeSource?: ChangeSource | null`.
  - Activity rows returned by list/create/update now include `createdSource`, `updatedBy`, `updatedSource`.

- [ ] Step 1: failing test. Create `tests/activity-change-tracking.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.hoisted(() => vi.fn());
const queryOneMock = vi.hoisted(() => vi.fn());
const executeMock = vi.hoisted(() => vi.fn());
const customValues = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));

vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, execute: executeMock, jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({ tx: true }) }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ listOpportunityTypesForTenant: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/report-rollups", () => ({ invalidateReportRollupsForTenant: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  loadCustomFieldValues: customValues.load,
  saveCustomFieldValues: customValues.save,
}));

const row = {
  id: "act-1", tenantId: "t1", typeId: "type-1", leadId: "lead-1", opportunityId: null, outcome: "FOLLOW_UP_NEEDED",
  notes: "Called, no answer", dueAt: null, completedAt: null, slaStatus: "PENDING", slaTarget: null, isRecurring: false,
  recurrenceRule: null, seriesId: null, createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z",
  createdBy: "creator-1", createdSource: null, updatedBy: null, updatedSource: null,
};
const priya = { id: "priya", tenantId: "t1", role: { permissions: { recordAccess: "ALL" } } };
const audits = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AuditLog"'));
const customMap = (values: Record<string, unknown>) => Object.assign(new Map([["act-1", values]]), { labels: {} });

beforeEach(() => {
  queryMock.mockReset().mockResolvedValue([]);
  queryOneMock.mockReset();
  executeMock.mockReset().mockResolvedValue(1);
  customValues.load.mockReset();
  customValues.save.mockReset().mockResolvedValue([]);
});

describe("updateActivityForTenant (A7-4)", () => {
  it("locks the row, records who changed it, and audits core and custom fields on the transaction", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Activity"')) return { ...row, outcome: "SUCCESS", updatedBy: "priya" };
      if (text.includes('from "ActivityType"')) return { id: "type-1", isSystem: false, systemKey: null };
      if (text.includes('from "Activity"')) return row;
      if (text.includes('from "ObjectDefinition"')) return { id: "obj" };
      return null;
    });
    customValues.load.mockResolvedValueOnce(customMap({ course: "BBA" })).mockResolvedValueOnce(customMap({ course: "MBA" }));

    const { updateActivityForTenant } = await import("@/lib/repositories/activities-postgres");
    await updateActivityForTenant(priya, "act-1", { outcome: "SUCCESS", customFields: { course: "MBA" } });

    expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes("for update") && call[2]?.tx)).toBe(true);
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(String(update[0])).toContain('"updatedBy" = $');
    expect(String(update[0])).toContain('"updatedSource" = $');
    expect(update[1]).toContain("priya");
    expect(update[2]).toEqual({ tx: true });
    const [audit] = audits();
    expect(audit[2]).toEqual({ tx: true });
    expect(audit[1][8]).toEqual({
      outcome: { before: "FOLLOW_UP_NEEDED", after: "SUCCESS" },
      "customFields.course": { before: "BBA", after: "MBA" },
    });
  });

  it("writes nothing when the save changes nothing", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "ActivityType"')) return { id: "type-1", isSystem: false, systemKey: null };
      if (text.includes('from "Activity"')) return row;
      return null;
    });
    customValues.load.mockResolvedValue(customMap({}));
    const { updateActivityForTenant } = await import("@/lib/repositories/activities-postgres");
    await updateActivityForTenant(priya, "act-1", { outcome: "FOLLOW_UP_NEEDED", notes: "Called, no answer" });
    expect(queryOneMock.mock.calls.some((call) => String(call[0]).startsWith('update "Activity"'))).toBe(false);
    expect(audits()).toHaveLength(0);
  });
});

describe("createActivityForTenant (A7-4)", () => {
  it("stores what created the activity", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('insert into "Activity"')) return { ...row, createdSource: { kind: "TELEPHONY", label: "Plivo (call)" } };
      if (text.includes('from "ObjectDefinition"')) return { id: "obj" };
      return null;
    });
    customValues.load.mockResolvedValue(customMap({}));
    const { createActivityForTenant } = await import("@/lib/repositories/activities-postgres");
    await createActivityForTenant({ ...priya, changeSource: { kind: "TELEPHONY", label: "Plivo (call)" } }, { typeId: "type-1", leadId: "lead-1" }, { system: true });
    const insert = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('insert into "Activity"'))!;
    expect(String(insert[0])).toContain('"createdSource"');
    expect(insert[1]).toContainEqual({ kind: "TELEPHONY", label: "Plivo (call)" });
  });
});

describe("applyActivitySystemChange (A7-4)", () => {
  it("writes the change with its source and an audit row under the activity's creator", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Activity"')) return { ...row, outcome: "DELIVERED" };
      if (text.includes("for update")) return { ...row, outcome: "SENT" };
      return null;
    });
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    const changed = await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", patch: { outcome: "DELIVERED" }, source: { kind: "MESSAGE_PROVIDER", channel: "EMAIL", label: "Email provider (delivery update)" } });
    expect(changed).toBe(true);
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(String(update[0])).toContain('"updatedBy" = null');
    expect(update[1]).toContainEqual({ kind: "MESSAGE_PROVIDER", channel: "EMAIL", label: "Email provider (delivery update)" });
    const [audit] = audits();
    expect(audit[1][2]).toBe("creator-1");
    expect(audit[1][8]).toEqual({ outcome: { before: "SENT", after: "DELIVERED" } });
    expect(audit[1][9]).toEqual({ source: { kind: "MESSAGE_PROVIDER", channel: "EMAIL", label: "Email provider (delivery update)" } });
  });

  it("does nothing when the value is already there", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("for update") ? { ...row, outcome: "DELIVERED" } : null));
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    expect(await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", patch: { outcome: "DELIVERED" }, source: { kind: "MESSAGE_PROVIDER" } })).toBe(false);
    expect(audits()).toHaveLength(0);
  });

  it("appends a note once", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Activity"')) return { ...row, notes: "Called, no answer\nRecording available in CRM (Plivo ID: R1)" };
      if (text.includes("for update")) return row;
      return null;
    });
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", appendNote: { text: "Recording available in CRM (Plivo ID: R1)", unlessContains: "Plivo ID: R1" }, source: { kind: "TELEPHONY", label: "Plivo (call update)" } });
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(update[1][0]).toBe("Called, no answer\nRecording available in CRM (Plivo ID: R1)");

    queryOneMock.mockReset().mockImplementation(async (sql: string) => (String(sql).includes("for update") ? { ...row, notes: "x\nRecording available in CRM (Plivo ID: R1)" } : null));
    expect(await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", appendNote: { text: "Recording available in CRM (Plivo ID: R1)", unlessContains: "Plivo ID: R1" }, source: { kind: "TELEPHONY" } })).toBe(false);
  });

  it("refuses columns a system change may not touch", async () => {
    queryOneMock.mockResolvedValue(row);
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    await expect(applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", patch: { leadId: "other" } as any, source: { kind: "SYSTEM" } })).rejects.toThrow("ACTIVITY_SYSTEM_CHANGE_COLUMN:leadId");
  });
});
```
  In `tests/activities-postgres.test.ts`, below the existing `vi.mock("@/lib/repositories/opportunities-postgres", …)`, add:
```ts
// A7-4: activity updates run in a transaction; the stand-in client is ignored by the query mocks.
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({}) }));
```
- [ ] Step 2: run `npx vitest run tests/activity-change-tracking.test.ts`. Expected failures: no `for update` read, no `"updatedBy"` in the update SQL, the audit diff lacks `customFields.course`, `applyActivitySystemChange` is not a function, the insert has no `"createdSource"`.
- [ ] Step 3: implementation in `src/lib/repositories/activities-postgres.ts`.
  1. Imports: `import { withTransaction } from "@/lib/db/transaction";` and `import { cleanSource, messageProviderSource, userIdForWrite, type ChangeSource } from "@/lib/change-source";`.
  2. `ACTIVITY_COLUMNS`: append `, "createdSource", "updatedBy", "updatedSource"`.
  3. Replace the private `diff` function with:
```ts
// Fields an activity's history shows. Custom fields are compared by key as "customFields.<key>"
// (the same convention as leads), so a custom field edit is part of the same history entry.
const ACTIVITY_HISTORY_FIELDS = ["typeId", "leadId", "opportunityId", "outcome", "notes", "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule"];

function comparable(value: unknown) {
  if (value instanceof Date) return value.toISOString();
  if (value === undefined || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const time = new Date(value).getTime();
    if (!Number.isNaN(time)) return new Date(time).toISOString();
  }
  return value;
}

function sameValue(a: unknown, b: unknown) {
  return JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));
}

export function activityDiff(before: Record<string, any>, after: Record<string, any>) {
  const result: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of ACTIVITY_HISTORY_FIELDS) {
    if (!sameValue(before[key], after[key])) result[key] = { before: comparable(before[key]), after: comparable(after[key]) };
  }
  const customKeys = new Set([...Object.keys(before.customFields ?? {}), ...Object.keys(after.customFields ?? {})]);
  for (const key of customKeys) {
    const was = before.customFields?.[key] ?? null;
    const now = after.customFields?.[key] ?? null;
    if (!sameValue(was, now)) result[`customFields.${key}`] = { before: was, after: now };
  }
  return Object.keys(result).length ? result : null;
}

function historySnapshot(row: Record<string, any>, customFields: Record<string, unknown> = {}) {
  return { ...Object.fromEntries(ACTIVITY_HISTORY_FIELDS.map((key) => [key, comparable(row[key])])), customFields };
}
```
  4. In `createActivityForTenant`, add `"createdSource"` to the column list and `$12` to the values, passing `cleanSource(user.changeSource)` as the 12th value:
```ts
    `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule", "seriesId", "createdBy", "createdAt", "updatedAt", "createdSource")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, null, 'PENDING', null, false, null, null, $10, $11, $11, $12)
     returning ${ACTIVITY_COLUMNS}`,
```
  5. Replace `updateActivityForTenant` from `const columns = Object.keys(patch);` down to and including `await createAuditLog(user, "UPDATE", …)` with the transaction below, and build `patch` **without** `updatedAt` (change `const patch: Record<string, unknown> = { updatedAt: … }` to `const patch: Record<string, unknown> = {};`; the system-type loop's `key === "updatedAt"` check becomes dead and can go):
```ts
  const typeId = (patch.typeId as string | undefined) ?? existing.typeId;
  const customInput = customFieldInput(user, payload, typeId);
  // Activity history plan A7-4: the row is read locked inside the transaction, so the audit diff
  // compares against what is really there; the audit row commits with the change; custom field
  // edits are part of the same history entry; a save that changes nothing writes nothing.
  const activity = await withTransaction(user as any, async (client) => {
    const keyValues: unknown[] = user.tenantId ? [id, user.tenantId] : [id];
    const tenantSql = user.tenantId ? '"tenantId" = $2' : '"tenantId" is null';
    const locked = await queryOne<any>(`select ${ACTIVITY_COLUMNS} from "Activity" where id = $1 and ${tenantSql} for update`, keyValues, client);
    if (!locked) throw new Error("ACTIVITY_NOT_FOUND");
    const load = async () => (user.tenantId ? (await loadCustomFieldValues(user.tenantId, "ACTIVITY", [id], client)).get(id) ?? {} : {});
    const customBefore = await load();
    if (user.tenantId && customInput) await saveCustomFieldValues(user.tenantId, "ACTIVITY", id, typeId, customInput, client);
    const customAfter = customInput ? await load() : customBefore;
    const changedColumns = Object.keys(patch).filter((column) => !sameValue(locked[column], patch[column]));
    const before = historySnapshot(locked, customBefore);
    if (!changedColumns.length && !activityDiff(before, historySnapshot(locked, customAfter))) return locked;

    const values: unknown[] = [];
    const assignments = changedColumns.map((column) => {
      values.push(patch[column]);
      return `"${column}" = $${values.length}`;
    });
    for (const [column, value] of [["updatedAt", new Date().toISOString()], ["updatedBy", userIdForWrite(user)], ["updatedSource", cleanSource(user.changeSource)]] as const) {
      values.push(value);
      assignments.push(`"${column}" = $${values.length}`);
    }
    values.push(id);
    const idIndex = values.length;
    let tenantClause = '"tenantId" is null';
    if (user.tenantId) {
      values.push(user.tenantId);
      tenantClause = `"tenantId" = $${values.length}`;
    }
    const updated = await queryOne<any>(
      `update "Activity" set ${assignments.join(", ")} where id = $${idIndex} and ${tenantClause} returning ${ACTIVITY_COLUMNS}`,
      values,
      client,
    );
    if (!updated) throw new Error("ACTIVITY_NOT_FOUND");
    const after = historySnapshot(updated, customAfter);
    await createAuditLog(user, "UPDATE", id, before, after, activityDiff(before, after), client);
    return updated;
  });
  const [hydrated] = await hydrateActivities(user, [activity]);
```
  Keep everything after (automations, webhooks, app event, NBA, rollups, return) as it is.
  6. Add below `updateActivityForTenant`:
```ts
const SYSTEM_CHANGE_COLUMNS = new Set(["outcome", "notes", "completedAt", "slaStatus"]);

// A change the CRM makes to an activity on its own: a call's status from the phone system, a
// recording note, a message's delivery status. Written like an edit in the app (locked row, an
// audit row with a before/after diff) but by its source: "updatedBy" is null and "updatedSource"
// says what did it. The audit row's "userId" is the activity's creator (it must be a real user).
// No-op changes write nothing, so repeated provider callbacks don't add history entries.
export async function applyActivitySystemChange(
  input: {
    tenantId: string;
    activityId: string;
    patch?: Record<string, unknown>;
    appendNote?: { text: string; unlessContains: string } | null;
    source: ChangeSource;
    actorId?: string | null;
  },
  client?: Queryable,
) {
  const locked = await queryOne<any>(
    `select ${ACTIVITY_COLUMNS} from "Activity" where id = $1 and "tenantId" = $2 for update`,
    [input.activityId, input.tenantId],
    client,
  );
  if (!locked) return false;
  const next: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(input.patch ?? {})) {
    if (!SYSTEM_CHANGE_COLUMNS.has(column)) throw new Error(`ACTIVITY_SYSTEM_CHANGE_COLUMN:${column}`);
    if (!sameValue(locked[column], value)) next[column] = value ?? null;
  }
  if (input.appendNote) {
    const current = String(next.notes ?? locked.notes ?? "");
    if (!current.includes(input.appendNote.unlessContains)) next.notes = [current || null, input.appendNote.text].filter(Boolean).join("\n");
  }
  if (!Object.keys(next).length) return false;
  const source = cleanSource(input.source);
  const values: unknown[] = Object.values(next);
  const assignments = Object.keys(next).map((column, index) => `"${column}" = $${index + 1}`);
  values.push(source, input.activityId, input.tenantId);
  const updated = await queryOne<any>(
    `update "Activity" set ${assignments.join(", ")}, "updatedAt" = now(), "updatedBy" = null, "updatedSource" = $${values.length - 2}
      where id = $${values.length - 1} and "tenantId" = $${values.length}
      returning ${ACTIVITY_COLUMNS}`,
    values,
    client,
  );
  if (!updated) return false;
  const actorId = input.actorId ?? locked.createdBy ?? null;
  if (actorId) {
    const before = historySnapshot(locked);
    const after = historySnapshot(updated);
    await createAuditLog({ id: actorId, tenantId: input.tenantId, changeSource: source }, "UPDATE", input.activityId, before, after, activityDiff(before, after), client);
  }
  return true;
}
```
  7. `hydrateActivities`: audit authors who didn't create the activity show as "Unknown User" today. Replace the `rowsByIds("User", …, userIds)` entry of the `Promise.all` with `Promise.resolve([] as any[])`, and after the `Promise.all` add:
```ts
  const authorIds = [...new Set([...userIds, ...activities.map((item) => item.updatedBy), ...audits.map((entry: any) => entry.userId)].filter(Boolean))];
  const users = await rowsByIds("User", "id, name, email", authorIds, user.tenantId);
```
  (rename the destructured `users` in the `Promise.all` to `_users`).
  8. `createMessageActivity`: add `changeSource?: ChangeSource | null;` to the input type. Add `"createdSource"` to the insert columns and a `$10` value:
```ts
      // What sent it: the automation, journey or campaign (A7-6), else the person (createdBy).
      cleanSource(input.changeSource) ?? (input.sourceType === "MARKETING_CAMPAIGN" && input.sourceId ? { kind: "CAMPAIGN", id: input.sourceId, label: null } : null),
```
  (add `sourceId?: string | null` to the input type; `communications.ts:904` passes `sourceId: row.sourceId`.)
  9. `updateMessageActivityForEvent`: select the channel too (`select a.id as "activityId", a.outcome, o.channel from …`) and replace the final `execute(update "Activity" …)` with:
```ts
  await applyActivitySystemChange(
    { tenantId, activityId: current.activityId, patch: { outcome: next }, source: messageProviderSource(current.channel) },
    client,
  );
```
  10. `src/lib/server/telephony-webhook.ts`, `syncCallActivity`: import `{ applyActivitySystemChange }` from `@/lib/repositories/activities-postgres` and `{ telephonySource }` from `@/lib/change-source`. Replace the `if (activityId) { await execute(update "Activity" …) }` branch with:
```ts
      if (activityId) {
        await applyActivitySystemChange({
          tenantId, activityId,
          patch: { outcome: status === "completed" ? "SUCCESS" : status, notes },
          source: telephonySource(provider, "update", callId),
        });
      } else {
```
  and in the create call pass `{ ...actor, changeSource: telephonySource(provider, "create", callId) }` instead of `actor`.
  11. `src/lib/server/plivo.ts`, `syncActivity`:
```ts
  const syncActivity = async () => {
    if (!call.activityId) return;
    await applyActivitySystemChange({
      tenantId, activityId: call.activityId,
      appendNote: { text: activityNote, unlessContains: `Plivo ID: ${recordingId}` },
      source: telephonySource("plivo", "update", callId),
    });
  };
```
  12. `src/lib/server/voice-bot-calls.ts:832`: pass `{ ...actor, changeSource: { kind: "VOICE_BOT", label: bot.name, botId: bot.id, callId: call.id } } as any` to `createActivityForTenant`. Leave the `completedAt`/`slaStatus` update on the next line as it is and add above it: `// Part of logging the bot's activity, not a later change: "updatedBy"/"updatedSource" stay empty.`
  13. `src/lib/server/crm.ts`, `createTelephonyCallLogForTenant`: when `input.provider` is set and isn't `"manual"`, pass `{ ...user, changeSource: telephonySource(String(input.provider), "create", input.callId ? String(input.callId) : null) }` to `createActivityForTenant`; a manually logged call stays the person's.
  14. `src/lib/repositories/retention-postgres.ts:165`: change the CLEAR_ACTIVITY_NOTES statement to
```ts
      : item.action === "CLEAR_ACTIVITY_NOTES" ? `update "Activity" a set notes = null, "updatedAt" = ${next}, "updatedBy" = null, "updatedSource" = '{"kind":"RETENTION"}'::jsonb where ${item.where}`
```
  and add a comment: no audit row on purpose; it would keep a copy of the notes being erased.
- [ ] Step 4: run `npx vitest run tests/activity-change-tracking.test.ts tests/activities-postgres.test.ts tests/system-activities.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. `/usr/bin/grep -rn 'update "Activity"' src` lists only `activities-postgres.ts`, `automations-postgres.ts` (A7-6 changes it), `retention-postgres.ts` and `voice-bot-calls.ts` (creation step). Real DB: `npx tsx scripts/activity-scope-smoke.ts` and `npx tsx scripts/system-activity-smoke.ts` still pass. Manual (after A7-13): edit an activity's outcome and a custom field on the Activities list; on the lead's Activity tab the row's "Last modified" is you and its history shows both fields.


### Task A7-5: Note edits, pins and deletes are audited (a delete leaves a tombstone)

**Why:** Requirements 7 and 8. `updateNoteForTenant`, `toggleNotePinForTenant` and `deleteNoteForTenant` (`src/lib/server/crm.ts:680-735`) write no audit row; a delete leaves nothing, and `DELETE /api/notes/[id]` answers 200 even when nothing was deleted (someone else's note). Each now runs in a transaction: lock (or delete … returning) the row, write it, and write an audit row with the before snapshot, so the feed can show the note's change history and a "Note deleted by …" tombstone with its last content. The database part moves to a small repository so it can be unit tested without `crm.ts`'s imports; the record-visibility checks stay in `crm.ts`.

**Files:**
- Create `src/lib/repositories/notes-postgres.ts`.
- Modify `src/lib/server/crm.ts` (`updateNoteForTenant`, `deleteNoteForTenant`, `toggleNotePinForTenant` delegate; `listNotesForTenant` selects the new columns).
- Modify `src/app/api/notes/[id]/route.ts` (404 for `NOTE_NOT_FOUND` on PATCH and DELETE).
- Create `tests/note-audit.test.ts`.

**Interfaces:**
- Consumes: `createAuditLog(user, action, entityType, entityId, before, after, diff, client)` from `leads-postgres.ts` (A7-3 version: source in metadata, anomaly flag for people); `userIdForWrite`, `cleanSource` (A7-1); 0162's `Note."updatedBy"`/`"updatedSource"`.
- Produces (`notes-postgres.ts`): `NOTE_COLUMNS`; `updateNoteContent(user, noteId, content)`; `setNotePinned(user, noteId, pinned)`; `deleteNote(user, noteId)`. Each throws `NOTE_NOT_FOUND`. Audit rows: `UPDATE`/`NOTE` with diff `{ content }` or `{ isPinned }`; `DELETE`/`NOTE` with `before` = the full row (including `entityType`, `entityId`, `authorId`, `content`), `after = null`.
- Route: `PATCH`/`DELETE /api/notes/[id]` → 404 `{ message: "Note not found" }` when the note isn't the caller's (unchanged rule: only the author edits or deletes).

- [ ] Step 1: failing test. Create `tests/note-audit.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryOneMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: queryOneMock, execute: vi.fn(async () => 1) }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({ tx: true }) }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ createAuditLog: auditMock }));

import { deleteNote, setNotePinned, updateNoteContent } from "@/lib/repositories/notes-postgres";

const note = { id: "n1", tenantId: "t1", entityType: "LEAD", entityId: "lead-1", content: "Wants hostel info", authorId: "priya", isPinned: false, createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z", updatedBy: null, updatedSource: null };
const priya = { id: "priya", tenantId: "t1" };

beforeEach(() => {
  queryOneMock.mockReset();
  auditMock.mockReset().mockResolvedValue(undefined);
});

describe("note audit (A7-5)", () => {
  it("audits an edit with before/after on the transaction and records who changed it", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).startsWith('update "Note"') ? { ...note, content: "Wants hostel and fee info", updatedBy: "priya" } : note));
    await updateNoteContent(priya, "n1", "Wants hostel and fee info");
    expect(String(queryOneMock.mock.calls[0][0])).toContain("for update");
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Note"'))!;
    expect(String(update[0])).toContain('"updatedBy" = $');
    expect(update[1]).toContain("priya");
    expect(auditMock).toHaveBeenCalledWith(priya, "UPDATE", "NOTE", "n1", note, expect.objectContaining({ content: "Wants hostel and fee info" }), { content: { before: "Wants hostel info", after: "Wants hostel and fee info" } }, { tx: true });
  });

  it("does not write when the content is unchanged", async () => {
    queryOneMock.mockResolvedValue(note);
    await updateNoteContent(priya, "n1", "Wants hostel info");
    expect(queryOneMock.mock.calls.some((call) => String(call[0]).startsWith('update "Note"'))).toBe(false);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("refuses someone else's note", async () => {
    queryOneMock.mockResolvedValue(null);
    await expect(updateNoteContent(priya, "n1", "x")).rejects.toThrow("NOTE_NOT_FOUND");
    await expect(deleteNote(priya, "n1")).rejects.toThrow("NOTE_NOT_FOUND");
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("leaves a tombstone with the full last values", async () => {
    queryOneMock.mockResolvedValue(note);
    await deleteNote(priya, "n1");
    expect(String(queryOneMock.mock.calls[0][0])).toMatch(/^delete from "Note"[\s\S]*returning/);
    expect(auditMock).toHaveBeenCalledWith(priya, "DELETE", "NOTE", "n1", note, null, null, { tx: true });
  });

  it("audits pin and unpin", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).startsWith('update "Note"') ? { ...note, isPinned: true } : note));
    await setNotePinned(priya, "n1", true);
    expect(auditMock).toHaveBeenCalledWith(priya, "UPDATE", "NOTE", "n1", note, expect.objectContaining({ isPinned: true }), { isPinned: { before: false, after: true } }, { tx: true });
  });
});
```
- [ ] Step 2: run `npx vitest run tests/note-audit.test.ts`. Expected failure: `Failed to resolve import "@/lib/repositories/notes-postgres"`.
- [ ] Step 3: implementation.
  1. Create `src/lib/repositories/notes-postgres.ts`:
```ts
import { queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { cleanSource, userIdForWrite, type ChangeSource } from "@/lib/change-source";

// Note writes (activity-history plan A7-5). Only the author edits or deletes a note (unchanged);
// the caller (crm.ts) checks the person can open the note's record. Every change writes an audit
// row on the same transaction; a delete keeps the full last row as `before`, which the Activity
// tab shows as "Note deleted by …" (the tombstone).

type NoteUser = { id: string; tenantId: string | null; name?: string | null; email?: string | null; changeSource?: ChangeSource | null };

export const NOTE_COLUMNS = 'id, "tenantId", "entityType", "entityId", content, "authorId", "isPinned", "createdAt", "updatedAt", "updatedBy", "updatedSource"';

function tenantSql(user: NoteUser, index: number) {
  return user.tenantId ? `"tenantId" = $${index}` : '"tenantId" is null';
}

function keyValues(user: NoteUser, ...values: unknown[]) {
  return user.tenantId ? [...values, user.tenantId] : values;
}

async function changeNote(user: NoteUser, noteId: string, column: "content" | "isPinned", value: unknown, authorOnly: boolean) {
  return withTransaction(user as any, async (client) => {
    const before = await queryOne<any>(
      `select ${NOTE_COLUMNS} from "Note" where id = $1${authorOnly ? ' and "authorId" = $2' : ""} and ${tenantSql(user, authorOnly ? 3 : 2)} for update`,
      authorOnly ? keyValues(user, noteId, user.id) : keyValues(user, noteId),
      client,
    );
    if (!before) throw new Error("NOTE_NOT_FOUND");
    if (before[column] === value) return before;
    const after = await queryOne<any>(
      `update "Note" set "${column}" = $1, "updatedAt" = now(), "updatedBy" = $2, "updatedSource" = $3
        where id = $4 and ${tenantSql(user, 5)}
        returning ${NOTE_COLUMNS}`,
      keyValues(user, value, userIdForWrite(user), cleanSource(user.changeSource), noteId),
      client,
    );
    if (!after) throw new Error("NOTE_NOT_FOUND");
    await createAuditLog(user, "UPDATE", "NOTE", noteId, before, after, { [column]: { before: before[column], after: after[column] } }, client);
    return after;
  });
}

export function updateNoteContent(user: NoteUser, noteId: string, content: string) {
  return changeNote(user, noteId, "content", content, true);
}

// Anyone who can open the record may pin (unchanged); crm.ts checks that first.
export function setNotePinned(user: NoteUser, noteId: string, pinned: boolean) {
  return changeNote(user, noteId, "isPinned", pinned, false);
}

export async function deleteNote(user: NoteUser, noteId: string) {
  await withTransaction(user as any, async (client) => {
    const before = await queryOne<any>(
      `delete from "Note" where id = $1 and "authorId" = $2 and ${tenantSql(user, 3)} returning ${NOTE_COLUMNS}`,
      keyValues(user, noteId, user.id),
      client,
    );
    if (!before) throw new Error("NOTE_NOT_FOUND");
    await createAuditLog(user, "DELETE", "NOTE", noteId, before, null, null, client);
  });
}
```
  The test's "does not write when unchanged" case passes because `before.content === value`.
  2. `src/lib/server/crm.ts`: `import * as pgNotes from "@/lib/repositories/notes-postgres";`. Replace the bodies:
```ts
export async function updateNoteForTenant(user: TenantUser, noteId: string, content: string) {
  const data = await pgNotes.updateNoteContent(user, noteId, content);
  return { ...data, author: { id: user.id, name: user.name ?? "Unknown User", email: user.email ?? "" } };
}

export async function deleteNoteForTenant(user: TenantUser, noteId: string) {
  await pgNotes.deleteNote(user, noteId);
}
```
  In `toggleNotePinForTenant` keep the read and `assertRecordVisibleForUser` check, then replace the `update "Note"` statement with `const data = await pgNotes.setNotePinned(user, noteId, !existing.isPinned);`. In `listNotesForTenant` select `${pgNotes.NOTE_COLUMNS}` instead of its own column list (the feed in A7-10 reads `updatedBy`/`updatedSource`).
  3. `src/app/api/notes/[id]/route.ts`: in both `PATCH` and `DELETE` catch blocks, before `serverError`, add
```ts
    if (error instanceof Error && error.message === "NOTE_NOT_FOUND") {
      return NextResponse.json({ message: "Note not found" }, { status: 404 });
    }
```
- [ ] Step 4: run `npx vitest run tests/note-audit.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. `/usr/bin/grep -rn 'delete from "Note"\|update "Note"' src` lists only `notes-postgres.ts` and `privacy-postgres.ts` (erasure: deliberately no tombstone). Check every caller of the note API still copes with a 404 on delete: `/usr/bin/grep -rn "/notes/" src/components src/app/dashboard`. Manual check after A7-13 (1440px and 390px, light and dark): edit a note through any screen that offers it (or `curl -X PATCH /api/notes/<id>`), then open the lead's Activity tab: the note row's "Last modified" shows you; open it: change history "Content: … → …". Delete it: a "Note deleted by you" row stays.


### Task A7-6: Automations, journeys and campaigns: the run carries its source and every record write is audited

**Why:** Today an automation's writes are either unaudited (`assign_owner`, `change_stage`, `clear_field`, `add_tag`, the score step, `update_activity`, `add_activity`: all raw `updateTable`/`insert` in `automations-postgres.ts:310-520`) or, after A3-3, audited as one `AUTOMATION_UPDATE` row with `before = after = null` and the new values in `diff.fields`, so the History tab can't show "old → new". Messages an automation, journey or campaign sends become activities "by" the record owner (`createMessageActivity`'s fallback). The fix:
- The run sets `changeSource` once on the user it passes down (`executeAutomationWorkflow`), so every write the run makes (record updates, activities, tasks, messages, opportunities it creates) carries "Automation: <name>", or "Journey: <name>" when the automation is a journey's (`MarketingJourney."automationId"`).
- One `auditedRecordUpdate` replaces the bare `updateTable` calls: lock the row, write, and audit `UPDATE` with real before/after for the standard fields and custom fields it changed, under A3-3's `resolveAutomationActor`. This **replaces** A3-3's `AUTOMATION_UPDATE` row (legacy rows are still read by A7-9).
- Campaign sends set `{ kind: "CAMPAIGN", id, label }` on the sender; `queueCommunicationForTenant` passes the sender's source to `createMessageActivity` (A7-4 added the input).

**Files:**
- Create `src/lib/server/change-source-lookup.ts`.
- Modify `src/lib/repositories/automations-postgres.ts`: `executeAutomationWorkflow` (`:994`), A3-3's `applyAutomationFieldUpdates`, the `clear_field`, `assign_owner`, `change_stage`, tag and score branches, `add_activity`/`create_activity` (`:362-386`).
- Modify `src/lib/server/automation-writable-fields.ts` (A3-3): add `updatedBy`, `updatedSource` to `ENGINE_WRITABLE_COLUMNS.Activity`.
- Modify `src/lib/server/communications.ts` (`:904`, the `createMessageActivity` call).
- Modify `src/lib/server/marketing-communications.ts` (`:503`, the campaign send loop).
- Create `tests/automation-change-source.test.ts`.

**Interfaces:**
- Consumes: `resolveAutomationActor`, `updateTable`, `quoteIdent` (A3-3); `loadCustomFieldValues`, `saveCustomFieldValues`; `cleanSource`, `ChangeSource` (A7-1); `createAuditLog` local (A7-3).
- Produces:
  - `src/lib/server/change-source-lookup.ts`: `export async function automationChangeSource(tenantId: string | null, automation: { id?: string | null; name?: string | null }, client?: Queryable): Promise<ChangeSource | null>`.
  - `automations-postgres.ts`: `export async function auditedRecordUpdate(ctx: { user: TenantUser; automationId: string | null; client?: Queryable }, table: "Lead" | "Opportunity" | "Activity" | "Task", id: string, patch: Record<string, unknown>, custom?: { values: Record<string, unknown>; typeId: string | null } | null): Promise<string[]>` (returns the custom keys saved, as `saveCustomFieldValues` does, so A3-3's "not writable" check keeps working).

- [ ] Step 1: failing test. Create `tests/automation-change-source.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryOneMock = vi.hoisted(() => vi.fn());
const executeMock = vi.hoisted(() => vi.fn());
const customValues = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));

vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: queryOneMock, execute: executeMock, jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  loadCustomFieldValues: customValues.load,
  saveCustomFieldValues: customValues.save,
}));

import { auditedRecordUpdate } from "@/lib/repositories/automations-postgres";
import { automationChangeSource } from "@/lib/server/change-source-lookup";

const runUser = { id: "system", tenantId: "t1", changeSource: { kind: "AUTOMATION" as const, id: "auto-1", label: "Welcome flow" } };
const lead = { id: "lead-1", tenantId: "t1", status: "NEW", ownerId: "u1", name: "Asha" };
const audits = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AuditLog"'));
const map = (values: Record<string, unknown>) => Object.assign(new Map([["lead-1", values]]), { labels: {} });

beforeEach(() => {
  queryOneMock.mockReset();
  executeMock.mockReset().mockResolvedValue(1);
  customValues.load.mockReset();
  customValues.save.mockReset().mockResolvedValue(["course"]);
});

describe("auditedRecordUpdate (A7-6)", () => {
  it("locks the row and audits old and new values under the resolved actor with the automation as source", async () => {
    let reads = 0;
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("coalesce(")) return { id: "author-1" }; // resolveAutomationActor
      if (text.includes('from "LeadStatus"')) return { key: "CONTACTED" };
      if (text.includes('from "Lead"')) return reads++ === 0 ? lead : { ...lead, status: "CONTACTED" };
      return null;
    });
    customValues.load.mockResolvedValueOnce(map({ course: "BBA" })).mockResolvedValueOnce(map({ course: "MBA" }));

    const saved = await auditedRecordUpdate({ user: runUser, automationId: "auto-1", client: { tx: true } as any }, "Lead", "lead-1", { status: "CONTACTED" }, { values: { course: "MBA" }, typeId: null });

    expect(saved).toEqual(["course"]);
    expect(String(queryOneMock.mock.calls.find((call) => String(call[0]).includes('from "Lead"'))![0])).toContain("for update");
    const [audit] = audits();
    expect(audit[1][2]).toBe("author-1");
    expect(audit[1][3]).toBe("UPDATE");
    expect(audit[1][4]).toBe("LEAD");
    expect(audit[1][8]).toEqual({ status: { before: "NEW", after: "CONTACTED" }, "customFields.course": { before: "BBA", after: "MBA" } });
    expect(audit[1][9]).toEqual({ source: { kind: "AUTOMATION", id: "auto-1", label: "Welcome flow" } });
  });

  it("writes no audit row when nothing changed", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('from "Lead"') ? lead : null));
    await auditedRecordUpdate({ user: runUser, automationId: "auto-1" }, "Lead", "lead-1", { ownerId: "u1" });
    expect(audits()).toHaveLength(0);
  });

  it("records who changed an activity", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('from "Activity"') ? { id: "lead-1", tenantId: "t1", outcome: "SENT" } : null));
    await auditedRecordUpdate({ user: runUser, automationId: "auto-1" }, "Activity", "lead-1", { outcome: "SUCCESS" });
    const update = executeMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(String(update[0])).toContain('"updatedSource"');
    expect(update[1]).toContainEqual({ kind: "AUTOMATION", id: "auto-1", label: "Welcome flow" });
  });
});

describe("automationChangeSource (A7-6)", () => {
  it("names a journey's automation as the journey", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "j1", name: "Admissions nurture" });
    expect(await automationChangeSource("t1", { id: "auto-1", name: "Journey automation" })).toEqual({ kind: "JOURNEY", id: "j1", label: "Admissions nurture" });
  });

  it("names any other automation by its own name", async () => {
    queryOneMock.mockResolvedValueOnce(null);
    expect(await automationChangeSource("t1", { id: "auto-1", name: "Welcome flow" })).toEqual({ kind: "AUTOMATION", id: "auto-1", label: "Welcome flow" });
    expect(await automationChangeSource("t1", { id: null })).toBeNull();
  });
});
```
  (`automations-postgres.ts` has more imports than the test mocks; if vitest reports an import needing a database or Redis at load time, add a `vi.mock` for that module returning `{}` with the names it needs, the way `tests/system-activities.test.ts` imports this file without mocks today.)
- [ ] Step 2: run `npx vitest run tests/automation-change-source.test.ts`. Expected failure: `auditedRecordUpdate` is not exported; `@/lib/server/change-source-lookup` can't be resolved.
- [ ] Step 3: implementation.
  1. Create `src/lib/server/change-source-lookup.ts`:
```ts
import { queryOne, type Queryable } from "@/lib/db/query";
import type { ChangeSource } from "@/lib/change-source";

// The source an automation run writes under (activity-history plan A7-6): a journey's own
// automation is shown as the journey, every other one by its name. Looked up once per run.
export async function automationChangeSource(
  tenantId: string | null,
  automation: { id?: string | null; name?: string | null },
  client?: Queryable,
): Promise<ChangeSource | null> {
  if (!automation.id) return null;
  const journey = tenantId
    ? await queryOne<{ id: string; name: string | null }>(
        `select id, name from "MarketingJourney" where "tenantId" = $1 and "automationId" = $2 limit 1`,
        [tenantId, automation.id],
        client,
      )
    : null;
  if (journey) return { kind: "JOURNEY", id: journey.id, label: journey.name ?? null };
  return { kind: "AUTOMATION", id: automation.id, label: automation.name ?? null };
}
```
  2. `automations-postgres.ts`: imports `import { automationChangeSource } from "@/lib/server/change-source-lookup";`, `import { cleanSource, type ChangeSource } from "@/lib/change-source";` and add `loadCustomFieldValues` to the custom-field-values import. At the top of `executeAutomationWorkflow`, right after `const visitedAutomationIds = …`, add:
```ts
  // Activity-history plan A7-6: everything this run writes (record fields, activities, tasks,
  // messages) is shown as made by this automation or journey, not by the user it runs under.
  user = { ...user, changeSource: (await automationChangeSource(user.tenantId, automation, options.client)) ?? user.changeSource ?? null };
```
  3. Add next to `updateTable` (A3-3 version):
```ts
const AUDIT_ENTITY = { Lead: "LEAD", Opportunity: "OPPORTUNITY", Activity: "ACTIVITY", Task: "TASK" } as const;
const CUSTOM_OBJECT = { Lead: "LEAD", Opportunity: "OPPORTUNITY", Activity: "ACTIVITY" } as const;
const NOT_HISTORY = new Set(["updatedAt", "updatedBy", "updatedSource", "phoneReviewReason"]);

function auditValue(value: unknown) {
  return value instanceof Date ? value.toISOString() : value ?? null;
}

// An automation's write to a record, audited like a person's save (activity-history plan A7-6):
// the row is locked, old and new values of the fields it touched (standard and custom) go into one
// UPDATE audit row under resolveAutomationActor, with the run's source. Nothing changed, no row.
export async function auditedRecordUpdate(
  ctx: { user: TenantUser; automationId: string | null; client?: Queryable },
  table: keyof typeof AUDIT_ENTITY,
  id: string,
  patch: Record<string, unknown>,
  custom?: { values: Record<string, unknown>; typeId: string | null } | null,
) {
  const { user, client } = ctx;
  if (!user.tenantId) return [];
  const read = (lock: boolean) =>
    queryOne<any>(`select * from ${quoteIdent(table)} where id = $1 and "tenantId" = $2${lock ? " for update" : ""}`, [id, user.tenantId], client);
  const before = await read(true);
  if (!before) return [];
  const object = table === "Task" ? null : CUSTOM_OBJECT[table];
  const loadCustom = async () => (object ? (await loadCustomFieldValues(user.tenantId!, object, [id], client)).get(id) ?? {} : {});
  const customBefore = custom && object ? await loadCustom() : {};
  const saved = custom && object ? await saveCustomFieldValues(user.tenantId, object, id, custom.typeId, custom.values, client) : [];
  const customAfter = custom && object ? await loadCustom() : {};
  const source = cleanSource(user.changeSource);
  const columns = Object.keys(patch).filter((key) => !NOT_HISTORY.has(key));
  if (columns.length) {
    await updateTable(table, user.tenantId, id, {
      ...patch,
      updatedAt: new Date().toISOString(),
      ...(table === "Activity" ? { updatedBy: null, updatedSource: source } : {}),
    }, client);
  }
  const after = columns.length ? await read(false) : before;
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  for (const column of columns) {
    if (JSON.stringify(auditValue(before[column])) !== JSON.stringify(auditValue(after?.[column]))) {
      diff[column] = { before: auditValue(before[column]), after: auditValue(after?.[column]) };
    }
  }
  for (const key of new Set([...Object.keys(customBefore), ...Object.keys(customAfter)])) {
    const was = (customBefore as any)[key] ?? null;
    const now = (customAfter as any)[key] ?? null;
    if (JSON.stringify(was) !== JSON.stringify(now)) diff[`customFields.${key}`] = { before: was, after: now };
  }
  if (Object.keys(diff).length) {
    const actor = await resolveAutomationActor(user, ctx.automationId, client);
    const snapshot = (row: any, values: Record<string, unknown>) => ({ ...Object.fromEntries(columns.map((column) => [column, auditValue(row?.[column])])), customFields: values });
    await createAuditLog({ ...actor, changeSource: source }, "UPDATE", AUDIT_ENTITY[table], id, snapshot(before, customBefore), snapshot(after, customAfter), diff, client);
  }
  return saved;
}
```
  4. In A3-3's `applyAutomationFieldUpdates`, replace its last statements (`saveCustomFieldValues` for custom keys, `updateTable(table, …)`, and the `createAuditLog(actor, "AUTOMATION_UPDATE", …)` call) with:
```ts
  const saved = await auditedRecordUpdate({ user, automationId, client }, table, targetId, standard, customKeys.length ? { values: custom, typeId: row.typeId } : null);
  const notWritable = customKeys.find((key) => !saved.includes(key));
  if (notWritable) throw new AutomationFieldNotWritableError(table, notWritable);
```
  Keep A3-3's validation above it (custom keys checked before anything is written; the run's transaction rolls back if `notWritable` throws). If the `row` lookup in A3-3 is inside `if (customKeys.length)`, move it out so `row.typeId` is available, or pass `typeId: null` when there are no custom keys.
  5. Replace each remaining bare `updateTable(<table>, user.tenantId, <id>, <patch>, client)` in `executeAutomationAction` (the `clear_field`, `assign_owner`, `change_stage`, tags, score and task branches; `/usr/bin/grep -n "updateTable(" src/lib/repositories/automations-postgres.ts`) with `auditedRecordUpdate({ user, automationId, client }, <table>, <id>, <patch without updatedAt>)`.
  6. `add_activity`/`create_activity` insert: add `"createdSource"` to the columns and `cleanSource(user.changeSource)` to the values, and use `(await resolveAutomationActor(user, automationId, client)).id` for `createdBy` (A3's Risks note: `"system"`/`"public-form"` break the `User` foreign key).
  7. `src/lib/server/automation-writable-fields.ts`: add `"updatedBy", "updatedSource"` to `ENGINE_WRITABLE_COLUMNS.Activity` (engine-only columns; a step can still never name them, `AUTOMATION_STEP_WRITABLE_FIELDS` is unchanged).
  8. `src/lib/server/communications.ts:904`: pass the sender's source and the outbox's source id:
```ts
    subject, body, status: row.status, sourceType: row.sourceType, sourceId: row.sourceId, createdBy: user.id,
    changeSource: (user as { changeSource?: ChangeSource | null }).changeSource ?? null,
```
  9. `src/lib/server/marketing-communications.ts`: before the recipients loop, `const sender = { ...user, changeSource: { kind: "CAMPAIGN" as const, id: campaign.id, label: campaign.name ?? null } };` and call `queueCommunicationForTenant(sender, …)` in the step loop (`:503`). The test send (`:389`, `MARKETING_CAMPAIGN_TEST`) stays the person's.
- [ ] Step 4: run `npx vitest run tests/automation-change-source.test.ts` and the A3 tests: `npx vitest run tests/automation*.test.ts`. Expected: all pass. A3-3's test that expected an `AUTOMATION_UPDATE` audit row now expects action `UPDATE` with a `{ field: { before, after } }` diff and `metadata.source.kind === "AUTOMATION"`; update its expectation (that is the intended change).
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`, `npx tsx scripts/journey-exit-smoke.ts`, and A3-14's `scripts/automation-engine-smoke.ts`. `/usr/bin/grep -n "updateTable(" src/lib/repositories/automations-postgres.ts` shows only the definition and the call inside `auditedRecordUpdate`. Manual (after A7-14): an automation "On lead created → set status Contacted"; create a lead; History tab shows "Status changed: New → Contacted · Automation: <name>"; the link opens the automation.


### Task A7-7: Web forms and imports say so, and their updates are audited with old and new values

**Why:**
- **Forms** (after A2-5's `writeFormSubmission`): audit rows say `metadata.source = "FORM"` with no form name; the "update the existing lead" branch (owner decision 9: fill a blank phone, name, company, custom fields) writes **no audit row**; the form's activity has no source.
- **Imports**: `ImportJob."filePath"` is always `'inline.csv'` (`crm.ts:1800`) because the browser never sends the file name; created records are attributed to the importer with nothing saying "import"; `updateImportedRecord` (`crm.ts:1673-1712`) audits the new values as the diff (`{ name: "Asha" }`, not `{ name: { before, after } }`) and outside a transaction.

**Files:**
- Modify `src/lib/repositories/forms-postgres.ts` (A2-5 version): `FormSubmissionWrite` gains `source`; `writeFormSubmission` sets it on `actor` and passes it down; the UPDATE branch reads the row before and audits; `createActivityFromFormModule` writes `"createdSource"`; `createOpportunityFromFormModule`, `upsertTaskFromFormModule` pass `source` to `createFormAuditLog`.
- Modify `src/app/api/integrations/csv/jobs/route.ts` (nothing: the body is passed through), `src/app/dashboard/settings/integrations/use-integrations-settings.tsx` (`handleCsvFile` keeps the file name; `handleRunImport` sends it).
- Modify `src/lib/server/crm.ts`: `ImportInput` (`:120`), `queueImportForTenant` (`:1790`), `processImportJob` (`:1888`), `updateImportedRecord` (`:1673`); export `importFileLabel`.
- Modify `tests/forms-public-submit.test.ts` (append), `tests/import-governance.test.ts` (append).

**Interfaces:**
- Consumes: `createFormAuditLog(client, { … source })` (A7-3), `writeAuditRow`, `ChangeSource`, `cleanSource` (A7-1), A2-5's `writeFormSubmission`/`FormSubmissionWrite`.
- Produces: form audit rows carry `{ kind: "WEB_FORM", id: form.id, label: form.name }`; the A2-6 signed-in fill keeps the person as `userId` and adds the same source (shown "Web form: X", with the person in the details, A7-9). `export function importFileLabel(name: unknown): string` in `crm.ts`. Import writes run under `{ ...requester, changeSource: { kind: "IMPORT", id: job.id, label: <file name> } }`.

- [ ] Step 1: failing tests.
  Append to `tests/forms-public-submit.test.ts`:
```ts
describe("form writes say which form made them (A7-7)", () => {
  const auditRows = () => db.execute.mock.calls.filter((call) => String(call[0]).includes('insert into "AuditLog"'));

  it("names the form on every audit row and on the form's activity", async () => {
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com", "activity.notes": "Call me after 6" });
    const rows = auditRows();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row[1][9]).toEqual({ source: { kind: "WEB_FORM", id: "form-1", label: "Admissions enquiry" } });
    const activityInsert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "Activity"'))!;
    expect(String(activityInsert[0])).toContain('"createdSource"');
    expect(activityInsert[1]).toContainEqual({ kind: "WEB_FORM", id: "form-1", label: "Admissions enquiry" });
  });

  it("audits the update of an existing lead with old and new values", async () => {
    routeDb({ existingLead: { id: "lead-existing" }, form: { ...FORM, config: { duplicateAction: "UPDATE" } } });
    const route = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string, values: unknown[]) => {
      const text = String(sql);
      if (text.includes('from "Lead"') && text.includes("for update")) return { id: "lead-existing", name: "Website Lead", email: "student@example.com", phone: null, company: null };
      if (text.startsWith('update "Lead"') || text.includes('update "Lead"')) return { id: "lead-existing", name: "Asha Rao", email: "student@example.com", phone: null, company: null };
      return route(sql, values);
    });
    const { submitPublicForm } = await import("@/lib/repositories/forms-postgres");
    await submitPublicForm("form-1", { "lead.email": "student@example.com", "lead.name": "Asha Rao" });
    const update = auditRows().find((call) => call[1][3] === "UPDATE" && call[1][4] === "LEAD");
    expect(update).toBeDefined();
    expect(update![1][8]).toEqual({ name: { before: "Website Lead", after: "Asha Rao" } });
  });
});
```
  (If the form in `FORM` has no `lead.name` field, add `{ id: "name", label: "Name", mapping: "lead.name" }` to the form passed to `routeDb` in this test: A2-5 only accepts answers to the form's own fields.)
  Append to `tests/import-governance.test.ts`:
```ts
describe("imports name their file (A7-7)", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    leadsRepoMocks.createLeadForTenant.mockReset().mockResolvedValue({ id: "lead-1" });
    authAdminMocks.getCurrentUserById.mockReset().mockResolvedValue(user);
  });

  it("stores a safe file name", async () => {
    const { importFileLabel } = await import("@/lib/server/crm");
    expect(importFileLabel("C:\\Users\\me\\march leads.csv")).toBe("march leads.csv");
    expect(importFileLabel("../../etc/passwd")).toBe("passwd");
    expect(importFileLabel("")).toBe("inline.csv");
    expect(importFileLabel(42)).toBe("inline.csv");
    expect(importFileLabel("x".repeat(300) + ".csv").length).toBe(200);
    dbMocks.execute.mockResolvedValue(1);
    dbMocks.queryOne.mockResolvedValue({ id: "job-1", status: "QUEUED" });
    await queueImportForTenant(user, { module: "LEAD", duplicateMode: "SKIP", rows: [{ name: "A" }], fileName: "march.csv" } as any);
    const insert = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('insert into "ImportJob"'))!;
    expect(insert[1]).toContain("march.csv");
  });

  it("creates records under the import as their source", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("status = 'PROCESSING', attempts")) return { id: "job-1", tenantId: "tenant-a", userId: "user-1", module: "LEAD", filePath: "march.csv", mapping: { fields: [{ csvHeader: "name", field: "name" }] }, rows: [{ name: "Asha" }], progress: null, attempts: 1 };
      if (text.includes('"cancelRequested"') && text.includes("returning")) return { cancelRequested: false };
      if (text.includes('update "ImportJob"')) return { id: "job-1", status: "COMPLETED" };
      return null;
    });
    dbMocks.query.mockResolvedValue([]);
    dbMocks.execute.mockResolvedValue(1);
    await processImportJob("job-1");
    expect(leadsRepoMocks.createLeadForTenant).toHaveBeenCalledWith(
      expect.objectContaining({ id: "user-1", changeSource: { kind: "IMPORT", id: "job-1", label: "march.csv" } }),
      expect.anything(),
    );
  });
});
```
  (Match the mapping shape to what `mapImportRow` expects; copy it from an existing `processImportJob` test in this file.)
- [ ] Step 2: run `npx vitest run tests/forms-public-submit.test.ts tests/import-governance.test.ts`. Expected failures: audit metadata is `{ source: "FORM" }`; no `"createdSource"`; no UPDATE audit for the existing lead; `importFileLabel` is not exported; `createLeadForTenant` gets no `changeSource`.
- [ ] Step 3: implementation.
  **Forms** (`forms-postgres.ts`, A2-5 version):
  1. `FormSubmissionWrite` gets `source: ChangeSource;`. `submitPublicForm` and A2-6's `submitContextualForm` pass `source: { kind: "WEB_FORM", id: form.id, label: form.name ?? null }`.
  2. In `writeFormSubmission`: `const actor = { id: input.actorId ?? "public-form", tenantId, changeSource: input.source };` (automations started by the submission use their own source, A7-6; assignment uses the rule's, A7-3). Every `createFormAuditLog(...)` call passes `source: input.source`. Add `source: input.source` to the inputs of `createOpportunityFromFormModule`, `createActivityFromFormModule` and `upsertTaskFromFormModule` (add `source: ChangeSource` to their input types) and use it in their `createFormAuditLog` calls.
  3. `createActivityFromFormModule`'s `insertReturning("Activity", { … })`: add `createdSource: input.source`.
  4. The UPDATE branch (`leadId && matchedByEmail && form.config?.duplicateAction === "UPDATE"`): read the whole history-relevant row and audit the change:
```ts
    const existing = await queryOne<{ name: string | null; email: string | null; phone: string | null; company: string | null }>(
      'select name, email, phone, company from "Lead" where "tenantId" = $1 and id = $2 for update',
      [tenantId, leadId],
      client,
    );
    // ...A2-5's updatePayload rules unchanged...
    const customBefore = (await loadCustomFieldValues(tenantId, "LEAD", [leadId], client)).get(leadId) ?? {};
    let updated = existing;
    if (Object.keys(updatePayload).length > 1) {
      updated = await updateReturning("Lead", updatePayload, 'where "tenantId" = $1 and id = $2', [tenantId, leadId], "name, email, phone, company", client);
    }
    await saveCustomFieldValues(tenantId, "LEAD", leadId, null, moduleData.lead, client, { skipInvalid: true });
    const customAfter = (await loadCustomFieldValues(tenantId, "LEAD", [leadId], client)).get(leadId) ?? {};
    const diff: Record<string, { before: unknown; after: unknown }> = {};
    for (const key of ["name", "email", "phone", "company"] as const) {
      if ((existing?.[key] ?? null) !== (updated?.[key] ?? null)) diff[key] = { before: existing?.[key] ?? null, after: updated?.[key] ?? null };
    }
    for (const key of new Set([...Object.keys(customBefore), ...Object.keys(customAfter)])) {
      if (JSON.stringify(customBefore[key] ?? null) !== JSON.stringify(customAfter[key] ?? null)) diff[`customFields.${key}`] = { before: customBefore[key] ?? null, after: customAfter[key] ?? null };
    }
    if (Object.keys(diff).length) {
      await createFormAuditLog(client, {
        tenantId, actorId: input.actorId, action: "UPDATE", entityType: "LEAD", entityId: leadId,
        before: { ...existing, customFields: customBefore }, after: { ...updated, customFields: customAfter }, diff, source: input.source,
      });
    }
```
  (`updateReturning` is the helper A2-5 already uses; make its `returning` list `name, email, phone, company`. Import `loadCustomFieldValues` alongside `saveCustomFieldValues`.)
  **Imports** (`crm.ts`):
  5. Add `fileName?: string;` to `ImportInput` and export:
```ts
// The uploaded file's own name, for "Import: <file name>" on the records it touched
// (activity-history plan A7-7). Only the last path part, at most 200 characters.
export function importFileLabel(name: unknown) {
  const base = typeof name === "string" ? name.split(/[\\/]/).pop()!.trim() : "";
  return base ? base.slice(0, 200) : "inline.csv";
}
```
  In `queueImportForTenant` replace the literal `'inline.csv'` with a parameter holding `importFileLabel(input.fileName)` (add it at the end of the values array and use `$11`).
  6. `processImportJob`: add `"filePath"` to the claim's `returning` list, and after `const user: TenantUser = …` add
```ts
  // Every record this import creates or updates says "Import: <file name>" (activity-history A7-7).
  const writer: TenantUser = { ...user, changeSource: { kind: "IMPORT", id: importJobId, label: claimed.filePath ?? null } };
```
  and pass `writer` instead of `user` to `findDuplicateForImport`, `updateImportedRecord` and `createImportedRecord`. The job's own audit row and notification stay under `user`.
  7. Replace `updateImportedRecord`'s write (from `if (Object.keys(updatePayload).length === 0 && !customFields)` to the final `return`) with one transaction that audits old and new values:
```ts
  if (Object.keys(updatePayload).length === 0 && !customFields) return { id, updated: false };
  const object = module as "LEAD" | "OPPORTUNITY" | "ACTIVITY";
  await withTransaction(user as any, async (client) => {
    const before = await queryOne<any>(`select * from "${table}" where id = $1 and "tenantId" = $2 for update`, [id, user.tenantId], client);
    if (!before) throw new Error("IMPORT_UPDATE_TARGET_NOT_FOUND");
    const { loadCustomFieldValues } = await import("@/lib/repositories/custom-field-values-postgres");
    const loadCustom = async () => (user.tenantId ? (await loadCustomFieldValues(user.tenantId, object, [id], client)).get(id) ?? {} : {});
    const customBefore = await loadCustom();
    let after = before;
    if (Object.keys(updatePayload).length) {
      const values: unknown[] = [];
      const assignments = Object.entries({ ...updatePayload, ...(module === "LEAD" && updatePayload.phone !== undefined ? { phoneReviewReason: null } : {}), updatedAt: new Date().toISOString(), ...(module === "ACTIVITY" ? { updatedBy: userIdForWrite(user), updatedSource: cleanSource(user.changeSource) } : {}) })
        .map(([key, value]) => { values.push(value); return `"${key}" = $${values.length}`; });
      values.push(id, user.tenantId);
      after = await queryOne<any>(`update "${table}" set ${assignments.join(", ")} where id = $${values.length - 1} and "tenantId" = $${values.length} returning *`, values, client);
    }
    await saveImportedCustomFields(user, module, id, customFields, client);
    const customAfter = await loadCustom();
    const diff: Record<string, { before: unknown; after: unknown }> = {};
    for (const key of Object.keys(updatePayload)) {
      const was = before[key] instanceof Date ? before[key].toISOString() : before[key] ?? null;
      const now = after[key] instanceof Date ? after[key].toISOString() : after[key] ?? null;
      if (JSON.stringify(was) !== JSON.stringify(now)) diff[key] = { before: was, after: now };
    }
    for (const key of new Set([...Object.keys(customBefore), ...Object.keys(customAfter)])) {
      if (JSON.stringify(customBefore[key] ?? null) !== JSON.stringify(customAfter[key] ?? null)) diff[`customFields.${key}`] = { before: customBefore[key] ?? null, after: customAfter[key] ?? null };
    }
    if (Object.keys(diff).length) await createAuditLog(user, "UPDATE", module, id, before, after, diff, client);
  });
  return { id, updated: true };
```
  Give `saveImportedCustomFields` a `client?: Queryable` parameter and pass it to its `queryOne` and `saveCustomFieldValues`. Import `withTransaction` (`@/lib/db/transaction`), `cleanSource`, `userIdForWrite` (`@/lib/change-source`). The ids in `ACTIVITY` history keep `module` as entity type (`"ACTIVITY"`), matching the activity's own audit rows.
  8. `use-integrations-settings.tsx`: keep the chosen file's name in state in `handleCsvFile` (`setCsvFileName(file?.name ?? '')`, new `useState('')`), send `fileName: csvFileName` in the `handleRunImport` body, and clear it with the other import state after a successful queue.
- [ ] Step 4: run `npx vitest run tests/forms-public-submit.test.ts tests/import-governance.test.ts tests/form-fills.test.ts`. Expected: all pass. An existing import test that asserted the update audit's diff was the raw payload now expects `{ field: { before, after } }`; update it.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`, `npx tsx scripts/form-save-smoke.ts`, A2-4's form smoke. Manual (1440px and 390px, light and dark, after A7-14): import a CSV named `march.csv` that updates an existing lead's company; that lead's History tab shows "Company changed: Acme → Globex · Import: march.csv"; Settings › Integrations › Imports lists the job as `march.csv`. Submit a public form for an existing email with UPDATE mode: History shows "Name changed: … · Web form: <form>".


### Task A7-8: The remaining write paths name their source (API keys, apps, inbound webhooks, website tracking, demo data, stage removal)

**Why:** The last places that write leads, opportunities or activities under a stand-in user without saying so:

| Path | Where | Runs as today | Source after this task |
|---|---|---|---|
| v1 API (`/api/v1/leads`, `/opportunities`, `/leads-with-opportunity`) | `buildApiKeyWriteActor` (`src/lib/server/api-keys.ts:47`) | the key's creator, `apiKeyId` in metadata, no key name | `{ kind: "API_KEY", id, label: key name }` |
| Marketplace app API (`/api/v1/apps/*`) and two-way sync (`marketplace-sync.ts:296`) | `buildAppScopedActor` (`marketplace-inbound.ts:175`) | `id: appId` (see Risks: not a User id) | `{ kind: "APP", id: appId, label: app name }` |
| Inbound webhook lead | `inbound-webhooks.ts:190` | the workspace's first user | `{ kind: "INBOUND_WEBHOOK", label: "Inbound webhook" }` |
| Website visit (Page Visit activity) | `crm.ts:1578` (`trackWebsiteVisit…`) | the lead's owner | `{ kind: "WEBSITE_TRACKING" }` |
| Demo data | `demo-data-postgres.ts:57` | the first admin | `{ kind: "DEMO_DATA" }` |
| Removing a stage moves its opportunities | `stages-postgres.ts:216` | admin, **no audit row** per opportunity | the admin (a person) + one UPDATE audit row per moved opportunity |
| Voice bot | `voice-bot-calls.ts:724,748` | already `VOICE_BOT` | unchanged (type now `ChangeSource`) |

Not changed, on purpose (see Decisions/Risks): SCIM writes only users, never leads or activities, so no record shows "SCIM" today (the kind exists for the users' own history later); rule-score recompute (`admin-modules.ts:627`, A5-12) writes `Lead.score` for every lead and is not audited, and "Score" is not a History field; dedupe merge already writes a `MERGE` row that A7-9 shows; manual reassignment is a person.

**Files:**
- Modify `src/lib/server/api-keys.ts` (`buildApiKeyWriteActor`), `src/lib/server/marketplace-inbound.ts` (`buildAppScopedActor`), `src/lib/server/inbound-webhooks.ts` (`:190`), `src/lib/server/crm.ts` (website visit `:1578`), `src/lib/repositories/demo-data-postgres.ts` (`:57` and the opportunity/activity creates in the same function), `src/lib/repositories/stages-postgres.ts` (`:215-229`).
- Create `tests/write-path-sources.test.ts`.

**Interfaces:**
- Consumes: `ChangeSource` (A7-1); `writeAuditRow` (A7-3).
- Produces: `buildApiKeyWriteActor(apiKey: { id: string; createdBy: string | null; name?: string | null }, tenantId)` returns `{ id, tenantId, apiKeyId, changeSource }`; `buildAppScopedActor(auth)` result gains `changeSource`.

- [ ] Step 1: failing test. Create `tests/write-path-sources.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({
  query: db.query, queryOne: db.queryOne, execute: db.execute,
  queryAsSystem: db.query, queryOneAsSystem: db.queryOne, executeAsSystem: db.execute,
  jsonbParam: (v: unknown) => v,
}));

beforeEach(() => {
  db.query.mockReset().mockResolvedValue([]);
  db.queryOne.mockReset();
  db.execute.mockReset().mockResolvedValue(1);
});

describe("API key writes (A7-8)", () => {
  it("name the key", async () => {
    db.queryOne.mockResolvedValueOnce({ id: "creator-1" });
    const { buildApiKeyWriteActor } = await import("@/lib/server/api-keys");
    const actor = await buildApiKeyWriteActor({ id: "key-1", createdBy: "creator-1", name: "Zapier" }, "t1");
    expect(actor).toEqual({ id: "creator-1", tenantId: "t1", apiKeyId: "key-1", changeSource: { kind: "API_KEY", id: "key-1", label: "Zapier" } });
  });
});

describe("marketplace app writes (A7-8)", () => {
  it("name the app", async () => {
    db.queryOne.mockImplementation(async (sql: string) => (String(sql).includes('from "MarketplaceApp"') ? { name: "Meritto sync" } : null));
    const { buildAppScopedActor } = await import("@/lib/server/marketplace-inbound");
    const actor = await buildAppScopedActor({ appId: "app-1", tenantId: "t1", recordAccess: "ALL", ownerUserId: null, fieldPermissions: null });
    expect(actor.changeSource).toEqual({ kind: "APP", id: "app-1", label: "Meritto sync" });
  });
});
```
- [ ] Step 2: run `npx vitest run tests/write-path-sources.test.ts`. Expected failure: the actors have no `changeSource`. (If importing `marketplace-inbound` or `api-keys` pulls in a module that needs a server at load time, add a `vi.mock` for it returning the names the file imports.)
- [ ] Step 3: implementation.
  1. `src/lib/server/api-keys.ts`:
```ts
/** Attribute API writes to the key's real creator; ApiKey IDs are not User foreign keys. The
 * record's history shows "API key: <name>" (activity-history plan A7-8). */
export async function buildApiKeyWriteActor(apiKey: { id: string; createdBy: string | null; name?: string | null }, tenantId: string) {
  const owner = apiKey.createdBy ? await queryOne<{ id: string }>('select id from "User" where id=$1 and "tenantId"=$2 and status=\'ACTIVE\' and "deletedAt" is null', [apiKey.createdBy, tenantId]) : null;
  if (!owner) throw new ApiKeyAuthenticationError("API_KEY_OWNER_UNAVAILABLE");
  return { id: owner.id, tenantId, apiKeyId: apiKey.id, changeSource: { kind: "API_KEY" as const, id: apiKey.id, label: apiKey.name ?? null } };
}
```
  The three v1 routes pass the authenticated key object, which already includes `name` (`API_KEY_COLUMNS`, `api-keys-postgres.ts:43`); if `authenticateApiKeyRequest` returns a narrower object, add `name` to it.
  2. `marketplace-inbound.ts`, `buildAppScopedActor`: before the `return`,
```ts
  const app = await queryOne<{ name: string | null }>(`select name from "MarketplaceApp" where id = $1 limit 1`, [auth.appId]);
```
  and add to the returned object `changeSource: { kind: "APP" as const, id: auth.appId, label: app?.name ?? null },`. `marketplace-sync.ts` builds its user elsewhere; find it (`/usr/bin/grep -n "applyModuleUpdate(" src/lib/server/*.ts`) and spread the same `changeSource` into the user it passes, using the install's app id and name.
  3. `inbound-webhooks.ts:190`: `createLeadForTenant({ ...owner, changeSource: { kind: "INBOUND_WEBHOOK", label: "Inbound webhook" } } as any, …)`.
  4. `crm.ts` website visit (`:1578`): `createActivityForTenant({ ...user, changeSource: { kind: "WEBSITE_TRACKING" } } as any, { typeId, leadId: lead.id, outcome: "SUCCESS", notes }, { system: true })`.
  5. `demo-data-postgres.ts`: define `const seeder = { ...user, changeSource: { kind: "DEMO_DATA" as const } };` and use `seeder` for every create in `seedDemoDataForTenant` (keep `bulkCreate: true` on the lead create: `{ ...seeder, bulkCreate: true }`).
  6. `stages-postgres.ts`: after the `OpportunityStageHistory` insert, add one audit row per moved opportunity in the same transaction:
```ts
                // Each moved opportunity's History tab shows the move (activity-history plan A7-8).
                await execute(
                    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
                     select gen_random_uuid()::text, $1, $2, 'UPDATE', 'OPPORTUNITY', o.id,
                            jsonb_build_object('stageId', $3::text), jsonb_build_object('stageId', $4::text),
                            jsonb_build_object('stageId', jsonb_build_object('before', $3::text, 'after', $4::text)),
                            jsonb_build_object('reason', $5::text), now()
                       from unnest($6::text[]) as o(id)`,
                    [tenantId, user.id, stageId, target.id, `Stage "${stage.name}" was removed`, movedRows.map((row) => row.id)],
                    client,
                );
```
  (This is the one place a hand-written AuditLog insert stays: it writes N rows in one statement. Its `metadata` has no `source`: the admin did it.)
- [ ] Step 4: run `npx vitest run tests/write-path-sources.test.ts`. Expected: pass. Also `npx vitest run tests/api-keys*.test.ts tests/marketplace*.test.ts` (whatever exists) still pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. Local DB: create a lead through `POST /api/v1/leads` with a test key named "Zapier test"; its History tab (after A7-14) shows "Lead created · API key: Zapier test", and for a non-admin the link is not shown. Through a marketplace app's API key, create a lead and confirm the create **succeeds** (see Risks: the app actor's `id` is not a User id; if this fails on `AuditLog_userId_fkey`, that bug predates A7 and must be fixed before release by using `auth.ownerUserId` or the workspace's first admin as `id` while keeping `recordScopeActorId`).


### Task A7-9: Change-history builder: one place that turns audit rows into "Label: old → new"

**Why:** Requirements 3, 5 and 9. Today two copies of the same guesswork exist (`record-history.tsx:44-95`, `timeline.tsx:56-101`): labels by regex on the key, ids shown raw (owners, custom options, linked records), statuses "humanized", dates unformatted, and the hidden-field filter misses custom fields (`crm.ts:433-441` strips `phone` but not `customFields.phone_alt` or a nested `customFields` object). The builder runs on the server, so names and option labels are resolved with the tenant's data and hidden fields never leave the server. Dates, money, booleans and lists are left typed for the browser to format with the workspace settings (A7-12).

Rules:
- **Allow-list, not deny-list:** only fields in the catalogue (standard fields below, plus the tenant's custom fields) are shown. `id`, `tenantId`, `updatedAt`, `predictiveScore`, `assignedUserId`, `score`, `phoneReviewReason`, `updatedSource`… never appear.
- **Hidden fields** (`fieldPermissionMap`, per module and type) are dropped, custom ones included; an UPDATE whose every change is hidden or internal is dropped entirely.
- **Legacy rows** are read: import diffs that hold only the new value (`beforeUnknown`), A3-3's `AUTOMATION_UPDATE`, ASSIGN rows without `before`, `metadata.source` strings.
- **Sources** without a stored name (legacy) get it from the automation, API key or assignment rule by id; deleted ones read "Automation (deleted)".
- **Grouping:** adjacent entries by the same actor within 2 seconds are one item (a CREATE absorbs the UPDATEs that follow it in the same save); per field, the oldest `before` and the newest `after` are kept.
- **No N+1:** `loadHistoryContext` runs a fixed number of queries for any number of rows.

**Files:**
- Create `src/types/record-feed.ts` (shared types for A7-9..A7-14).
- Create `src/lib/server/change-history.ts`.
- Create `tests/change-history.test.ts`.

**Interfaces:**
- Consumes: `normalizeStoredSource`, `describeChangeSource`, `ChangeActor` (A7-1); `fieldPermissionMap` (`src/lib/server/field-permissions.ts:21`); `statusDisplay` (`src/lib/display/status.ts:165`); `formatPhone` (`src/lib/phone.ts:36`); `getTenantPhoneCountry` (`src/lib/server/phone.ts`); `listLeadStatusesForTenant`, `listOpportunityTypesForTenant`, `listActivityTypesForTenant`.
- Produces (`change-history.ts`): `type HistoryEntity = "LEAD" | "OPPORTUNITY" | "ACTIVITY" | "NOTE"`; `type AuditRowLike`; `type HistoryContext`; `historyContextFrom(parts)`; `loadHistoryContext(user, rows)`; `toChangeEntry(row, ctx, entity)`; `groupChangeEntries(entries, windowMs = 2000)`; `snapshotFields(snapshot, ctx, entity)` (for tombstones and "created with" values).
- Produces (`src/types/record-feed.ts`): `ChangeValueType`, `FieldChange`, `ChangeEntry`, `FeedField`, `FeedItem`, `FeedPage`, `HistoryPage`.

- [ ] Step 1: failing test. Create `tests/change-history.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { groupChangeEntries, historyContextFrom, toChangeEntry, type AuditRowLike } from "@/lib/server/change-history";

const ctx = historyContextFrom({
  user: { id: "viewer", tenantId: "t1", isTenantAdmin: false, role: { permissions: { fieldPermissions: { leads: { secret_note: "hidden", email: "hidden" } } } } },
  phoneCountry: "IN",
  users: new Map([["u-priya", { name: "Priya Nair", email: "p@x.com" }], ["u-ravi", { name: "Ravi K", email: "r@x.com" }]]),
  leadStatuses: new Map([["NEW", "New"], ["CONTACTED", "Contacted"]]),
  stages: new Map([["s1", "Applied"], ["s2", "Enrolled"]]),
  opportunityTypes: new Map(),
  activityTypes: new Map([["call", "Call"]]),
  records: new Map([["lead-loser", "Asha (old)"]]),
  customFields: new Map([
    ["LEAD:course", { label: "Course", type: "DROPDOWN", options: [{ value: "mba", label: "MBA" }, { value: "bba", label: "BBA" }] }],
    ["LEAD:langs", { label: "Languages", type: "MULTI_SELECT", options: [{ value: "en", label: "English" }, { value: "hi", label: "Hindi" }] }],
    ["LEAD:hostel", { label: "Needs hostel", type: "BOOLEAN", options: [] }],
    ["LEAD:fee", { label: "Fee quoted", type: "CURRENCY", options: [] }],
    ["LEAD:visit", { label: "Campus visit", type: "DATE", options: [] }],
    ["LEAD:secret_note", { label: "Secret", type: "TEXT", options: [] }],
  ]),
  sourceLabels: new Map([["AUTOMATION:a1", "Welcome flow"]]),
});

const row = (over: Partial<AuditRowLike>): AuditRowLike => ({
  id: "r1", action: "UPDATE", entityType: "LEAD", entityId: "lead-1", before: null, after: null, diff: null,
  metadata: null, userId: "u-priya", createdAt: "2026-12-03T08:30:00.000Z", ...over,
});
const lead = { type: "LEAD" as const, typeId: null };

describe("toChangeEntry (A7-9)", () => {
  it("labels fields and resolves names, statuses and option labels", () => {
    const entry = toChangeEntry(row({ diff: {
      status: { before: "NEW", after: "CONTACTED" },
      ownerId: { before: "u-priya", after: "u-ravi" },
      "customFields.course": { before: "bba", after: "mba" },
      "customFields.langs": { before: ["en"], after: ["en", "hi"] },
      "customFields.hostel": { before: null, after: true },
      "customFields.fee": { before: 100000, after: 120000 },
      "customFields.visit": { before: null, after: "2026-12-10T00:00:00.000Z" },
      updatedAt: { before: "a", after: "b" },
      predictiveScore: { before: 1, after: 2 },
    } }), ctx, lead)!;
    expect(entry.by).toEqual({ text: "Priya Nair", href: null, kind: "USER", isPerson: true });
    expect(entry.changes).toEqual([
      { field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" },
      { field: "ownerId", label: "Owner", type: "TEXT", before: "Priya Nair", after: "Ravi K" },
      { field: "customFields.course", label: "Course", type: "TEXT", before: "BBA", after: "MBA" },
      { field: "customFields.langs", label: "Languages", type: "LIST", before: ["English"], after: ["English", "Hindi"] },
      { field: "customFields.hostel", label: "Needs hostel", type: "BOOLEAN", before: null, after: true },
      { field: "customFields.fee", label: "Fee quoted", type: "MONEY", before: 100000, after: 120000 },
      { field: "customFields.visit", label: "Campus visit", type: "DATE", before: null, after: "2026-12-10T00:00:00.000Z" },
    ]);
  });

  it("never shows hidden fields, core or custom, and drops an update that only touched them", () => {
    const entry = toChangeEntry(row({ diff: { email: { before: "a@x", after: "b@x" }, "customFields.secret_note": { before: "x", after: "y" }, name: { before: "A", after: "B" } } }), ctx, lead)!;
    expect(entry.changes.map((change) => change.field)).toEqual(["name"]);
    expect(toChangeEntry(row({ diff: { email: { before: "a", after: "b" }, updatedAt: { before: 1, after: 2 } } }), ctx, lead)).toBeNull();
  });

  it("formats phone numbers with the workspace country", () => {
    const entry = toChangeEntry(row({ diff: { phone: { before: null, after: "9876543210" } } }), ctx, lead)!;
    expect(entry.changes[0]).toMatchObject({ label: "Phone", type: "TEXT", after: "+91-9876543210" });
  });

  it("reads legacy import diffs that hold only the new value", () => {
    const entry = toChangeEntry(row({ diff: { company: "Globex", customFields: { course: "mba" } } }), ctx, lead)!;
    expect(entry.changes).toEqual([
      { field: "company", label: "Company", type: "TEXT", beforeUnknown: true, after: "Globex" },
      { field: "customFields.course", label: "Course", type: "TEXT", beforeUnknown: true, after: "MBA" },
    ]);
  });

  it("reads A3-3 AUTOMATION_UPDATE rows and fills the automation's name", () => {
    const entry = toChangeEntry(row({ action: "AUTOMATION_UPDATE", diff: { source: "AUTOMATION", automationId: "a1", fields: { status: "CONTACTED" } } }), ctx, lead)!;
    expect(entry.action).toBe("UPDATE");
    expect(entry.by.text).toBe("Automation: Welcome flow");
    expect(entry.changes).toEqual([{ field: "status", label: "Status", type: "TEXT", beforeUnknown: true, after: "Contacted" }]);
  });

  it("shows an assignment by rule with the previous owner", () => {
    const entry = toChangeEntry(row({ action: "ASSIGN", userId: "u-ravi", before: { ownerId: "u-priya" }, after: { ownerId: "u-ravi" }, diff: { reason: "Round robin" }, metadata: { source: { kind: "ASSIGNMENT_RULE", id: "r9", label: "Delhi leads" } } }), ctx, lead)!;
    expect(entry.by.text).toBe("Assignment rule: Delhi leads");
    expect(entry.by.href).toBeNull(); // admin-only link, viewer is not an admin
    expect(entry.reason).toBe("Round robin");
    expect(entry.changes).toEqual([{ field: "ownerId", label: "Owner", type: "TEXT", before: "Priya Nair", after: "Ravi K" }]);
  });

  it("lists a created record's starting values and names a merge", () => {
    const created = toChangeEntry(row({ action: "CREATE", after: { id: "lead-1", tenantId: "t1", name: "Asha", status: "NEW", email: null, customFields: { course: "mba" } }, metadata: { source: { kind: "WEB_FORM", id: "f1", label: "Admissions" } } }), ctx, lead)!;
    expect(created.action).toBe("CREATE");
    expect(created.by.text).toBe("Web form: Admissions");
    expect(created.changes.map((change) => `${change.label}=${change.after}`)).toEqual(["Name=Asha", "Status=New", "Course=MBA"]);
    const merged = toChangeEntry(row({ action: "MERGE", before: { name: "Asha" }, after: { name: "Asha Rao" }, diff: { loserId: "lead-loser", mergeAuditId: "m1" } }), ctx, lead)!;
    expect(merged.reason).toBe("Merged with Asha (old)");
    expect(merged.changes).toEqual([{ field: "name", label: "Name", type: "TEXT", before: "Asha", after: "Asha Rao" }]);
  });

  it("ignores actions that aren't record changes", () => {
    expect(toChangeEntry(row({ action: "PRIVILEGED_ACTION_REQUESTED", diff: { x: 1 } }), ctx, lead)).toBeNull();
  });
});

describe("groupChangeEntries (A7-9)", () => {
  const make = (id: string, at: string, by: string, changes: any[], action: any = "UPDATE") => ({ id, at, action, reason: null, by: { text: by, href: null, kind: "USER" as const, isPerson: true }, changes });

  it("joins one save's rows by the same actor and keeps the oldest before and newest after", () => {
    const groups = groupChangeEntries([
      make("b", "2026-12-03T08:30:01.000Z", "Priya", [{ field: "status", label: "Status", type: "TEXT", before: "Contacted", after: "Qualified" }]),
      make("a", "2026-12-03T08:30:00.000Z", "Priya", [{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }, { field: "name", label: "Name", type: "TEXT", before: "A", after: "B" }]),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].changes).toEqual([
      { field: "status", label: "Status", type: "TEXT", before: "New", after: "Qualified" },
      { field: "name", label: "Name", type: "TEXT", before: "A", after: "B" },
    ]);
  });

  it("lets a CREATE absorb the update right after it, but not other actors or later saves", () => {
    const groups = groupChangeEntries([
      make("u2", "2026-12-03T09:00:00.000Z", "Priya", [{ field: "name", label: "Name", type: "TEXT", before: "B", after: "C" }]),
      make("u1", "2026-12-03T08:30:01.000Z", "Automation: Welcome flow", [{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }]),
      make("u0", "2026-12-03T08:30:00.500Z", "Priya", [{ field: "ownerId", label: "Owner", type: "TEXT", before: null, after: "Ravi" }]),
      make("c", "2026-12-03T08:30:00.000Z", "Priya", [{ field: "name", label: "Name", type: "TEXT", beforeUnknown: true, after: "B" }], "CREATE"),
    ]);
    expect(groups.map((group) => [group.id, group.action, group.changes.length])).toEqual([["u2", "UPDATE", 1], ["u1", "UPDATE", 1], ["u0", "CREATE", 2]]);
  });
});
```
- [ ] Step 2: run `npx vitest run tests/change-history.test.ts`. Expected failure: `Failed to resolve import "@/lib/server/change-history"`.
- [ ] Step 3: implementation.
  1. Create `src/types/record-feed.ts`:
```ts
import type { ChangeActor } from "@/lib/change-source";

// Shared by the record feed / history APIs and their components (activity-history plan A7).
// Values arrive resolved (names, option labels, formatted phones) and typed; the browser formats
// dates, money, booleans and lists with the workspace settings (src/lib/display/change-value.ts).
export type ChangeValueType = "TEXT" | "LONG_TEXT" | "NUMBER" | "MONEY" | "PERCENT" | "DATE" | "DATETIME" | "BOOLEAN" | "LIST" | "DURATION";

export type FieldChange = {
  field: string;
  label: string;
  type: ChangeValueType;
  before?: unknown;
  // Old rows (imports, early automation rows) stored only the new value.
  beforeUnknown?: boolean;
  after: unknown;
};

export type ChangeEntry = {
  id: string;
  at: string;
  action: "CREATE" | "UPDATE" | "DELETE" | "MERGE" | "UNMERGE";
  by: ChangeActor;
  reason: string | null;
  changes: FieldChange[];
};

// `actor`: the value is "who · when" ("Added", "Last modified"): shown as the actor (linked when
// possible) and the formatted time in `value`.
export type FeedField = { label: string; type: ChangeValueType; value: unknown; href?: string | null; actor?: ChangeActor | null };

export type FeedItem = {
  id: string;
  kind: "activity" | "note" | "deleted";
  entity: "ACTIVITY" | "NOTE";
  at: string;
  icon: string | null;
  color: string | null;
  title: string;
  outcome: { label: string; tone: string } | null;
  excerpt: string | null;
  addedBy: ChangeActor;
  // Everything not already on the summary line (requirement 3), in display order.
  details: FeedField[];
  links: Array<{ label: string; href: string }>;
  lastModified: { by: ChangeActor; at: string } | null;
  history: ChangeEntry[];
};

export type FeedPage = { items: FeedItem[]; nextCursor: string | null };
export type HistoryPage = { items: ChangeEntry[]; nextCursor: string | null };
```
  2. Create `src/lib/server/change-history.ts`:
```ts
import { query } from "@/lib/db/query";
import { describeChangeSource, normalizeStoredSource, type ChangeSource } from "@/lib/change-source";
import { statusDisplay } from "@/lib/display/status";
import { formatPhone, type CountryCode } from "@/lib/phone";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { listLeadStatusesForTenant } from "@/lib/repositories/lead-statuses-postgres";
import { listOpportunityTypesForTenant } from "@/lib/repositories/opportunities-postgres";
import { listActivityTypesForTenant } from "@/lib/repositories/activities-postgres";
import type { ChangeEntry, ChangeValueType, FieldChange } from "@/types/record-feed";

// Audit rows → "Label: old → new" for the Activity and History tabs (activity-history plan A7-9).
// Only catalogued fields are shown (an allow-list), hidden fields never leave the server, names
// and option labels are resolved here; dates, money, booleans and lists stay typed for the browser.

export type HistoryEntity = "LEAD" | "OPPORTUNITY" | "ACTIVITY" | "NOTE";
export type AuditRowLike = {
  id: string; action: string; entityType: string; entityId: string;
  before: any; after: any; diff: any; metadata: any; userId: string | null; createdAt: string | Date;
};
type HistoryUser = { id: string; tenantId: string | null; role?: any; permissionTemplates?: any[] | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null };
type CustomFieldInfo = { label: string; type: string; options: Array<{ value: string; label: string }> };
type Kind =
  | "TEXT" | "LONG_TEXT" | "NUMBER" | "MONEY" | "DATE" | "DATETIME" | "BOOLEAN" | "PHONE" | "USER" | "LEAD_STATUS"
  | "STAGE" | "OPPORTUNITY_TYPE" | "ACTIVITY_TYPE" | "PRIORITY" | "OUTCOME" | "SLA" | "LEAD_REF" | "OPPORTUNITY_REF" | "CUSTOM";
type FieldInfo = { label: string; kind: Kind; custom?: CustomFieldInfo };

export type HistoryContext = {
  isAdmin: boolean;
  phoneCountry: CountryCode;
  users: Map<string, { name: string | null; email: string | null }>;
  leadStatuses: Map<string, string>;
  stages: Map<string, string>;
  opportunityTypes: Map<string, string>;
  activityTypes: Map<string, string>;
  records: Map<string, string>;
  customFields: Map<string, CustomFieldInfo>; // "<LEAD|OPPORTUNITY|ACTIVITY>:<key>"
  sourceLabels: Map<string, string>; // "<kind>:<id>" for legacy rows without a stored name
  hidden: (entity: HistoryEntity, typeId: string | null) => Set<string>;
};

const STANDARD_FIELDS: Record<HistoryEntity, Record<string, { label: string; kind: Kind }>> = {
  LEAD: {
    name: { label: "Name", kind: "TEXT" }, email: { label: "Email", kind: "TEXT" }, phone: { label: "Phone", kind: "PHONE" },
    company: { label: "Company", kind: "TEXT" }, source: { label: "Source", kind: "TEXT" }, status: { label: "Status", kind: "LEAD_STATUS" },
    ownerId: { label: "Owner", kind: "USER" },
  },
  OPPORTUNITY: {
    title: { label: "Title", kind: "TEXT" }, amount: { label: "Amount", kind: "MONEY" }, stageId: { label: "Stage", kind: "STAGE" },
    opportunityTypeId: { label: "Opportunity type", kind: "OPPORTUNITY_TYPE" }, priority: { label: "Priority", kind: "PRIORITY" },
    expectedCloseDate: { label: "Expected close date", kind: "DATE" }, ownerId: { label: "Owner", kind: "USER" }, leadId: { label: "Lead", kind: "LEAD_REF" },
  },
  ACTIVITY: {
    typeId: { label: "Type", kind: "ACTIVITY_TYPE" }, leadId: { label: "Lead", kind: "LEAD_REF" }, opportunityId: { label: "Opportunity", kind: "OPPORTUNITY_REF" },
    outcome: { label: "Outcome", kind: "OUTCOME" }, notes: { label: "Notes", kind: "LONG_TEXT" }, dueAt: { label: "Due", kind: "DATETIME" },
    completedAt: { label: "Completed", kind: "DATETIME" }, slaStatus: { label: "SLA", kind: "SLA" }, slaTarget: { label: "SLA target", kind: "DATETIME" },
    isRecurring: { label: "Repeats", kind: "BOOLEAN" }, recurrenceRule: { label: "Repeat rule", kind: "TEXT" },
  },
  NOTE: { content: { label: "Note", kind: "LONG_TEXT" }, isPinned: { label: "Pinned", kind: "BOOLEAN" } },
};

const PERMISSION_MODULE = { LEAD: "leads", OPPORTUNITY: "opportunities", ACTIVITY: "activities" } as const;
const SHOWN_ACTIONS = new Set(["CREATE", "UPDATE", "DELETE", "ASSIGN", "AUTOMATION_UPDATE", "MERGE", "UNMERGE"]);

function asObject(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}
function isEmpty(value: unknown) {
  return value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
}
function isBeforeAfter(value: unknown) {
  const object = asObject(value);
  return !!object && ("before" in object || "after" in object) && Object.keys(object).every((key) => key === "before" || key === "after");
}
function iso(value: string | Date) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
function humanize(key: string) {
  return key.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (char) => char.toUpperCase());
}

type RawChange = { field: string; before?: unknown; after: unknown; beforeUnknown?: boolean };

// A flat list of field values; a nested `customFields` object becomes "customFields.<key>".
function flatten(snapshot: Record<string, any> | null) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(snapshot ?? {})) {
    if (key === "customFields" && asObject(value)) {
      for (const [customKey, customValue] of Object.entries(value)) out[`customFields.${customKey}`] = customValue;
    } else out[key] = value;
  }
  return out;
}

function rawChanges(row: AuditRowLike, action: string): RawChange[] | null {
  const diff = asObject(row.diff);
  const before = asObject(row.before);
  const after = asObject(row.after);
  switch (action) {
    case "CREATE":
      return Object.entries(flatten(after)).filter(([, value]) => !isEmpty(value)).map(([field, value]) => ({ field, after: value, beforeUnknown: true }));
    case "DELETE":
      return Object.entries(flatten(before)).filter(([, value]) => !isEmpty(value)).map(([field, value]) => ({ field, after: value, beforeUnknown: true }));
    case "ASSIGN":
      return [{ field: "ownerId", before: before?.ownerId ?? null, after: after?.ownerId ?? null, beforeUnknown: !before || !("ownerId" in before) }];
    case "AUTOMATION_UPDATE":
      return Object.entries(flatten(asObject(diff?.fields))).map(([field, value]) => ({ field, after: value, beforeUnknown: true }));
    case "MERGE": {
      const was = flatten(before);
      const now = flatten(after);
      return [...new Set([...Object.keys(was), ...Object.keys(now)])]
        .filter((field) => JSON.stringify(was[field] ?? null) !== JSON.stringify(now[field] ?? null))
        .map((field) => ({ field, before: was[field] ?? null, after: now[field] ?? null }));
    }
    case "UNMERGE":
      return [];
    case "UPDATE": {
      const changes: RawChange[] = [];
      for (const [key, value] of Object.entries(diff ?? {})) {
        if (key === "customFields" && asObject(value) && !isBeforeAfter(value)) {
          for (const [customKey, customValue] of Object.entries(value as object)) {
            changes.push(isBeforeAfter(customValue)
              ? { field: `customFields.${customKey}`, before: (customValue as any).before ?? null, after: (customValue as any).after ?? null }
              : { field: `customFields.${customKey}`, after: customValue, beforeUnknown: true });
          }
        } else if (isBeforeAfter(value)) changes.push({ field: key, before: (value as any).before ?? null, after: (value as any).after ?? null });
        else changes.push({ field: key, after: value, beforeUnknown: true });
      }
      return changes;
    }
    default:
      return null;
  }
}

function fieldInfo(entity: HistoryEntity, field: string, ctx: HistoryContext): FieldInfo | null {
  if (field.startsWith("customFields.")) {
    if (entity === "NOTE") return null;
    const key = field.slice("customFields.".length);
    const custom = ctx.customFields.get(`${entity}:${key}`);
    return custom ? { label: custom.label, kind: "CUSTOM", custom } : { label: humanize(key), kind: "TEXT" };
  }
  return STANDARD_FIELDS[entity][field] ?? null;
}

function optionLabel(custom: CustomFieldInfo, value: unknown) {
  return custom.options.find((option) => option.value === String(value))?.label ?? String(value);
}

function phone(value: unknown, ctx: HistoryContext) {
  try { return formatPhone(value, "DASHED", ctx.phoneCountry) || String(value); } catch { return String(value); }
}

function resolve(info: FieldInfo, value: unknown, ctx: HistoryContext): { type: ChangeValueType; value: unknown } {
  const text = (resolved: unknown) => ({ type: "TEXT" as const, value: isEmpty(value) ? null : resolved });
  switch (info.kind) {
    case "USER": { const person = ctx.users.get(String(value)); return text(person?.name || person?.email || "Unknown user"); }
    case "LEAD_STATUS": return text(ctx.leadStatuses.get(String(value)) ?? statusDisplay("leadStatus", value).label);
    case "STAGE": return text(ctx.stages.get(String(value)) ?? "Deleted stage");
    case "OPPORTUNITY_TYPE": return text(ctx.opportunityTypes.get(String(value)) ?? "Deleted type");
    case "ACTIVITY_TYPE": return text(ctx.activityTypes.get(String(value)) ?? "Deleted type");
    case "PRIORITY": return text(statusDisplay("priority", value).label);
    case "OUTCOME": return text(statusDisplay("outcome", value).label);
    case "SLA": return text(statusDisplay("sla", value).label);
    case "LEAD_REF":
    case "OPPORTUNITY_REF": return text(ctx.records.get(String(value)) ?? "Deleted record");
    case "PHONE": return text(phone(value, ctx));
    case "CUSTOM": {
      const custom = info.custom!;
      const type = String(custom.type).toUpperCase();
      if (isEmpty(value)) return { type: type === "BOOLEAN" || type === "CHECKBOX" ? "BOOLEAN" : "TEXT", value: null };
      if (["DROPDOWN", "SELECT", "PICKLIST", "RADIO"].includes(type)) return text(optionLabel(custom, value));
      if (["MULTI_SELECT", "MULTISELECT"].includes(type)) return { type: "LIST", value: (Array.isArray(value) ? value : [value]).map((item) => optionLabel(custom, item)) };
      if (type === "BOOLEAN" || type === "CHECKBOX") return { type: "BOOLEAN", value: value === true || value === "true" };
      if (type === "CURRENCY") return { type: "MONEY", value: Number(value) };
      if (type === "PERCENT") return { type: "PERCENT", value: Number(value) };
      if (type === "NUMBER" || type === "DECIMAL") return { type: "NUMBER", value: Number(value) };
      if (type === "DATE") return { type: "DATE", value };
      if (type === "DATETIME") return { type: "DATETIME", value };
      if (type === "PHONE") return text(phone(value, ctx));
      if (type === "TEXTAREA" || type === "LONG_TEXT") return { type: "LONG_TEXT", value };
      return text(String(value));
    }
    default:
      return { type: info.kind as ChangeValueType, value: isEmpty(value) ? null : value };
  }
}

function withSourceLabel(source: ChangeSource | null, ctx: HistoryContext) {
  if (!source || source.label || !source.id) return source;
  return { ...source, label: ctx.sourceLabels.get(`${source.kind}:${source.id}`) ?? null };
}

function reasonOf(row: AuditRowLike, action: string, ctx: HistoryContext) {
  const diff = asObject(row.diff);
  if (action === "MERGE") return `Merged with ${ctx.records.get(String(diff?.loserId)) ?? "another record"}`;
  if (action === "UNMERGE") return "Merge undone";
  if (action === "ASSIGN" && typeof diff?.reason === "string") return diff.reason;
  const reason = asObject(row.metadata)?.reason;
  return typeof reason === "string" ? reason : null;
}

// Field values of a snapshot (a deleted item's last values, a created record's first ones).
export function snapshotFields(snapshot: unknown, ctx: HistoryContext, entity: { type: HistoryEntity; typeId?: string | null }): FieldChange[] {
  const entry = toChangeEntry({ id: "snapshot", action: "CREATE", entityType: entity.type, entityId: "", before: null, after: snapshot, diff: null, metadata: null, userId: null, createdAt: new Date(0) }, ctx, entity);
  return entry?.changes ?? [];
}

export function toChangeEntry(row: AuditRowLike, ctx: HistoryContext, entity: { type: HistoryEntity; typeId?: string | null }): ChangeEntry | null {
  const action = String(row.action ?? "").toUpperCase();
  if (!SHOWN_ACTIONS.has(action)) return null;
  const raw = rawChanges(row, action);
  if (!raw) return null;
  const hidden = ctx.hidden(entity.type, entity.typeId ?? null);
  const changes: FieldChange[] = [];
  for (const change of raw) {
    const info = fieldInfo(entity.type, change.field, ctx);
    if (!info) continue;
    const key = change.field.startsWith("customFields.") ? change.field.slice("customFields.".length) : change.field;
    if (hidden.has(key)) continue;
    const after = resolve(info, change.after, ctx);
    if (change.beforeUnknown) {
      changes.push({ field: change.field, label: info.label, type: after.type, beforeUnknown: true, after: after.value });
      continue;
    }
    const before = resolve(info, change.before, ctx);
    if (JSON.stringify(before.value) === JSON.stringify(after.value)) continue;
    changes.push({ field: change.field, label: info.label, type: after.type, before: before.value, after: after.value });
  }
  if (!changes.length && (action === "UPDATE" || action === "ASSIGN" || action === "AUTOMATION_UPDATE")) return null;
  const metadata = asObject(row.metadata) ?? {};
  const source = withSourceLabel(normalizeStoredSource(metadata, row.diff), ctx);
  const by = describeChangeSource(source, row.userId ? ctx.users.get(row.userId) : null, {
    isAdmin: ctx.isAdmin,
    impersonator: metadata.impersonatedBy ? ctx.users.get(String(metadata.impersonatedBy)) : null,
  });
  const shownAction = action === "ASSIGN" || action === "AUTOMATION_UPDATE" ? "UPDATE" : (action as ChangeEntry["action"]);
  return { id: row.id, at: iso(row.createdAt), action: shownAction, by, reason: reasonOf(row, action, ctx), changes };
}

// Newest first in, newest first out. Rows from one save (same actor, within `windowMs`) become
// one item; an older CREATE absorbs the updates right after it. Per field the oldest "before"
// and the newest "after" are kept.
export function groupChangeEntries(entries: ChangeEntry[], windowMs = 2000): ChangeEntry[] {
  const groups: ChangeEntry[] = [];
  const solo = new Set(["DELETE", "MERGE", "UNMERGE"]);
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    const joinable = !!last
      && last.by.kind === entry.by.kind && last.by.text === entry.by.text
      && Math.abs(Date.parse(last.at) - Date.parse(entry.at)) <= windowMs
      && !solo.has(last.action) && !solo.has(entry.action) && last.action !== "CREATE";
    if (!joinable) {
      groups.push({ ...entry, changes: entry.changes.map((change) => ({ ...change })) });
      continue;
    }
    for (const change of entry.changes) {
      const existing = last.changes.find((item) => item.field === change.field);
      if (!existing) last.changes.push({ ...change });
      else if (change.beforeUnknown) { delete existing.before; existing.beforeUnknown = true; }
      else existing.before = change.before;
    }
    if (entry.action === "CREATE") last.action = "CREATE";
    last.reason = last.reason ?? entry.reason;
  }
  return groups;
}

export function historyContextFrom(parts: Partial<Omit<HistoryContext, "hidden" | "isAdmin">> & { user: HistoryUser }): HistoryContext {
  const cache = new Map<string, Set<string>>();
  return {
    isAdmin: !!(parts.user.isTenantAdmin || parts.user.isPlatformAdmin),
    phoneCountry: parts.phoneCountry ?? "IN",
    users: parts.users ?? new Map(),
    leadStatuses: parts.leadStatuses ?? new Map(),
    stages: parts.stages ?? new Map(),
    opportunityTypes: parts.opportunityTypes ?? new Map(),
    activityTypes: parts.activityTypes ?? new Map(),
    records: parts.records ?? new Map(),
    customFields: parts.customFields ?? new Map(),
    sourceLabels: parts.sourceLabels ?? new Map(),
    hidden(entity, typeId) {
      if (entity === "NOTE") return new Set();
      const key = `${entity}:${typeId ?? ""}`;
      if (!cache.has(key)) {
        const permissions = fieldPermissionMap(parts.user as any, PERMISSION_MODULE[entity], typeId);
        cache.set(key, new Set(Object.entries(permissions).filter(([, access]) => access === "hidden").map(([field]) => field)));
      }
      return cache.get(key)!;
    },
  };
}

function idsOf(row: AuditRowLike, field: string) {
  const out: string[] = [];
  const push = (value: unknown) => { if (typeof value === "string" && value) out.push(value); };
  const diff = asObject(row.diff);
  push(asObject(row.before)?.[field]);
  push(asObject(row.after)?.[field]);
  push(asObject(diff?.[field])?.before);
  push(asObject(diff?.[field])?.after);
  push(asObject(diff?.fields)?.[field]);
  return out;
}

const LEGACY_SOURCE_TABLES: Record<string, string> = { AUTOMATION: "AutomationV2", API_KEY: "ApiKey", ASSIGNMENT_RULE: "AssignmentRule" };

// Everything toChangeEntry needs for these rows, in a fixed number of queries (no N+1).
export async function loadHistoryContext(user: HistoryUser, rows: AuditRowLike[], extra: { userIds?: string[]; recordIds?: string[] } = {}): Promise<HistoryContext> {
  const tenantId = user.tenantId;
  const userIds = new Set(extra.userIds ?? []);
  const recordIds = new Set(extra.recordIds ?? []);
  const legacy: Record<string, Set<string>> = { AUTOMATION: new Set(), API_KEY: new Set(), ASSIGNMENT_RULE: new Set() };
  for (const row of rows) {
    if (row.userId) userIds.add(row.userId);
    const impersonator = asObject(row.metadata)?.impersonatedBy;
    if (typeof impersonator === "string") userIds.add(impersonator);
    idsOf(row, "ownerId").forEach((id) => userIds.add(id));
    [...idsOf(row, "leadId"), ...idsOf(row, "opportunityId")].forEach((id) => recordIds.add(id));
    const loser = asObject(row.diff)?.loserId;
    if (typeof loser === "string") recordIds.add(loser);
    const source = normalizeStoredSource(row.metadata, row.diff);
    if (source?.id && !source.label && legacy[source.kind]) legacy[source.kind].add(source.id);
  }
  if (!tenantId) return historyContextFrom({ user });
  const byIds = <T extends Record<string, any>>(sql: string, ids: Set<string>) =>
    (ids.size ? query<T>(sql, [tenantId, [...ids]]) : Promise.resolve([] as T[]));
  const [users, statuses, opportunityTypes, activityTypes, fields, leads, opportunities, phoneCountry, ...legacyRows] = await Promise.all([
    byIds<{ id: string; name: string | null; email: string | null }>(`select id, name, email from "User" where "tenantId" = $1 and id = any($2::text[])`, userIds),
    listLeadStatusesForTenant(user as any, { includeInactive: true }).catch(() => []),
    listOpportunityTypesForTenant(user as any).catch(() => []),
    listActivityTypesForTenant(user as any).catch(() => []),
    query<{ object: string; key: string; label: string; type: string; options: unknown }>(
      `select od.name as object, fd.key, fd.label, fd.type, fd.options
         from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
        where fd."tenantId" = $1 and fd."isCustom" = true and od.name in ('lead', 'opportunity', 'activity')
        order by fd."deletedAt" desc nulls first`,
      [tenantId],
    ),
    byIds<{ id: string; name: string }>(`select id, name from "Lead" where "tenantId" = $1 and id = any($2::text[])`, recordIds),
    byIds<{ id: string; title: string }>(`select id, title from "Opportunity" where "tenantId" = $1 and id = any($2::text[])`, recordIds),
    getTenantPhoneCountry(tenantId),
    ...Object.entries(legacy).map(([kind, ids]) => byIds<{ id: string; name: string }>(`select id, name from "${LEGACY_SOURCE_TABLES[kind]}" where "tenantId" = $1 and id = any($2::text[])`, ids).then((list) => list.map((item) => [`${kind}:${item.id}`, item.name] as const))),
  ]);
  const customFields = new Map<string, CustomFieldInfo>();
  for (const field of fields) {
    const key = `${field.object.toUpperCase()}:${field.key}`;
    if (customFields.has(key)) continue; // an active field wins over a deleted one with the same key
    const options = (Array.isArray(field.options) ? field.options : []).map((option: any) =>
      typeof option === "string" ? { value: option, label: option } : { value: String(option?.value ?? option?.label ?? ""), label: String(option?.label ?? option?.value ?? "") });
    customFields.set(key, { label: field.label, type: field.type, options });
  }
  return historyContextFrom({
    user,
    phoneCountry,
    users: new Map(users.map((item) => [item.id, { name: item.name, email: item.email }])),
    leadStatuses: new Map((statuses as any[]).map((status) => [status.key, status.label])),
    stages: new Map((opportunityTypes as any[]).flatMap((type) => [...(type.stages ?? []), ...(type.archivedStages ?? [])].map((stage: any) => [stage.id, stage.label || stage.name || stage.id]))),
    opportunityTypes: new Map((opportunityTypes as any[]).map((type) => [type.id, type.name])),
    activityTypes: new Map((activityTypes as any[]).map((type) => [type.id, type.name])),
    records: new Map([...leads.map((item) => [item.id, item.name] as const), ...opportunities.map((item) => [item.id, item.title] as const)]),
    customFields,
    sourceLabels: new Map(legacyRows.flat()),
  });
}
```
  Before relying on them, check three names against the schema: `listLeadStatusesForTenant`'s `includeInactive` option (`lead-statuses-postgres.ts:62`), the `ApiKey` and `AssignmentRule` table names and that both have `name` and `"tenantId"` (`/usr/bin/grep -n 'CREATE TABLE public."ApiKey"\|CREATE TABLE public."AssignmentRule"' -A6 db-bootstrap/base-schema.sql`).
- [ ] Step 4: run `npx vitest run tests/change-history.test.ts`. Expected: all pass. If the CREATE test's order differs, the catalogue order is not used on purpose: values appear in snapshot order (name, status, then custom fields), which matches the test.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. No UI yet.


### Task A7-10: Record feed API for the Activity tab (activities, notes and tombstones, paged on the server)

**Why:** Requirements 2, 3, 6, 7 and 9. The browser today merges one page of activities with **all** notes (`record-activity-feed.tsx:60-74`), so the order is wrong past the first page, notes are unpaged, deleted items are invisible, call/message facts are free text, and every row's details are computed in the component. One endpoint returns the merged, paged feed with every item fully described:
- **One ordered list** from a single `union all` over activities (with the list's own record access, `buildWhere`), notes, and DELETE audit rows of activities/notes that belonged to this record (tombstones), ordered by `(at, id)` with a cursor, 25 per page.
- **Batched hydration:** for the page's ids: activities, notes, tombstones, their audit history, call logs, outbox rows, custom field values, plus `loadHistoryContext`. The number of queries does not depend on the page size.
- **No field twice:** the summary has type, outcome, excerpt, added by, time. The details list everything else; generated lines in call/message notes ("Direction: …", "To: …", the message body) are removed from "Notes" because they are shown as facts.
- **Permissions:** the record must be visible (`assertRecordVisibleForUser`), activity fields are masked per activity type (`maskActivityForUser`), hidden custom fields and hidden history fields are dropped (A7-9), and when the lead's `phone` (or `email`) is hidden for this person, call numbers (or the message recipient) are not shown either.
- Read-only (owner decision): no edit or delete actions.

**Files:**
- Create `src/lib/server/record-feed.ts`.
- Create `src/app/api/records/[entityType]/[entityId]/feed/route.ts`.
- Modify `src/lib/repositories/activities-postgres.ts`: export `maskActivityForUser` and `ACTIVITY_COLUMNS`.
- Modify `src/lib/server/change-history.ts`: export `fieldValue`.
- Create `tests/record-feed.test.ts`.

**Interfaces:**
- Consumes: `buildWhere`, `ACTIVITY_COLUMNS`, `maskActivityForUser`, `listActivityTypesForTenant` (activities-postgres); `NOTE_COLUMNS` (A7-5); `assertRecordVisibleForUser` (`crm.ts:611`); `loadHistoryContext`, `toChangeEntry`, `groupChangeEntries`, `snapshotFields`, `fieldValue` (A7-9); `describeChangeSource`, `cleanSource` (A7-1); `loadCustomFieldValues`; `statusDisplay`; `formatPhone`.
- Produces:
  - `GET /api/records/{lead|opportunity}/{id}/feed?cursor=&kind=all|notes|<activityTypeId>&since=<ISO>` → `200 FeedPage` (`{ items: FeedItem[], nextCursor: string | null }`); `404` when the record isn't visible; `400` for another entity type.
  - `record-feed.ts`: `getRecordFeedForUser(user, entityType, entityId, options)`, and pure helpers `encodeFeedCursor`, `decodeFeedCursor`, `buildFeedQuery`, `userNotes`, `firstLine`.
  - `change-history.ts`: `export function fieldValue(entity: HistoryEntity, field: string, value: unknown, ctx: HistoryContext): { label: string; type: ChangeValueType; value: unknown } | null` (null for unknown or hidden fields; typeId-aware via a 5th optional `typeId` argument).

- [ ] Step 1: failing test. Create `tests/record-feed.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.hoisted(() => vi.fn());
const visible = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: vi.fn(async () => null), execute: vi.fn(async () => 1), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/server/crm", () => ({ assertRecordVisibleForUser: visible }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ listLeadStatusesForTenant: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ listOpportunityTypesForTenant: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn() }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  loadCustomFieldValues: vi.fn(async () => Object.assign(new Map([["act-1", { course: "mba" }]]), { labels: { course: "Course" } })),
  saveCustomFieldValues: vi.fn(),
}));
vi.mock("@/lib/repositories/activities-postgres", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repositories/activities-postgres")>()),
  listActivityTypesForTenant: vi.fn(async () => [{ id: "type-call", name: "Call", icon: "Phone", color: "#3b82f6", isSystem: true, systemKey: "CALL" }]),
}));

import { buildFeedQuery, decodeFeedCursor, encodeFeedCursor, getRecordFeedForUser, userNotes } from "@/lib/server/record-feed";

const admin = { id: "u-priya", tenantId: "t1", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
const callActivity = {
  id: "act-1", tenantId: "t1", typeId: "type-call", leadId: "lead-1", opportunityId: null, outcome: "SUCCESS",
  notes: "Direction: OUTBOUND\nProvider call ID: c-9\nFrom: +919000000001\nTo: +919876543210\nDuration: 192s\nAsked about hostel fees",
  dueAt: null, completedAt: "2026-12-03T08:33:00.000Z", slaStatus: "MET", slaTarget: null, isRecurring: false, recurrenceRule: null, seriesId: null,
  createdAt: "2026-12-03T08:30:00.000Z", updatedAt: "2026-12-03T09:00:00.000Z", createdBy: "u-priya",
  createdSource: { kind: "TELEPHONY", label: "Plivo (call)" }, updatedBy: "u-ravi", updatedSource: null,
};

function route(pageRows: Array<{ kind: string; id: string; at: string }>) {
  queryMock.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes("union all")) return pageRows;
    if (text.includes('from "Activity"')) return [callActivity];
    if (text.includes('from "TelephonyCallLog"')) return [{ id: "call-1", activityId: "act-1", direction: "OUTBOUND", fromNumber: "+919000000001", toNumber: "+919876543210", duration: 192, recordingUrl: "vps://x.mp3", agentId: "u-priya", status: "completed" }];
    if (text.includes('from "AuditLog"') && text.includes("'UPDATE'")) return [{ id: "au-1", action: "UPDATE", entityType: "ACTIVITY", entityId: "act-1", before: { outcome: "FOLLOW_UP_NEEDED" }, after: { outcome: "SUCCESS" }, diff: { outcome: { before: "FOLLOW_UP_NEEDED", after: "SUCCESS" } }, metadata: null, userId: "u-ravi", createdAt: "2026-12-03T09:00:00.000Z" }];
    if (text.includes('from "AuditLog"') && text.includes("id = any")) return [{ id: "del-1", action: "DELETE", entityType: "NOTE", entityId: "n9", before: { id: "n9", entityType: "LEAD", entityId: "lead-1", content: "Old note\nsecond line", authorId: "u-priya", createdAt: "2026-12-01T08:00:00.000Z" }, after: null, diff: null, metadata: null, userId: "u-ravi", createdAt: "2026-12-02T10:00:00.000Z" }];
    if (text.includes('from "User"')) return [{ id: "u-priya", name: "Priya Nair", email: "p@x" }, { id: "u-ravi", name: "Ravi K", email: "r@x" }];
    if (text.includes('from "FieldDefinition"')) return [{ object: "activity", key: "course", label: "Course", type: "DROPDOWN", options: [{ value: "mba", label: "MBA" }] }];
    return [];
  });
}

beforeEach(() => {
  queryMock.mockReset();
  visible.mockReset().mockResolvedValue(undefined);
});

describe("record feed helpers (A7-10)", () => {
  it("round-trips the cursor and rejects junk", () => {
    const cursor = encodeFeedCursor({ at: "2026-12-03T08:30:00.000Z", id: "act-1" });
    expect(decodeFeedCursor(cursor)).toEqual({ at: "2026-12-03T08:30:00.000Z", id: "act-1" });
    expect(decodeFeedCursor("not-a-cursor")).toBeNull();
  });

  it("keeps only what a person wrote in a call's notes", () => {
    expect(userNotes(callActivity.notes, "call")).toBe("Asked about hostel fees");
    expect(userNotes("Subject: Fees\nTo: a@x\nSent by campaign\n\nHello there\nCan you pay?", "message", { body: "Hello there\nCan you pay?" })).toBeNull();
    expect(userNotes("Plain note", null)).toBe("Plain note");
  });

  it("merges activities, notes and tombstones for the record in one ordered, paged query", () => {
    const { sql, values } = buildFeedQuery(admin, "LEAD", "lead-1", { kind: "all", cursor: { at: "2026-12-03T08:30:00.000Z", id: "x" }, since: null, limit: 25 });
    expect(sql.match(/union all/g)).toHaveLength(3);
    expect(sql).toContain('from "Activity"');
    expect(sql).toContain('"leadId" = $');
    expect(sql).toContain('from "Note"');
    expect(sql).toContain("action = 'DELETE' and \"entityType\" = 'ACTIVITY' and before->>'leadId' = $");
    expect(sql).toContain("before->>'entityType' = 'LEAD' and before->>'entityId' = $");
    expect(sql).toContain("order by at desc, id desc limit $");
    expect(values).toContain(26);
    const notesOnly = buildFeedQuery(admin, "OPPORTUNITY", "opp-1", { kind: "notes", cursor: null, since: null, limit: 25 });
    expect(notesOnly.sql).not.toContain('from "Activity"');
    const typeOnly = buildFeedQuery(admin, "OPPORTUNITY", "opp-1", { kind: "type-call", cursor: null, since: "2026-11-01T00:00:00.000Z", limit: 25 });
    expect(typeOnly.sql).not.toContain('from "Note"');
    expect(typeOnly.sql).toContain('"typeId" = $');
    expect(typeOnly.sql).toContain("before->>'typeId' = $");
  });
});

describe("getRecordFeedForUser (A7-10)", () => {
  it("describes a call without repeating the summary in the details", async () => {
    route([{ kind: "activity", id: "act-1", at: "2026-12-03T08:30:00.000Z" }]);
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    const [item] = page.items;
    expect(item).toMatchObject({ kind: "activity", title: "Call", outcome: { label: "Successful" }, excerpt: "Asked about hostel fees", addedBy: { text: "Plivo (call)" } });
    const labels = item.details.map((field) => field.label);
    expect(labels).toEqual(["Notes", "Direction", "From", "To", "Agent", "Duration", "Recording", "Completed", "SLA", "Course", "Added", "Last modified"]);
    expect(item.details.find((field) => field.label === "To")).toMatchObject({ value: "+91-9876543210" });
    expect(item.details.find((field) => field.label === "Recording")).toMatchObject({ href: "/api/telephony/call-recordings/call-1/media" });
    expect(item.details.find((field) => field.label === "Course")).toMatchObject({ value: "MBA" });
    expect(item.details.find((field) => field.label === "Last modified")).toMatchObject({ actor: { text: "Ravi K" }, value: "2026-12-03T09:00:00.000Z" });
    expect(item.history[0].changes).toEqual([{ field: "outcome", label: "Outcome", type: "TEXT", before: "Follow-up needed", after: "Successful" }]);
    expect(labels).not.toContain("Outcome");
  });

  it("keeps a deleted note as a tombstone with its last content", async () => {
    route([{ kind: "deleted", id: "del-1", at: "2026-12-02T10:00:00.000Z" }]);
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    expect(page.items[0]).toMatchObject({ kind: "deleted", entity: "NOTE", title: "Note deleted", excerpt: "Old note", addedBy: { text: "Ravi K" } });
    expect(page.items[0].details[0]).toMatchObject({ label: "Note", value: "Old note\nsecond line" });
  });

  it("uses the same number of queries for one item and for a full page", async () => {
    route([{ kind: "activity", id: "act-1", at: "2026-12-03T08:30:00.000Z" }]);
    await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    const one = queryMock.mock.calls.length;
    queryMock.mockClear();
    route(Array.from({ length: 26 }, (_, index) => ({ kind: "activity", id: `act-${index}`, at: new Date(Date.UTC(2026, 11, 3, 8, 30 - index)).toISOString() })));
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    expect(queryMock.mock.calls.length).toBe(one);
    expect(page.nextCursor).not.toBeNull();
  });

  it("answers not found when the record isn't visible", async () => {
    visible.mockRejectedValue(new Error("RECORD_NOT_FOUND"));
    await expect(getRecordFeedForUser(admin, "LEAD", "lead-1", {})).rejects.toThrow("RECORD_NOT_FOUND");
  });
});
```
  (The page mock returns one activity row whatever ids are asked for; that is enough to count queries. The "26 rows" page proves `limit + 1` produces a cursor.)
- [ ] Step 2: run `npx vitest run tests/record-feed.test.ts`. Expected failure: `Failed to resolve import "@/lib/server/record-feed"`.
- [ ] Step 3: implementation.
  1. `activities-postgres.ts`: change `const ACTIVITY_COLUMNS` to `export const ACTIVITY_COLUMNS` and `function maskActivityForUser` to `export function maskActivityForUser`.
  2. `change-history.ts`: add
```ts
// One field's label and display value (the feed's custom fields and facts), or null when the
// field is unknown, internal or hidden for this person.
export function fieldValue(entity: HistoryEntity, field: string, value: unknown, ctx: HistoryContext, typeId: string | null = null) {
  const info = fieldInfo(entity, field, ctx);
  if (!info) return null;
  const key = field.startsWith("customFields.") ? field.slice("customFields.".length) : field;
  if (ctx.hidden(entity, typeId).has(key)) return null;
  const resolved = resolve(info, value, ctx);
  return { label: info.label, type: resolved.type, value: resolved.value };
}
```
  3. Create `src/lib/server/record-feed.ts`:
```ts
import { query } from "@/lib/db/query";
import { cleanSource, describeChangeSource, type ChangeActor } from "@/lib/change-source";
import { statusDisplay } from "@/lib/display/status";
import { formatPhone } from "@/lib/phone";
import { ACTIVITY_COLUMNS, buildWhere, listActivityTypesForTenant, maskActivityForUser } from "@/lib/repositories/activities-postgres";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { NOTE_COLUMNS } from "@/lib/repositories/notes-postgres";
import { assertRecordVisibleForUser } from "@/lib/server/crm";
import { fieldValue, groupChangeEntries, loadHistoryContext, snapshotFields, toChangeEntry, type AuditRowLike, type HistoryContext } from "@/lib/server/change-history";
import type { ChangeEntry, FeedField, FeedItem, FeedPage } from "@/types/record-feed";

// The Activity tab (activity-history plan A7-10): activities, notes and tombstones of one lead or
// opportunity, newest first, 25 at a time. Read-only. Everything is hydrated per page in a fixed
// number of queries (no per-item lookups).

type FeedUser = { id: string; tenantId: string | null; role?: any; permissionTemplates?: any[] | null; teamId?: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null; recordScopeActorId?: string | null };
export type FeedEntity = "LEAD" | "OPPORTUNITY";
export type FeedOptions = { cursor?: string | null; kind?: string | null; since?: string | null; limit?: number };
type Cursor = { at: string; id: string };

export const FEED_PAGE_SIZE = 25;
const CHANNEL_LABEL: Record<string, string> = { EMAIL: "Email", WHATSAPP: "WhatsApp", SMS: "SMS" };

export function encodeFeedCursor(cursor: Cursor) {
  return Buffer.from(`${cursor.at}|${cursor.id}`).toString("base64url");
}

export function decodeFeedCursor(value: string | null | undefined): Cursor | null {
  if (!value) return null;
  try {
    const [at, id] = Buffer.from(value, "base64url").toString("utf8").split("|");
    return at && id && !Number.isNaN(Date.parse(at)) ? { at: new Date(at).toISOString(), id } : null;
  } catch {
    return null;
  }
}

export function firstLine(text: string | null | undefined) {
  const line = String(text ?? "").split("\n").map((part) => part.trim()).find(Boolean);
  return line ? line.slice(0, 300) : null;
}

const CALL_PREFIXES = ["Direction:", "Provider call ID:", "From:", "To:", "Agent ID:", "Started:", "Ended:", "Duration:", "Hangup cause:", "Hangup source:", "Plivo dial leg:", "Recording available in CRM", "Recording:"];
const MESSAGE_PREFIXES = ["Subject:", "To:", "Sent by "];

// What a person wrote in the notes of a call or a sent message: the lines the CRM generated are
// shown as call/message facts instead (requirement 3: no field twice).
export function userNotes(notes: string | null | undefined, kind: "call" | "message" | null, message?: { body?: string | null } | null) {
  if (!notes) return null;
  let text = notes;
  if (kind === "message" && message?.body) {
    const body = message.body.length > 1000 ? `${message.body.slice(0, 1000)}…` : message.body;
    text = text.replace(body, "");
  }
  const prefixes = kind === "call" ? CALL_PREFIXES : kind === "message" ? MESSAGE_PREFIXES : [];
  const kept = text.split("\n").filter((line) => !prefixes.some((prefix) => line.startsWith(prefix))).join("\n").trim();
  return kept || null;
}

export function buildFeedQuery(user: FeedUser, entityType: FeedEntity, entityId: string, options: { kind: string; cursor: Cursor | null; since: string | null; limit: number }) {
  const scope = buildWhere(user as any, null);
  const values: unknown[] = [...scope.values];
  const p = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const record = p(entityId);
  const tenant = p(user.tenantId);
  const link = entityType === "LEAD" ? "leadId" : "opportunityId";
  const window = (at: string, id: string) =>
    `${options.since ? ` and ${at} >= ${p(options.since)}::timestamptz` : ""}${options.cursor ? ` and (${at}, ${id}) < (${p(options.cursor.at)}::timestamptz, ${p(options.cursor.id)})` : ""}`;
  const branches: string[] = [];
  if (options.kind !== "notes") {
    const type = options.kind !== "all" ? p(options.kind) : null;
    branches.push(`select 'activity' as kind, id, "createdAt" as at from "Activity" ${scope.sql} and "${link}" = ${record}${type ? ` and "typeId" = ${type}` : ""}${window('"createdAt"', "id")}`);
    branches.push(`select 'deleted' as kind, id, "createdAt" as at from "AuditLog" where "tenantId" = ${tenant} and action = 'DELETE' and "entityType" = 'ACTIVITY' and before->>'${link}' = ${record}${type ? ` and before->>'typeId' = ${type}` : ""}${window('"createdAt"', "id")}`);
  }
  if (options.kind === "all" || options.kind === "notes") {
    branches.push(`select 'note' as kind, id, "createdAt" as at from "Note" where "tenantId" = ${tenant} and "entityType" = '${entityType}' and "entityId" = ${record}${window('"createdAt"', "id")}`);
    branches.push(`select 'deleted' as kind, id, "createdAt" as at from "AuditLog" where "tenantId" = ${tenant} and action = 'DELETE' and "entityType" = 'NOTE' and before->>'entityType' = '${entityType}' and before->>'entityId' = ${record}${window('"createdAt"', "id")}`);
  }
  const sql = `select kind, id, at from (${branches.join(" union all ")}) feed order by at desc, id desc limit ${p(options.limit + 1)}`;
  return { sql, values };
}

function iso(value: unknown) {
  return value instanceof Date ? value.toISOString() : value ? new Date(String(value)).toISOString() : null;
}

function phone(value: unknown, ctx: HistoryContext) {
  if (!value) return null;
  try { return formatPhone(value, "DASHED", ctx.phoneCountry) || String(value); } catch { return String(value); }
}

function field(label: string, type: FeedField["type"], value: unknown, extra: Partial<FeedField> = {}): FeedField[] {
  return value === null || value === undefined || value === "" ? [] : [{ label, type, value, ...extra }];
}

function actorOf(source: unknown, userId: string | null | undefined, ctx: HistoryContext): ChangeActor {
  return describeChangeSource(cleanSource(source), userId ? ctx.users.get(userId) : null, { isAdmin: ctx.isAdmin });
}

function lastModified(row: any, ctx: HistoryContext) {
  if (!row.updatedBy && !row.updatedSource) return null;
  return { by: actorOf(row.updatedSource, row.updatedBy, ctx), at: iso(row.updatedAt)! };
}

function whoWhen(label: string, by: ChangeActor, at: string | null): FeedField[] {
  return at ? [{ label, type: "DATETIME", value: at, actor: by }] : [];
}

function historyFor(rows: AuditRowLike[], ctx: HistoryContext, entity: { type: "ACTIVITY" | "NOTE"; typeId?: string | null }): ChangeEntry[] {
  return groupChangeEntries(rows.map((row) => toChangeEntry(row, ctx, entity)).filter((entry): entry is ChangeEntry => !!entry));
}

export async function getRecordFeedForUser(user: FeedUser, entityType: FeedEntity, entityId: string, options: FeedOptions): Promise<FeedPage> {
  await assertRecordVisibleForUser(user as any, entityType, entityId);
  if (!user.tenantId) return { items: [], nextCursor: null };
  const tenantId = user.tenantId;
  const limit = Math.min(50, Math.max(1, options.limit ?? FEED_PAGE_SIZE));
  const since = options.since && !Number.isNaN(Date.parse(options.since)) ? new Date(options.since).toISOString() : null;
  const page = buildFeedQuery(user, entityType, entityId, { kind: options.kind || "all", cursor: decodeFeedCursor(options.cursor), since, limit });
  const found = await query<{ kind: "activity" | "note" | "deleted"; id: string; at: string | Date }>(page.sql, page.values);
  const rows = found.slice(0, limit);
  const ids = (kind: string) => rows.filter((row) => row.kind === kind).map((row) => row.id);
  const activityIds = ids("activity");
  const noteIds = ids("note");
  const tombstoneIds = ids("deleted");

  const [activities, notes, tombstones, audits, calls, messages, customValues, types] = await Promise.all([
    query<any>(`select ${ACTIVITY_COLUMNS} from "Activity" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, activityIds]),
    query<any>(`select ${NOTE_COLUMNS} from "Note" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, noteIds]),
    query<AuditRowLike>(`select id, action, "entityType", "entityId", before, after, diff, metadata, "userId", "createdAt" from "AuditLog" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, tombstoneIds]),
    query<AuditRowLike>(
      `select id, action, "entityType", "entityId", before, after, diff, metadata, "userId", "createdAt" from "AuditLog"
        where "tenantId" = $1 and action in ('UPDATE', 'AUTOMATION_UPDATE')
          and (("entityType" = 'ACTIVITY' and "entityId" = any($2::text[])) or ("entityType" = 'NOTE' and "entityId" = any($3::text[])))
        order by "createdAt" desc, id desc`,
      [tenantId, activityIds, noteIds],
    ),
    query<any>(`select id, "activityId"::text as "activityId", direction, "fromNumber", "toNumber", duration, "recordingUrl", "agentId", status from "TelephonyCallLog" where "tenantId" = $1 and "activityId"::text = any($2::text[])`, [tenantId, activityIds]),
    query<any>(`select "activityId", channel, recipient, subject, body, status from "CommunicationOutbox" where "tenantId" = $1 and "activityId" = any($2::text[])`, [tenantId, activityIds]),
    loadCustomFieldValues(tenantId, "ACTIVITY", activityIds),
    listActivityTypesForTenant(user as any),
  ]);

  const userIds = [
    ...activities.flatMap((row) => [row.createdBy, row.updatedBy]),
    ...notes.flatMap((row) => [row.authorId, row.updatedBy]),
    ...tombstones.flatMap((row: any) => [row.before?.createdBy, row.before?.authorId]),
    ...calls.map((row) => row.agentId),
  ].filter(Boolean);
  const recordIds = activities.flatMap((row) => [row.leadId, row.opportunityId]).filter(Boolean);
  const ctx = await loadHistoryContext(user, [...audits, ...tombstones], { userIds, recordIds });

  const typeById = new Map((types as any[]).map((type) => [type.id, type]));
  const callByActivity = new Map(calls.map((row) => [row.activityId, row]));
  const messageByActivity = new Map(messages.map((row) => [row.activityId, row]));
  const auditsByEntity = new Map<string, AuditRowLike[]>();
  for (const row of audits) auditsByEntity.set(row.entityId, [...(auditsByEntity.get(row.entityId) ?? []), row]);
  const leadHidden = ctx.hidden("LEAD", null);
  const contextLink = entityType === "LEAD" ? "leadId" : "opportunityId";

  const activityItem = (raw: any): FeedItem => {
    const activity = maskActivityForUser(user as any, { ...raw, customFields: customValues.get(raw.id) ?? {} });
    const type = typeById.get(activity.typeId);
    const call = callByActivity.get(activity.id);
    const message = messageByActivity.get(activity.id);
    const notes = userNotes(activity.notes, call ? "call" : message ? "message" : null, message);
    const added = actorOf(activity.createdSource, activity.createdBy, ctx);
    const modified = lastModified(activity, ctx);
    const custom = Object.entries(activity.customFields ?? {}).flatMap(([key, value]) => {
      const resolved = fieldValue("ACTIVITY", `customFields.${key}`, value, ctx, activity.typeId);
      return resolved && resolved.value !== null ? [{ label: resolved.label, type: resolved.type, value: resolved.value }] : [];
    });
    const sla = activity.slaStatus && activity.slaStatus !== "PENDING" ? statusDisplay("sla", activity.slaStatus).label : null;
    const links: FeedItem["links"] = [];
    if (activity.leadId && contextLink !== "leadId") links.push({ label: `Lead: ${ctx.records.get(activity.leadId) ?? "open"}`, href: `/dashboard/leads/${activity.leadId}` });
    if (activity.opportunityId && contextLink !== "opportunityId") links.push({ label: `Opportunity: ${ctx.records.get(activity.opportunityId) ?? "open"}`, href: `/dashboard/opportunities/${activity.opportunityId}` });
    return {
      id: activity.id,
      kind: "activity",
      entity: "ACTIVITY",
      at: iso(activity.createdAt)!,
      icon: type?.icon ?? null,
      color: type?.color ?? null,
      title: type?.name ?? "Activity",
      outcome: activity.outcome ? statusDisplay(message ? "delivery" : "outcome", activity.outcome) : null,
      excerpt: message ? message.subject || firstLine(message.body) : firstLine(notes),
      addedBy: added,
      details: [
        ...field("Notes", "LONG_TEXT", notes),
        ...(message ? [
          ...field("Channel", "TEXT", CHANNEL_LABEL[String(message.channel).toUpperCase()] ?? message.channel),
          ...(leadHidden.has("email") || leadHidden.has("phone") ? [] : field("To", "TEXT", message.recipient)),
          ...field("Subject", "TEXT", message.subject),
          ...field("Message", "LONG_TEXT", message.body),
          ...field("Delivery status", "TEXT", statusDisplay("delivery", message.status).label),
        ] : []),
        ...(call ? [
          ...field("Direction", "TEXT", call.direction ? String(call.direction).charAt(0) + String(call.direction).slice(1).toLowerCase() : null),
          ...(leadHidden.has("phone") ? [] : [...field("From", "TEXT", phone(call.fromNumber, ctx)), ...field("To", "TEXT", phone(call.toNumber, ctx))]),
          ...field("Agent", "TEXT", call.agentId ? ctx.users.get(call.agentId)?.name ?? null : null),
          ...field("Duration", "DURATION", call.duration ?? null),
          ...(call.recordingUrl ? [{ label: "Recording", type: "TEXT" as const, value: "Play recording", href: `/api/telephony/call-recordings/${encodeURIComponent(call.id)}/media` }] : []),
        ] : []),
        ...field("Due", "DATETIME", iso(activity.dueAt)),
        ...field("Completed", "DATETIME", iso(activity.completedAt)),
        ...field("SLA", "TEXT", sla),
        ...field("SLA target", "DATETIME", sla ? iso(activity.slaTarget) : null),
        ...field("Repeats", "TEXT", activity.isRecurring ? activity.recurrenceRule || "Yes" : null),
        ...custom,
        ...whoWhen("Added", added, iso(activity.createdAt)),
        ...(modified ? whoWhen("Last modified", modified.by, modified.at) : []),
      ],
      links,
      lastModified: modified,
      history: historyFor(auditsByEntity.get(activity.id) ?? [], ctx, { type: "ACTIVITY", typeId: activity.typeId }),
    };
  };

  const noteItem = (note: any): FeedItem => {
    const added = actorOf(null, note.authorId, ctx);
    const modified = lastModified(note, ctx);
    return {
      id: note.id, kind: "note", entity: "NOTE", at: iso(note.createdAt)!, icon: "StickyNote", color: null, title: "Note",
      outcome: note.isPinned ? { label: "Pinned", tone: "info" } : null,
      excerpt: firstLine(note.content),
      addedBy: added,
      details: [...field("Note", "LONG_TEXT", note.content), ...whoWhen("Added", added, iso(note.createdAt)), ...(modified ? whoWhen("Last modified", modified.by, modified.at) : [])],
      links: [],
      lastModified: modified,
      history: historyFor(auditsByEntity.get(note.id) ?? [], ctx, { type: "NOTE" }),
    };
  };

  const tombstoneItem = (row: AuditRowLike): FeedItem => {
    const isNote = row.entityType === "NOTE";
    const before = row.before ?? {};
    const type = isNote ? null : typeById.get(before.typeId);
    const deletedBy = toChangeEntry(row, ctx, { type: isNote ? "NOTE" : "ACTIVITY", typeId: before.typeId ?? null })?.by ?? actorOf(null, row.userId, ctx);
    const last = snapshotFields(before, ctx, { type: isNote ? "NOTE" : "ACTIVITY", typeId: before.typeId ?? null });
    const text = last.find((change) => change.field === (isNote ? "content" : "notes"))?.after as string | undefined;
    return {
      id: row.id, kind: "deleted", entity: isNote ? "NOTE" : "ACTIVITY", at: iso(row.createdAt)!,
      icon: "Trash2", color: null, title: `${isNote ? "Note" : type?.name ?? "Activity"} deleted`, outcome: null,
      excerpt: firstLine(text),
      addedBy: deletedBy,
      details: [
        ...last.map((change) => ({ label: change.label, type: change.type, value: change.after })),
        ...whoWhen("Added", actorOf(null, before.authorId ?? before.createdBy, ctx), iso(before.createdAt)),
      ],
      links: [], lastModified: null, history: [],
    };
  };

  const activityById = new Map(activities.map((row) => [row.id, row]));
  const noteById = new Map(notes.map((row) => [row.id, row]));
  const tombstoneById = new Map(tombstones.map((row) => [row.id, row]));
  const items = rows.flatMap((row): FeedItem[] => {
    if (row.kind === "activity" && activityById.has(row.id)) return [activityItem(activityById.get(row.id))];
    if (row.kind === "note" && noteById.has(row.id)) return [noteItem(noteById.get(row.id))];
    if (row.kind === "deleted" && tombstoneById.has(row.id)) return [tombstoneItem(tombstoneById.get(row.id)!)];
    return [];
  });
  const last = rows[rows.length - 1];
  return { items, nextCursor: found.length > limit && last ? encodeFeedCursor({ at: iso(last.at)!, id: last.id }) : null };
}
```
  Notes for the executor: the test mock returns `callActivity` for every id, so the "26 rows" page yields one item per row id only where `activityById` has it (the mock returns one row with id `act-1`); the assertion is about query count and the cursor, not item count. `TelephonyCallLog."activityId"` may be a uuid column (`crm.ts:2288` uses `asUuidOrNull`), hence the `::text` casts. `statusDisplay("delivery", …)` maps QUEUED/SENT/DELIVERED/READ/CLICKED/FAILED/BOUNCED; check its keys (`src/lib/display/status.ts:58`) and add `NOT_SENT` there if it is missing.
  4. Create `src/app/api/records/[entityType]/[entityId]/feed/route.ts` (Next 16 route handler: `params` is a Promise, as in the existing routes):
```ts
import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { getRecordFeedForUser } from "@/lib/server/record-feed";

const ENTITIES = { lead: "LEAD", opportunity: "OPPORTUNITY" } as const;

// The Activity tab of a lead or opportunity (activity-history plan A7-10). Read-only.
export async function GET(request: Request, { params }: { params: Promise<{ entityType: string; entityId: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { entityType, entityId } = await params;
    const entity = ENTITIES[entityType as keyof typeof ENTITIES];
    if (!entity) return badRequest("Unknown record type");
    const url = new URL(request.url);
    const page = await getRecordFeedForUser(user, entity, entityId, {
      cursor: url.searchParams.get("cursor"),
      kind: url.searchParams.get("kind") ?? "all",
      since: url.searchParams.get("since"),
    });
    return NextResponse.json(page);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return NextResponse.json({ message: "Record not found" }, { status: 404 });
    return serverError("Failed to load activity", error);
  }
}
```
  Check `node_modules/next/dist/docs` for route handler signatures if `tsc` complains; copy the shape of `src/app/api/governance/history/[entityType]/[entityId]/route.ts`, which already compiles.
- [ ] Step 4: run `npx vitest run tests/record-feed.test.ts tests/change-history.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. Local DB, signed in, in the browser console: `await (await fetch('/api/records/lead/<id>/feed')).json()` returns items newest first; `?cursor=<nextCursor>` continues without repeats; a rep with OWN access gets 404 for someone else's lead. UI comes in A7-13.


### Task A7-11: History API: paged, grouped field changes for leads and opportunities

**Why:** Requirement 5. `getGovernanceHistoryForTenant` (`crm.ts:417-488`) returns every audit row of the record in one response, ungrouped, with raw values, and leaks hidden custom fields (see A7-9). The History tab gets the same builder as the Activity tab and pages 25 items at a time. Grouping and paging must agree: rows are read in a window of 80; if the window was full, the last (possibly incomplete) group is held back and the cursor points just before it, so a save is never split across pages.

**Files:**
- Create `src/lib/server/record-history.ts`.
- Modify `src/app/api/governance/history/[entityType]/[entityId]/route.ts`: LEAD and OPPORTUNITY use the new function and accept `?cursor=`; other types keep `getGovernanceHistoryForTenant` unchanged (nothing in the app calls them for other types today, but API users might).
- Create `tests/record-history.test.ts`.

**Interfaces:**
- Consumes: `assertRecordVisibleForUser`; `loadHistoryContext`, `toChangeEntry`, `groupChangeEntries` (A7-9); `encodeFeedCursor`/`decodeFeedCursor` (A7-10); index `AuditLog_entity_history_idx` (A7-2).
- Produces: `getRecordHistoryForUser(user, entityType: "LEAD" | "OPPORTUNITY", entityId, cursor?: string | null): Promise<HistoryPage>`; `GET /api/governance/history/{LEAD|OPPORTUNITY}/{id}?cursor=` → `{ items: ChangeEntry[], nextCursor }`.

- [ ] Step 1: failing test. Create `tests/record-history.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.hoisted(() => vi.fn());
const queryOneMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, execute: vi.fn(), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/server/crm", () => ({ assertRecordVisibleForUser: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ listLeadStatusesForTenant: vi.fn(async () => [{ key: "NEW", label: "New" }, { key: "CONTACTED", label: "Contacted" }]) }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ listOpportunityTypesForTenant: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ listActivityTypesForTenant: vi.fn(async () => []) }));

import { getRecordHistoryForUser, HISTORY_WINDOW } from "@/lib/server/record-history";
import { decodeFeedCursor } from "@/lib/server/record-feed";

const user = { id: "u1", tenantId: "t1", isTenantAdmin: true };
// Newest first, one second apart; each row by a different person so nothing groups unless asked.
const rows = (count: number, sameActorFrom = Infinity) => Array.from({ length: count }, (_, index) => ({
  id: `r${String(index).padStart(3, "0")}`, action: "UPDATE", entityType: "LEAD", entityId: "lead-1",
  before: null, after: null, diff: { name: { before: `n${index + 1}`, after: `n${index}` } }, metadata: null,
  userId: index >= sameActorFrom ? "same" : `u${index}`,
  createdAt: new Date(Date.UTC(2026, 11, 3, 9, 0, 0) - index * (index >= sameActorFrom ? 100 : 1000)).toISOString(),
}));

function serve(list: any[]) {
  queryMock.mockImplementation(async (sql: string, values: unknown[] = []) => {
    const text = String(sql);
    if (text.includes('from "AuditLog"')) return list;
    // Every author has a name, so only rows by the same person group.
    if (text.includes('from "User"')) return (values[1] as string[]).map((id) => ({ id, name: `Person ${id}`, email: null }));
    return [];
  });
}

beforeEach(() => {
  queryMock.mockReset();
  queryOneMock.mockReset().mockResolvedValue(null);
});

describe("getRecordHistoryForUser (A7-11)", () => {
  it("returns at most 25 items and a cursor after the 25th", async () => {
    serve(rows(30));
    const page = await getRecordHistoryForUser(user, "LEAD", "lead-1", null);
    expect(page.items).toHaveLength(25);
    expect(page.items[0].changes[0]).toMatchObject({ label: "Name", before: "n1", after: "n0" });
    expect(decodeFeedCursor(page.nextCursor)).toMatchObject({ id: "r024" });
  });

  it("holds back a group that may continue past a full window", async () => {
    const list = rows(HISTORY_WINDOW, 20); // rows 20.. are one actor, 100 ms apart: one group running to the window's end
    serve(list);
    const page = await getRecordHistoryForUser(user, "LEAD", "lead-1", null);
    expect(page.items).toHaveLength(20);
    expect(decodeFeedCursor(page.nextCursor)).toMatchObject({ id: "r019" });
  });

  it("has no cursor at the end", async () => {
    serve(rows(3));
    const page = await getRecordHistoryForUser(user, "LEAD", "lead-1", null);
    expect(page.items).toHaveLength(3);
    expect(page.nextCursor).toBeNull();
  });

  it("reads after the cursor and uses the history index order", async () => {
    serve([]);
    const { encodeFeedCursor } = await import("@/lib/server/record-feed");
    await getRecordHistoryForUser(user, "LEAD", "lead-1", encodeFeedCursor({ at: "2026-12-03T09:00:00.000Z", id: "r010" }));
    const [sql, values] = queryMock.mock.calls.find((call) => String(call[0]).includes('from "AuditLog"'))!;
    expect(String(sql)).toContain('("createdAt", id) < ($4::timestamptz, $5)');
    expect(String(sql)).toContain('order by "createdAt" desc, id desc');
    expect(values).toEqual(["t1", "LEAD", "lead-1", "2026-12-03T09:00:00.000Z", "r010", HISTORY_WINDOW]);
  });
});
```
- [ ] Step 2: run `npx vitest run tests/record-history.test.ts`. Expected failure: `Failed to resolve import "@/lib/server/record-history"`.
- [ ] Step 3: implementation.
  1. Create `src/lib/server/record-history.ts`:
```ts
import { query, queryOne } from "@/lib/db/query";
import { assertRecordVisibleForUser } from "@/lib/server/crm";
import { groupChangeEntries, loadHistoryContext, toChangeEntry, type AuditRowLike } from "@/lib/server/change-history";
import { decodeFeedCursor, encodeFeedCursor } from "@/lib/server/record-feed";
import type { ChangeEntry, HistoryPage } from "@/types/record-feed";

// The History tab (activity-history plan A7-11): the record's own field changes, grouped per save,
// 25 items a page. Rows are read HISTORY_WINDOW at a time; when the window is full its last group
// may continue in the next window, so it is held back and the cursor stops before it.
export const HISTORY_PAGE_SIZE = 25;
export const HISTORY_WINDOW = 80;

type HistoryUser = { id: string; tenantId: string | null; role?: any; permissionTemplates?: any[] | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null };

export async function getRecordHistoryForUser(user: HistoryUser, entityType: "LEAD" | "OPPORTUNITY", entityId: string, cursorValue: string | null | undefined): Promise<HistoryPage> {
  try {
    await assertRecordVisibleForUser(user as any, entityType, entityId);
  } catch {
    throw new Error("HISTORY_NOT_FOUND");
  }
  if (!user.tenantId) return { items: [], nextCursor: null };
  // Field permissions can differ per opportunity type.
  const typeId = entityType === "OPPORTUNITY"
    ? (await queryOne<{ typeId: string | null }>(`select "opportunityTypeId" as "typeId" from "Opportunity" where "tenantId" = $1 and id = $2`, [user.tenantId, entityId]))?.typeId ?? null
    : null;
  const cursor = decodeFeedCursor(cursorValue);
  const values: unknown[] = [user.tenantId, entityType, entityId];
  let cursorSql = "";
  if (cursor) {
    values.push(cursor.at, cursor.id);
    cursorSql = ` and ("createdAt", id) < ($4::timestamptz, $5)`;
  }
  values.push(HISTORY_WINDOW);
  const rows = await query<AuditRowLike>(
    `select id, action, "entityType", "entityId", before, after, diff, metadata, "userId", "createdAt"
       from "AuditLog"
      where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3${cursorSql}
      order by "createdAt" desc, id desc
      limit $${values.length}`,
    values,
  );
  const ctx = await loadHistoryContext(user, rows);
  const entries = rows
    .map((row) => ({ row, entry: toChangeEntry(row, ctx, { type: entityType, typeId }) }))
    .filter((item): item is { row: AuditRowLike; entry: ChangeEntry } => !!item.entry);
  const groups = groupChangeEntries(entries.map((item) => item.entry));
  const windowFull = rows.length === HISTORY_WINDOW;
  let keep = Math.min(groups.length, HISTORY_PAGE_SIZE);
  if (windowFull && keep === groups.length) keep = Math.max(0, keep - 1);
  const items = groups.slice(0, keep);
  const more = windowFull || groups.length > keep;
  if (!more) return { items, nextCursor: null };
  // The cursor is the oldest row of the last item kept: the first row of the next item minus one.
  const nextGroupFirstId = groups[keep]?.id;
  const cutIndex = nextGroupFirstId ? entries.findIndex((item) => item.entry.id === nextGroupFirstId) : -1;
  const lastKept = cutIndex > 0 ? entries[cutIndex - 1].row : keep === 0 ? null : entries[entries.length - 1].row;
  const anchor = lastKept ?? rows[rows.length - 1];
  const at = anchor.createdAt instanceof Date ? anchor.createdAt.toISOString() : new Date(anchor.createdAt).toISOString();
  return { items, nextCursor: encodeFeedCursor({ at, id: anchor.id }) };
}
```
  (`groupChangeEntries` keeps the first member's `id` as the group's id; that is how the cut is found. When nothing could be kept, the cursor moves past the whole window so "Load older" always makes progress.)
  2. Route `src/app/api/governance/history/[entityType]/[entityId]/route.ts`: before the existing call, add:
```ts
    const normalized = entityType.toUpperCase();
    if (normalized === "LEAD" || normalized === "OPPORTUNITY") {
      const cursor = new URL(request.url).searchParams.get("cursor");
      return NextResponse.json(await getRecordHistoryForUser(user, normalized, entityId, cursor));
    }
```
  (import from `@/lib/server/record-history`; the existing `HISTORY_NOT_FOUND` → 404 mapping covers both.)
  3. In `getGovernanceHistoryForTenant` (still used for other types), fix the hidden custom-field leak too, so no path leaks: in `stripHidden`, also delete `customFields.<field>` keys and the hidden keys inside a nested `customFields` object.
- [ ] Step 4: run `npx vitest run tests/record-history.test.ts tests/change-history.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. Local: `await (await fetch('/api/governance/history/LEAD/<id>')).json()` returns `{ items, nextCursor }`; a user with a hidden custom field on leads never sees it in any item. `lead-quick-view.tsx` uses `RecordHistory` and switches with A7-14.


### Task A7-12: Shared UI: the compact row that opens in place, and one value formatter

**Why:** Requirements 2, 3, 5 and 10, one design for both tabs. Today the Activity tab's "Details" link is the only expand target (`timeline.tsx:203-212`) and the History tab is a stack of cards. One row component serves both: the whole summary is a native `<button aria-expanded aria-controls>`, so a click anywhere or Enter/Space opens it; several rows can be open (the parent keeps a set of open ids); the opened part is a labelled region below the button, so no link or control is ever nested inside the button (design standard §7 and iteration twenty-two). Values are formatted once, with the workspace time zone, date format and currency (`src/lib/date-format.ts`, `src/lib/display/format.ts`).

What the row shows:
- **Summary (closed and open):** icon (the activity type's colour on the icon only, as today), title ("Call", "Note", "Status changed: New → Contacted", "Note deleted"), outcome after a middle dot, the time (`formatWorkspaceTime`, full date and time in `title`), and on a second line the first line of the content, truncated with an ellipsis; a third short line with who added it (or who made the change). At 390px the title and excerpt truncate, the time never wraps.
- **Open:** the excerpt line is hidden (the full text is in the details), then a definition list of the details (label / value; "who · exact time" for Added and Last modified, linked when the source has a link), links to other records, the reason (History), and the change history ("Ravi K · 03/12/2026, 2:30 PM" then "Outcome: Follow-up needed → Successful"), old values in muted text, new values in normal text, "Empty" for blanks.

**Files:**
- Create `src/lib/display/change-value.ts`.
- Create `src/components/record-feed/feed-row.tsx`.
- Create `tests/change-value.test.ts`, `tests/feed-row-markup.test.ts`.

**Interfaces:**
- Consumes: `FeedField`, `FieldChange`, `ChangeEntry`, `ChangeValueType` (A7-9); `ChangeActor` (A7-1); `formatWorkspaceDate`, `formatWorkspaceDateTime`, `formatWorkspaceTime` (`src/lib/date-format.ts`); `formatMoney`, `formatCount`, `formatPercent` (`src/lib/display/format.ts`).
- Produces:
  - `src/lib/display/change-value.ts`: `formatChangeValue(type, value): string`; `formatDuration(seconds): string`; `summarizeEntry(entry: ChangeEntry, noun: string): string`; `describeChange(change: FieldChange): string`.
  - `src/components/record-feed/feed-row.tsx`: `FeedRow` (props `{ row: FeedRowModel; open: boolean; onToggle: () => void }`), `ChangeList`, `type FeedRowModel`, `useOpenSet()` (a set of open ids with `toggle(id)` / `isOpen(id)`).

- [ ] Step 1: failing tests.
  Create `tests/change-value.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { describeChange, formatChangeValue, formatDuration, summarizeEntry } from "@/lib/display/change-value";

describe("formatChangeValue (A7-12)", () => {
  it("formats by type with the workspace settings (defaults: Asia/Kolkata, INR)", () => {
    expect(formatChangeValue("TEXT", null)).toBe("Empty");
    expect(formatChangeValue("LIST", [])).toBe("Empty");
    expect(formatChangeValue("BOOLEAN", true)).toBe("Yes");
    expect(formatChangeValue("BOOLEAN", false)).toBe("No");
    expect(formatChangeValue("LIST", ["English", "Hindi"])).toBe("English, Hindi");
    expect(formatChangeValue("MONEY", 120000)).toBe("₹1,20,000");
    expect(formatChangeValue("DATE", "2026-12-10T00:00:00.000Z")).toBe("10/12/2026");
    expect(formatChangeValue("DATETIME", "2026-12-03T09:00:00.000Z")).toBe("03/12/2026, 02:30 PM");
    expect(formatChangeValue("DURATION", 192)).toBe("3m 12s");
    expect(formatChangeValue("TEXT", "MBA")).toBe("MBA");
  });

  it("formats durations", () => {
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(3720)).toBe("1h 2m");
    expect(formatDuration(null)).toBe("Empty");
  });
});

describe("summaries (A7-12)", () => {
  const by = { text: "Priya", href: null, kind: "USER" as const, isPerson: true };
  const entry = (changes: any[], action: any = "UPDATE", reason: string | null = null) => ({ id: "e", at: "2026-12-03T09:00:00.000Z", action, by, reason, changes });

  it("names one change in full and counts several", () => {
    expect(summarizeEntry(entry([{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }]), "Lead")).toBe("Status changed: New → Contacted");
    expect(summarizeEntry(entry([{ field: "company", label: "Company", type: "TEXT", beforeUnknown: true, after: "Globex" }]), "Lead")).toBe("Company set to Globex");
    expect(summarizeEntry(entry([{ field: "a", label: "A", type: "TEXT", before: 1, after: 2 }, { field: "b", label: "B", type: "TEXT", before: 1, after: 2 }, { field: "c", label: "C", type: "TEXT", before: 1, after: 2 }]), "Lead")).toBe("3 fields changed");
    expect(summarizeEntry(entry([], "CREATE"), "Opportunity")).toBe("Opportunity created");
    expect(summarizeEntry(entry([], "MERGE", "Merged with Asha (old)"), "Lead")).toBe("Merged with Asha (old)");
  });

  it("describes a change as Label: old → new", () => {
    expect(describeChange({ field: "fee", label: "Fee", type: "MONEY", before: null, after: 5000 })).toBe("Fee: Empty → ₹5,000");
  });
});
```
  Create `tests/feed-row-markup.test.ts`:
```ts
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: any) => createElement("a", { href, ...rest }, children) }));

import { FeedRow, type FeedRowModel } from "@/components/record-feed/feed-row";

const row: FeedRowModel = {
  id: "act-1", icon: "Phone", color: "#3b82f6", title: "Call", meta: "Successful", excerpt: "Asked about hostel fees",
  by: { text: "Plivo (call)", href: null, kind: "TELEPHONY", isPerson: false }, at: "2026-12-03T08:30:00.000Z",
  details: [
    { label: "Notes", type: "LONG_TEXT", value: "Asked about hostel fees\nCall back Friday" },
    { label: "Recording", type: "TEXT", value: "Play recording", href: "/api/telephony/call-recordings/call-1/media" },
    { label: "Last modified", type: "DATETIME", value: "2026-12-03T09:00:00.000Z", actor: { text: "Automation: Welcome", href: "/dashboard/automations-v2/a1", kind: "AUTOMATION", isPerson: false } },
  ],
  history: [{ id: "h1", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: null, by: { text: "Ravi K", href: null, kind: "USER", isPerson: true }, changes: [{ field: "outcome", label: "Outcome", type: "TEXT", before: "Follow-up needed", after: "Successful" }] }],
};

describe("FeedRow (A7-12)", () => {
  it("is one button that says whether it is open and which region it controls", () => {
    const html = renderToStaticMarkup(createElement(FeedRow, { row, open: false, onToggle: () => undefined }));
    expect(html).toMatch(/<button[^>]*type="button"[^>]*aria-expanded="false"[^>]*aria-controls="feed-row-act-1"/);
    expect(html).toContain("Asked about hostel fees");
    expect(html).not.toContain('id="feed-row-act-1"');
    expect(html).toMatch(/datetime="2026-12-03T08:30:00.000Z"/i);
  });

  it("shows details once when open, with links outside the button", () => {
    const html = renderToStaticMarkup(createElement(FeedRow, { row, open: true, onToggle: () => undefined }));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('id="feed-row-act-1"');
    const button = html.slice(html.indexOf("<button"), html.indexOf("</button>"));
    expect(button).not.toContain("<a ");
    expect(button).not.toContain("Asked about hostel fees"); // the excerpt hides; the full notes are below
    expect(html.match(/Asked about hostel fees/g)).toHaveLength(1);
    expect(html).toContain('href="/dashboard/automations-v2/a1"');
    expect(html).toContain('href="/api/telephony/call-recordings/call-1/media"');
    expect(html).toContain("Outcome");
    expect(html).toContain("Follow-up needed");
    expect(html).toContain("Ravi K");
  });
});
```
- [ ] Step 2: run `npx vitest run tests/change-value.test.ts tests/feed-row-markup.test.ts`. Expected failure: the two modules can't be resolved.
- [ ] Step 3: implementation.
  1. Create `src/lib/display/change-value.ts`:
```ts
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount, formatMoney, formatPercent } from "@/lib/display/format";
import type { ChangeEntry, ChangeValueType, FieldChange } from "@/types/record-feed";

// How the Activity and History tabs print a value (activity-history plan A7-12). Names, option
// labels and phone numbers arrive resolved from the server; dates and money use the workspace
// settings here.

export function formatDuration(seconds: unknown) {
  const total = Math.round(Number(seconds));
  if (seconds === null || seconds === undefined || !Number.isFinite(total)) return "Empty";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

export function formatChangeValue(type: ChangeValueType, value: unknown): string {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return "Empty";
  switch (type) {
    case "BOOLEAN": return value === true || value === "true" ? "Yes" : "No";
    case "LIST": return (Array.isArray(value) ? value : [value]).map(String).join(", ");
    case "MONEY": return formatMoney(value as number);
    case "PERCENT": return formatPercent(value as number, { fromPercent: true, digits: 2 });
    case "NUMBER": return formatCount(value as number);
    case "DURATION": return formatDuration(value);
    case "DATE": {
      // A date has no time zone: print its own day, never shift it.
      const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
      return match ? `${match[3]}/${match[2]}/${match[1]}` : String(value);
    }
    case "DATETIME": return formatWorkspaceDateTime(value as string);
    default: return String(value);
  }
}

export function describeChange(change: FieldChange) {
  const after = formatChangeValue(change.type, change.after);
  if (change.beforeUnknown) return `${change.label}: ${after}`;
  return `${change.label}: ${formatChangeValue(change.type, change.before)} → ${after}`;
}

export function summarizeEntry(entry: ChangeEntry, noun: string) {
  if (entry.action === "CREATE") return `${noun} created`;
  if (entry.action === "DELETE") return `${noun} deleted`;
  if (entry.action === "MERGE") return entry.reason ?? "Merged";
  if (entry.action === "UNMERGE") return "Merge undone";
  if (entry.changes.length === 1) {
    const [change] = entry.changes;
    const after = formatChangeValue(change.type, change.after);
    return change.beforeUnknown ? `${change.label} set to ${after}` : `${change.label} changed: ${formatChangeValue(change.type, change.before)} → ${after}`;
  }
  return `${entry.changes.length} fields changed`;
}
```
  (`formatPercent`'s `fromPercent` flag exists in `format.ts:62`; if `formatChangeValue("DATETIME", …)` prints "02:30 pm" in your Node's ICU, the code upper-cases `dayPeriod` already; adjust only the test string if your ICU pads differently.)
  2. Create `src/components/record-feed/feed-row.tsx`:
```tsx
"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import * as LucideIcons from "lucide-react";
import { ChevronDown } from "lucide-react";
import { formatWorkspaceDateTime, formatWorkspaceTime } from "@/lib/date-format";
import { formatChangeValue } from "@/lib/display/change-value";
import type { ChangeActor } from "@/lib/change-source";
import type { ChangeEntry, FeedField, FieldChange } from "@/types/record-feed";
import { cn } from "@/lib/utils";

// One compact, expandable line of the Activity or History tab (activity-history plan A7-12).
// The whole summary is the button; the opened part is a region after it, so links are never
// inside the button. Several rows can be open at once (useOpenSet).

export type FeedRowModel = {
  id: string;
  icon: string | null;
  color?: string | null;
  muted?: boolean; // deleted items
  title: string;
  meta?: string | null;
  excerpt?: string | null;
  by: ChangeActor;
  at: string;
  details?: FeedField[];
  links?: Array<{ label: string; href: string }>;
  reason?: string | null;
  changes?: FieldChange[];
  history?: ChangeEntry[];
};

export function useOpenSet() {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  return { isOpen: (id: string) => open.has(id), toggle };
}

function Actor({ actor }: { actor: ChangeActor }) {
  return actor.href ? (
    <Link href={actor.href} className="rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{actor.text}</Link>
  ) : (
    <span>{actor.text}</span>
  );
}

function Value({ field }: { field: FeedField }) {
  if (field.actor) {
    return <><Actor actor={field.actor} /> · <time dateTime={String(field.value)}>{formatWorkspaceDateTime(String(field.value))}</time></>;
  }
  const text = formatChangeValue(field.type, field.value);
  if (field.href) {
    const external = field.href.startsWith("/api/");
    return external
      ? <a href={field.href} target="_blank" rel="noopener noreferrer" className="rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{text}<span className="sr-only"> (opens in a new tab)</span></a>
      : <Link href={field.href} className="rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{text}</Link>;
  }
  return <span className={cn(field.type === "LONG_TEXT" && "whitespace-pre-wrap")}>{text}</span>;
}

export function ChangeList({ changes }: { changes: FieldChange[] }) {
  return (
    <ul className="space-y-0.5 text-sm">
      {changes.map((change) => (
        <li key={change.field} className="break-words [overflow-wrap:anywhere]">
          <span className="text-muted-foreground">{change.label}: </span>
          {change.beforeUnknown ? null : (
            <>
              <span className="text-muted-foreground">{formatChangeValue(change.type, change.before)}</span>
              <span aria-hidden> → </span>
              <span className="sr-only"> changed to </span>
            </>
          )}
          <span className={cn(change.type === "LONG_TEXT" && "whitespace-pre-wrap")}>{formatChangeValue(change.type, change.after)}</span>
        </li>
      ))}
    </ul>
  );
}

export function FeedRow({ row, open, onToggle }: { row: FeedRowModel; open: boolean; onToggle: () => void }) {
  const panelId = `feed-row-${row.id}`;
  const Icon = ((row.icon && (LucideIcons as any)[row.icon]) || LucideIcons.FileText) as typeof LucideIcons.FileText;
  const details = row.details ?? [];
  return (
    <li className={cn(row.muted && "text-muted-foreground")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
        className="flex min-h-11 w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span aria-hidden className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-muted" style={{ color: row.color || undefined }}>
          <Icon size={13} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-sm">
              <span className="font-medium">{row.title}</span>
              {row.meta ? <span className="text-muted-foreground"> · {row.meta}</span> : null}
            </span>
            <time dateTime={row.at} title={formatWorkspaceDateTime(row.at)} className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatWorkspaceTime(row.at)}</time>
          </span>
          {!open && row.excerpt ? <span className="block truncate text-sm">{row.excerpt}</span> : null}
          <span className="block truncate text-xs text-muted-foreground">{row.by.text}</span>
        </span>
        <ChevronDown aria-hidden size={16} className={cn("mt-1 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      {open ? (
        <div id={panelId} role="region" aria-label={`${row.title}, details`} className="space-y-3 border-t px-3 pb-3 pt-2 sm:pl-12">
          {details.length ? (
            <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
              {details.map((field) => (
                <div key={field.label} className="contents">
                  <dt className="text-muted-foreground">{field.label}</dt>
                  <dd className="min-w-0 break-words [overflow-wrap:anywhere] max-sm:mb-1">{<Value field={field} />}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {row.reason ? <p className="text-sm text-muted-foreground">{row.reason}</p> : null}
          {row.changes?.length ? <ChangeList changes={row.changes} /> : null}
          {row.links?.length ? (
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {row.links.map((link) => <li key={link.href}><Link href={link.href} className="rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{link.label}</Link></li>)}
            </ul>
          ) : null}
          {row.history?.length ? (
            <section aria-label="Change history" className="space-y-2">
              <h5 className="text-xs font-medium text-muted-foreground">Change history</h5>
              {row.history.map((entry) => (
                <div key={entry.id} className="space-y-0.5">
                  <p className="text-xs text-muted-foreground"><Actor actor={entry.by} /> · <time dateTime={entry.at}>{formatWorkspaceDateTime(entry.at)}</time></p>
                  {entry.reason ? <p className="text-xs text-muted-foreground">{entry.reason}</p> : null}
                  <ChangeList changes={entry.changes} />
                </div>
              ))}
            </section>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
```
  The `<div className="contents">` wrappers keep `dt`/`dd` pairs valid inside `dl` while the grid lays them out in two columns from `sm` up; below `sm` each label sits above its value.
- [ ] Step 4: run `npx vitest run tests/change-value.test.ts tests/feed-row-markup.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. The visual checks come with A7-13/A7-14, which use this component.


### Task A7-13: The Activity tab uses the new feed

**Why:** Requirements 1, 2, 3, 6, 7 and 10 on the lead and opportunity pages. `RecordActivityFeed` keeps its place, props and filters (type chips including "Notes", the date menu, "Load older"), but loads `/api/records/{lead|opportunity}/{id}/feed` (A7-10) with a cursor and renders `FeedRow`s (A7-12) grouped by day. No edit or delete controls (owner decision: read-only). The record preview (`src/components/common/record-preview.tsx:124`) keeps the old `Timeline` for now (see Risks).

**Files:**
- Modify `src/components/detail-shell/record-activity-feed.tsx` (rewrite the data and list parts; the chips and date menu stay).
- Create `tests/record-activity-feed.test.ts`.

**Interfaces:**
- Consumes: `GET /api/records/{type}/{id}/feed` → `FeedPage`; `FeedRow`, `useOpenSet`, `FeedRowModel` (A7-12); `formatWorkspaceDate`, `parseWorkspaceDate`.
- Produces: exported pure helpers `feedItemToRow(item: FeedItem): FeedRowModel` and `groupRowsByDay(items: FeedItem[], today?: Date): Array<{ label: string; items: FeedItem[] }>`; `RecordActivityFeed` props unchanged (`entityType`, `entityId`, `refreshKey`).

- [ ] Step 1: failing test. Create `tests/record-activity-feed.test.ts`:
```ts
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));

import { feedItemToRow, groupRowsByDay } from "@/components/detail-shell/record-activity-feed";

const base = {
  entity: "ACTIVITY" as const, icon: "Phone", color: "#3b82f6", title: "Call", outcome: { label: "Successful", tone: "success" },
  excerpt: "Asked about fees", addedBy: { text: "Priya", href: null, kind: "USER" as const, isPerson: true },
  details: [], links: [], lastModified: null, history: [],
};

describe("Activity tab helpers (A7-13)", () => {
  it("maps a feed item to a row, muting deleted items", () => {
    expect(feedItemToRow({ ...base, id: "a1", kind: "activity", at: "2026-12-03T08:30:00.000Z" })).toMatchObject({ id: "a1", title: "Call", meta: "Successful", excerpt: "Asked about fees", by: { text: "Priya" }, muted: false });
    expect(feedItemToRow({ ...base, id: "d1", kind: "deleted", title: "Note deleted", outcome: null, at: "2026-12-03T08:30:00.000Z" })).toMatchObject({ muted: true, meta: null });
  });

  it("groups by workspace day, keeping order", () => {
    const today = new Date("2026-12-03T10:00:00.000Z");
    const groups = groupRowsByDay([
      { ...base, id: "a", kind: "activity", at: "2026-12-03T08:30:00.000Z" },
      { ...base, id: "b", kind: "note", at: "2026-12-03T04:00:00.000Z" },
      { ...base, id: "c", kind: "activity", at: "2026-12-02T08:00:00.000Z" },
      { ...base, id: "d", kind: "activity", at: "2026-11-20T08:00:00.000Z" },
    ], today);
    expect(groups.map((group) => [group.label, group.items.map((item) => item.id).join("")])).toEqual([["Today", "ab"], ["Yesterday", "c"], ["20/11/2026", "d"]]);
  });
});
```
- [ ] Step 2: run `npx vitest run tests/record-activity-feed.test.ts`. Expected failure: `feedItemToRow` is not exported.
- [ ] Step 3: implementation. Replace `src/components/detail-shell/record-activity-feed.tsx` with:
```tsx
"use client";

import { useCallback, useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, parseWorkspaceDate } from "@/lib/date-format";
import type { ActivityType } from "@/types/activities";
import type { FeedItem, FeedPage } from "@/types/record-feed";
import { FeedRow, useOpenSet, type FeedRowModel } from "@/components/record-feed/feed-row";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

type Range = "all" | "7d" | "30d" | "90d";
const RANGE_LABEL: Record<Range, string> = { all: "Any time", "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days" };
const RANGE_DAYS: Record<Exclude<Range, "all">, number> = { "7d": 7, "30d": 30, "90d": 90 };

export function feedItemToRow(item: FeedItem): FeedRowModel {
  return {
    id: item.id, icon: item.icon, color: item.color, muted: item.kind === "deleted",
    title: item.title, meta: item.outcome?.label ?? null, excerpt: item.excerpt, by: item.addedBy, at: item.at,
    details: item.details, links: item.links, history: item.history,
  };
}

export function groupRowsByDay(items: FeedItem[], today = new Date()) {
  const todayLabel = formatWorkspaceDate(today);
  const yesterdayLabel = formatWorkspaceDate(new Date(today.getTime() - 86_400_000));
  const groups: Array<{ label: string; items: FeedItem[] }> = [];
  for (const item of items) {
    const date = formatWorkspaceDate(parseWorkspaceDate(item.at));
    const label = date === todayLabel ? "Today" : date === yesterdayLabel ? "Yesterday" : date;
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

// A record's Activity tab (activity-history plan A7-13): activities, notes and deleted items,
// newest first, 25 at a time from the server. Each line opens in place; read-only.
export function RecordActivityFeed({ entityType, entityId, refreshKey = 0 }: { entityType: "lead" | "opportunity"; entityId: string; refreshKey?: number }) {
  const [types, setTypes] = useState<ActivityType[]>([]);
  const [kind, setKind] = useState<string>("all");
  const [range, setRange] = useState<Range>("all");
  const [items, setItems] = useState<FeedItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const { isOpen, toggle } = useOpenSet();

  useEffect(() => {
    apiFetch<ActivityType[]>("/activity-types").then((rows) => setTypes(Array.isArray(rows) ? rows.filter((type: any) => type.isActive !== false) : [])).catch(() => setTypes([]));
  }, []);

  const fetchPage = useCallback(async (after: string | null) => {
    const params = new URLSearchParams({ kind });
    if (range !== "all") params.set("since", new Date(Date.now() - RANGE_DAYS[range] * 86_400_000).toISOString());
    if (after) params.set("cursor", after);
    return apiFetch<FeedPage>(`/records/${entityType}/${encodeURIComponent(entityId)}/feed?${params.toString()}`);
  }, [entityType, entityId, kind, range]);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const page = await fetchPage(null);
      setItems(page.items);
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const loadOlder = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await fetchPage(cursor);
      setItems((current) => [...current, ...page.items.filter((item) => !current.some((existing) => existing.id === item.id))]);
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  };

  const chips = [{ value: "all", label: "All" }, ...types.map((type) => ({ value: type.id, label: type.name })), { value: "notes", label: "Notes" }];

  return (
    <div className="space-y-3">
      {/* chips and date menu: unchanged markup from the previous version */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="radiogroup" aria-label="Show" className="flex min-w-0 max-w-full gap-1 overflow-x-auto [scrollbar-width:none]">
          {chips.map((chip) => (
            <button key={chip.value} type="button" role="radio" aria-checked={kind === chip.value} onClick={() => setKind(chip.value)}
              className={cn("h-7 shrink-0 rounded-full border px-2.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                kind === chip.value ? "border-transparent bg-selected text-primary" : "border-border-strong text-muted-foreground hover:bg-muted")}>
              {chip.label}
            </button>
          ))}
        </div>
        <Select value={range} onValueChange={(value) => setRange(value as Range)}>
          <SelectTrigger size="sm" aria-label="Date range" className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>{(Object.keys(RANGE_LABEL) as Range[]).map((option) => <SelectItem key={option} value={option}>{RANGE_LABEL[option]}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {loading ? (
        <div className="space-y-2" aria-busy="true">{Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-14" />)}</div>
      ) : failed && !items.length ? (
        <ErrorState variant="inline" description="Activity couldn't be loaded." onRetry={load} />
      ) : !items.length ? (
        <div className="py-10 text-center">
          <FileText size={20} className="mx-auto mb-2 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium">No activity yet</p>
          <p className="text-sm text-muted-foreground">{kind === "all" && range === "all" ? "Calls, messages, notes and other activity will appear here." : "Nothing matches this filter."}</p>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-4">
            {groupRowsByDay(items).map((group) => (
              <section key={group.label} aria-label={group.label}>
                <h4 className="mb-1 text-xs font-medium text-muted-foreground">{group.label}</h4>
                <ul className="divide-y rounded-lg border">
                  {group.items.map((item) => <FeedRow key={item.id} row={feedItemToRow(item)} open={isOpen(item.id)} onToggle={() => toggle(item.id)} />)}
                </ul>
              </section>
            ))}
          </div>
          {failed ? <ErrorState variant="inline" description="Older activity couldn't be loaded." onRetry={loadOlder} /> : null}
          {cursor ? <div className="text-center"><Button variant="outline" size="sm" isLoading={loadingMore} onClick={loadOlder}>Load older activity</Button></div> : null}
        </>
      )}
    </div>
  );
}
```
  The day-group test passes a `today` in UTC; with the default workspace time zone (Asia/Kolkata), 2026-12-03T04:00Z and 08:30Z are both "03/12/2026".
- [ ] Step 4: run `npx vitest run tests/record-activity-feed.test.ts tests/feed-row-markup.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. `npm run dev`, then on a lead with a call (Plivo or a manual log), an email, two notes (one edited, one deleted) and an activity edited by someone else, check at **1440px and 390px, light and dark**:
  - [ ] Each item is one compact line: icon, type, outcome, first line, added by, time; nothing overflows horizontally at 390px; the time never wraps; long names and excerpts end with "…".
  - [ ] Click anywhere on a line opens it; click again closes; two lines can be open together; Tab reaches each line, Enter and Space toggle it, the focus ring is visible on both themes; a screen reader announces "collapsed/expanded".
  - [ ] Open call: Notes shows only what a person wrote, then Direction, From/To in the workspace format (+91-…), Agent, Duration "3m 12s", "Play recording" opens the audio in a new tab, Added "Plivo (call) · 03/12/2026, 02:00 PM", Last modified with the editor; the first line is no longer repeated above.
  - [ ] Open email: Channel, To, Subject, Message, Delivery status; added by "Campaign: …" / "Automation: …" / the sender, linked.
  - [ ] The edited note shows "Last modified" and its change history "Note: … → …"; the deleted note shows "Note deleted · <who>" muted, and opening it shows its last text.
  - [ ] Custom fields show labels and formatted values (option labels, Yes/No, ₹ amounts, dates as dd/mm/yyyy).
  - [ ] As a rep whose role hides the lead's phone: call From/To are absent and no hidden custom field appears in any history.
  - [ ] Chips (a type, Notes) and the date menu filter on the server; "Load older activity" adds the next 25 without duplicates and disappears at the end.
  - [ ] There is no edit or delete button anywhere in the feed.

### Task A7-14: The History tab uses the same rows

**Why:** Requirement 5: the same compact/expand pattern for the record's own field changes, 25 per page. `RecordHistory` keeps its props (`entityType`, `entityId`) and its field filter, now applied to the loaded items' labels. It is also used by the lead quick view (`src/app/dashboard/leads/lead-quick-view.tsx:143`), which gets the new look too.

Row content: title from `summarizeEntry` ("Status changed: New → Contacted", "3 fields changed", "Lead created", "Merged with Asha (old)"); the second line is who made the change; open: "Changed by <who, linked> · <exact time>", the reason if any, and the field list. A single change whose summary already says everything is not repeated in the list unless one of its values is long text (requirement 3: nothing twice).

**Files:**
- Modify `src/components/governance/record-history.tsx` (rewrite).
- Create `tests/record-history-rows.test.ts`.

**Interfaces:**
- Consumes: `GET /api/governance/history/{LEAD|OPPORTUNITY}/{id}?cursor=` → `HistoryPage` (A7-11); `FeedRow`, `useOpenSet` (A7-12); `summarizeEntry` (A7-12).
- Produces: `export function entryToRow(entry: ChangeEntry, noun: string): FeedRowModel`.

- [ ] Step 1: failing test. Create `tests/record-history-rows.test.ts`:
```ts
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));

import { entryToRow } from "@/components/governance/record-history";

const by = { text: "Automation: Welcome flow", href: "/dashboard/automations-v2/a1", kind: "AUTOMATION" as const, isPerson: false };

describe("History rows (A7-14)", () => {
  it("puts a single change in the summary and doesn't repeat it", () => {
    const row = entryToRow({ id: "e1", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: null, by, changes: [{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }] }, "Lead");
    expect(row).toMatchObject({ title: "Status changed: New → Contacted", by, changes: [] });
    expect(row.details).toEqual([{ label: "Changed by", type: "DATETIME", value: "2026-12-03T09:00:00.000Z", actor: by }]);
  });

  it("lists every field when several changed", () => {
    const changes = [
      { field: "status", label: "Status", type: "TEXT" as const, before: "New", after: "Contacted" },
      { field: "ownerId", label: "Owner", type: "TEXT" as const, before: "Priya", after: "Ravi" },
    ];
    const row = entryToRow({ id: "e2", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: "Round robin", by, changes }, "Lead");
    expect(row).toMatchObject({ title: "2 fields changed", reason: "Round robin", changes });
  });

  it("keeps long text in the list even for one change", () => {
    const row = entryToRow({ id: "e3", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: null, by, changes: [{ field: "customFields.bio", label: "Bio", type: "LONG_TEXT", before: "a", after: "b" }] }, "Lead");
    expect(row.changes).toHaveLength(1);
  });

  it("shows a created record's starting values", () => {
    const row = entryToRow({ id: "e4", at: "2026-12-03T09:00:00.000Z", action: "CREATE", reason: null, by, changes: [{ field: "name", label: "Name", type: "TEXT", beforeUnknown: true, after: "Asha" }] }, "Lead");
    expect(row.title).toBe("Lead created");
    expect(row.changes).toHaveLength(1);
  });
});
```
- [ ] Step 2: run `npx vitest run tests/record-history-rows.test.ts`. Expected failure: `entryToRow` is not exported.
- [ ] Step 3: implementation. Replace `src/components/governance/record-history.tsx` with a component of the same name and props. Keep the existing field-filter `Popover`/`Command` block as it is (it now lists `availableLabels`, the distinct `change.label`s of the loaded items, and filters items to those with a selected label). The new parts:
```tsx
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { History } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { summarizeEntry } from "@/lib/display/change-value";
import type { ChangeEntry, HistoryPage } from "@/types/record-feed";
import { FeedRow, useOpenSet, type FeedRowModel } from "@/components/record-feed/feed-row";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
// ...plus the Popover/Command/Check/ListFilter imports the filter block already uses.

const ICONS: Record<ChangeEntry["action"], string> = { CREATE: "CirclePlus", UPDATE: "Pencil", DELETE: "Trash2", MERGE: "Merge", UNMERGE: "Split" };

export function entryToRow(entry: ChangeEntry, noun: string): FeedRowModel {
  const summaryIsComplete = entry.action === "UPDATE" && entry.changes.length === 1 && entry.changes[0].type !== "LONG_TEXT";
  return {
    id: entry.id,
    icon: ICONS[entry.action] ?? "History",
    title: summarizeEntry(entry, noun),
    by: entry.by,
    at: entry.at,
    details: [{ label: "Changed by", type: "DATETIME", value: entry.at, actor: entry.by }],
    reason: entry.reason,
    changes: summaryIsComplete ? [] : entry.changes,
  };
}

// The History tab (activity-history plan A7-14): the record's own field changes, grouped per save,
// 25 at a time, each line opening in place.
export function RecordHistory({ entityType, entityId }: { entityType: string; entityId: string }) {
  const noun = entityType === "OPPORTUNITY" ? "Opportunity" : entityType === "LEAD" ? "Lead" : "Record";
  const [items, setItems] = useState<ChangeEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [fieldFilter, setFieldFilter] = useState<string[]>([]);
  const { isOpen, toggle } = useOpenSet();

  const fetchPage = useCallback((after: string | null) =>
    apiFetch<HistoryPage>(`/governance/history/${entityType}/${encodeURIComponent(entityId)}${after ? `?cursor=${encodeURIComponent(after)}` : ""}`), [entityType, entityId]);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    setFieldFilter([]);
    try {
      const page = await fetchPage(null);
      setItems(page.items);
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => { load(); }, [load]);

  const loadOlder = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await fetchPage(cursor);
      setItems((current) => [...current, ...page.items.filter((item) => !current.some((existing) => existing.id === item.id))]);
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  };

  const availableLabels = useMemo(() => [...new Set(items.flatMap((item) => item.changes.map((change) => change.label)))], [items]);
  const shown = fieldFilter.length ? items.filter((item) => item.changes.some((change) => fieldFilter.includes(change.label))) : items;

  if (loading) return <div className="space-y-2" aria-busy="true">{Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-14" />)}</div>;
  if (failed && !items.length) return <ErrorState description="History could not be loaded." onRetry={load} />;
  if (!items.length) {
    return (
      <div className="py-10 text-center">
        <History size={20} className="mx-auto mb-2 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">No changes yet</p>
        <p className="text-sm text-muted-foreground">Changes to this {noun.toLowerCase()}'s fields will appear here.</p>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {/* the existing field-filter Popover, using availableLabels / fieldFilter */}
      <ul className="divide-y rounded-lg border">
        {shown.map((entry) => <FeedRow key={entry.id} row={entryToRow(entry, noun)} open={isOpen(entry.id)} onToggle={() => toggle(entry.id)} />)}
      </ul>
      {failed ? <ErrorState variant="inline" description="Older changes couldn't be loaded." onRetry={loadOlder} /> : null}
      {cursor ? <div className="text-center"><Button variant="outline" size="sm" isLoading={loadingMore} onClick={loadOlder}>Load older changes</Button></div> : null}
    </div>
  );
}
```
  Check the icon names exist in the installed `lucide-react` (`CirclePlus`, `Pencil`, `Trash2`, `Merge`, `Split`, `History`); `FeedRow` falls back to `FileText` for an unknown name. If `RecordHistory` is ever passed a type other than LEAD/OPPORTUNITY, the API still returns the old array; guard with `Array.isArray(page) ? { items: [], nextCursor: null } : page` and leave that type's old behaviour for a follow-up (nothing in the app does this today: `/usr/bin/grep -rn "<RecordHistory" src`).
- [ ] Step 4: run `npx vitest run tests/record-history-rows.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. `npx tsc --noEmit -p .`, `npm run lint:crm`. With `npm run dev`, on a lead and an opportunity that have: a person's edit of one field, an edit of three fields, a status set by an automation, an owner set by an assignment rule, a form update, an import update and (for the lead) a merge, check at **1440px and 390px, light and dark**:
  - [ ] Lines read "Status changed: New → Contacted · Priya · 2:30 PM", "3 fields changed · …", "Owner changed: Priya Nair → Ravi K · Assignment rule: Delhi leads", "Company set to Globex · Import: march.csv", "Lead created · Web form: Admissions enquiry".
  - [ ] Opening a line shows "Changed by" (linked to the automation, form or campaign; an admin-only source is plain text for a rep) with the exact time, the reason, and for multi-field saves every field "Label: old → new" with names, option labels, dd/mm/yyyy dates and ₹ amounts; no ids, no `updatedAt`, no `tenantId`.
  - [ ] One save that changed status and a custom field appears as one line, not two.
  - [ ] A rep whose role hides a custom field never sees it; an update that only touched hidden fields doesn't appear.
  - [ ] Keyboard and screen reader behave as in A7-13; the lead quick view's History looks the same.
  - [ ] "Load older changes" pages 25 at a time without splitting a save.


### Task A7-15: Real-database smoke test for the section

**Why:** The unit tests mock the database. This proves on local Postgres that the columns, audit rows, sources, tombstones, feed paging and hidden-field filtering work together, and that every activity write path records both the column and the audit row.

**Files:**
- Create `scripts/activity-history-smoke.ts`.

**Interfaces:**
- Consumes: everything above. Produces: nothing new (CI runs every `scripts/*-smoke.ts`).

- [ ] Step 1: failing test. Create `scripts/activity-history-smoke.ts`:
```ts
/**
 * Local-only real-database check for the Activity and History tabs (activity-history plan A7):
 *   - a person's activity edit records "updatedBy" and one audit row with core + custom changes;
 *   - a provider's change records "updatedSource", no "updatedBy", and an audit row with the source;
 *   - note edit and delete are audited, and the delete is a tombstone in the feed;
 *   - an automation's field write is audited with old/new values and its source;
 *   - the feed pages 25 at a time without repeats, newest first;
 *   - a hidden custom field never appears in either tab for the person it is hidden from.
 * Temporary tenant and users, removed afterwards.
 * Run: npx tsx scripts/activity-history-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { applyActivitySystemChange, createActivityForTenant, updateActivityForTenant } from "../src/lib/repositories/activities-postgres";
import { auditedRecordUpdate } from "../src/lib/repositories/automations-postgres";
import { createNoteForTenant, deleteNoteForTenant, updateNoteForTenant } from "../src/lib/server/crm";
import { updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { getRecordHistoryForUser } from "../src/lib/server/record-history";
import { messageProviderSource } from "../src/lib/change-source";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Activity history smoke', now())`, [tenantId]);
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, activityObject] = [await object("lead"), await object("activity")];
    await object("opportunity");
    const typeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Meeting', now())`, [typeId, tenantId, activityObject]);
    const fieldDef = async (objectId: string, key: string, label: string, type: string, options: unknown = null) =>
      q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, true, true, now())`, [randomUUID(), tenantId, objectId, key, label, type, options === null ? null : JSON.stringify(options)]);
    await fieldDef(activityObject, "course", "Course", "DROPDOWN", [{ value: "mba", label: "MBA" }, { value: "bba", label: "BBA" }]);
    await fieldDef(leadObject, "secret", "Secret note", "TEXT");
    const role = async (permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Smoke ${id.slice(0, 6)}`, permissions]);
      return { id, permissions };
    };
    const allRole = await role({ recordAccess: "ALL" });
    const repRole = await role({ recordAccess: "OWN", fieldPermissions: { leads: { secret: "hidden" } } });
    const user = async (label: string, r: { id: string; permissions: any }, extra: Record<string, unknown> = {}) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, r.id]);
      return { id, tenantId, name: `Smoke ${label}`, email: null, role: { permissions: r.permissions }, ...extra } as any;
    };
    const admin = await user("admin", allRole, { isTenantAdmin: true });
    const rep = await user("rep", repRole);
    const leadId = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $3, 'Smoke Asha', 'NEW', $4, now())`, [leadId, tenantId, leadObject, rep.id]);

    // 1. A person's edit.
    const activity: any = await createActivityForTenant(admin, { typeId, leadId, notes: "First call", customFields: { course: "bba" } });
    await updateActivityForTenant(rep, activity.id, { outcome: "SUCCESS", customFields: { course: "mba" } });
    const edited = (await q(`select "updatedBy", "updatedSource" from "Activity" where id = $1`, [activity.id])).rows[0];
    check(edited.updatedBy === rep.id && edited.updatedSource === null, "a person's edit records updatedBy");
    const editAudit = (await q(`select diff from "AuditLog" where "entityType" = 'ACTIVITY' and "entityId" = $1 and action = 'UPDATE'`, [activity.id])).rows;
    check(editAudit.length === 1 && editAudit[0].diff.outcome && editAudit[0].diff["customFields.course"]?.after === "mba", "one audit row with core and custom changes");

    // 2. A provider's change.
    await applyActivitySystemChange({ tenantId, activityId: activity.id, patch: { outcome: "FAILED" }, source: messageProviderSource("EMAIL") });
    const system = (await q(`select "updatedBy", "updatedSource" from "Activity" where id = $1`, [activity.id])).rows[0];
    check(system.updatedBy === null && system.updatedSource?.kind === "MESSAGE_PROVIDER", "a system change records its source, no person");
    const systemAudit = (await q(`select metadata from "AuditLog" where "entityId" = $1 and action = 'UPDATE' order by "createdAt" desc limit 1`, [activity.id])).rows[0];
    check(systemAudit.metadata?.source?.label === "Email provider (delivery update)", "its audit row names the provider");
    check(!(await applyActivitySystemChange({ tenantId, activityId: activity.id, patch: { outcome: "FAILED" }, source: messageProviderSource("EMAIL") })), "a repeated callback writes nothing");

    // 3. Notes.
    const note: any = await createNoteForTenant(rep, "LEAD", leadId, "Wants hostel info");
    await updateNoteForTenant(rep, note.id, "Wants hostel and fee info");
    await deleteNoteForTenant(rep, note.id);
    const noteAudit = (await q(`select action, before from "AuditLog" where "entityType" = 'NOTE' and "entityId" = $1 order by "createdAt"`, [note.id])).rows;
    check(noteAudit.map((row: any) => row.action).join(",") === "CREATE,UPDATE,DELETE", "note create, edit and delete are audited");
    check(noteAudit[2].before?.content === "Wants hostel and fee info" && noteAudit[2].before?.entityId === leadId, "the delete keeps the last content");

    // 4. An automation's write.
    await auditedRecordUpdate({ user: { ...admin, changeSource: { kind: "AUTOMATION", id: randomUUID(), label: "Smoke flow" } }, automationId: null }, "Lead", leadId, { status: "CONTACTED" });
    const autoAudit = (await q(`select diff, metadata from "AuditLog" where "entityType" = 'LEAD' and "entityId" = $1 and action = 'UPDATE' order by "createdAt" desc limit 1`, [leadId])).rows[0];
    check(autoAudit.diff.status?.before === "NEW" && autoAudit.diff.status?.after === "CONTACTED" && autoAudit.metadata?.source?.label === "Smoke flow", "an automation's write has old/new values and its source");

    // 5. A hidden custom field.
    await updateLeadForTenant(admin, leadId, { customFields: { secret: "VIP" } });
    const repHistory = await getRecordHistoryForUser(rep, "LEAD", leadId, null);
    const adminHistory = await getRecordHistoryForUser(admin, "LEAD", leadId, null);
    const labels = (page: any) => page.items.flatMap((item: any) => item.changes.map((change: any) => change.label));
    check(labels(adminHistory).includes("Secret note") && !labels(repHistory).includes("Secret note"), "a hidden custom field is not in the rep's history");
    check(adminHistory.items.some((item: any) => item.by.text === "Automation: Smoke flow"), "the history names the automation");

    // 6. The feed: tombstone, paging, order.
    for (let index = 0; index < 30; index++) {
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", notes, "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(mins => $8), now())`, [randomUUID(), tenantId, activityObject, typeId, leadId, `Bulk ${index}`, admin.id, index + 5]);
    }
    const first = await getRecordFeedForUser(rep, "LEAD", leadId, {});
    check(first.items.length === 25 && !!first.nextCursor, "the first page has 25 items and a cursor");
    const second = await getRecordFeedForUser(rep, "LEAD", leadId, { cursor: first.nextCursor });
    const all = [...first.items, ...second.items];
    check(new Set(all.map((item) => item.id)).size === all.length, "no item repeats across pages");
    check(all.every((item, index) => index === 0 || Date.parse(all[index - 1].at) >= Date.parse(item.at)), "newest first across pages");
    check(all.some((item) => item.kind === "deleted" && item.title === "Note deleted" && item.excerpt === "Wants hostel and fee info"), "the deleted note is a tombstone with its last text");
    const edited2 = all.find((item) => item.id === activity.id)!;
    check(edited2.lastModified?.by.text === "Email provider (delivery update)", "last modified names the provider");
    check(edited2.details.some((field) => field.label === "Course" && field.value === "MBA"), "custom fields show option labels");

    console.log(`activity-history-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```
- [ ] Step 2: before A7-1..A7-14 exist this doesn't compile; run it after A7-14 as the section's end-to-end check. (If you run it early as the "failing" step, the expected failure is a missing export.)
- [ ] Step 3: implementation: none beyond the earlier tasks. If a check fails, fix the task it names.
- [ ] Step 4: run `npm run db:migrate:local`, then `npx tsx scripts/activity-history-smoke.ts`. Expected: `activity-history-smoke: 16 checks passed`. Also run `npx tsx scripts/activity-history-schema-smoke.ts`, `npx tsx scripts/activity-scope-smoke.ts`, `npx tsx scripts/system-activity-smoke.ts`.
- [ ] Step 5: Verify. The section gate: `npx tsc --noEmit -p .`, `npm run lint:crm`, `npm run test`, and every `scripts/*-smoke.ts` (as CI does). Then repeat the manual lists in A7-13 and A7-14 once on a production-like copy of data (dark mode, 390px included).

---

## Decisions needed from the owner

Only questions the requirements don't already answer. Each has a default the plan uses if you don't change it.

1. **Rule-score recalculation in History.** A5-12 recalculates `Lead.score` on every save and in bulk. Recording each recalculation would add a History line to every lead after every rule change. **Default in this plan:** "Score" is not a History field and recalculation writes no audit row; an automation's "add score" step is audited but not shown. Alternative: show score changes made by an automation step only (small change to the A7-9 catalogue).
2. **Note order.** Notes used to be listed pinned-first in the old Activity tab. The new feed is strictly newest first, with "Pinned" shown on the line. **Default:** newest first. Alternative: a "Pinned" group at the top of the first page.
3. **Retention clearing activity notes** (data retention policy) leaves "Last modified: Data retention policy" but no change-history entry, because an audit row would keep a copy of the erased text. **Default:** as described. Confirm this is acceptable for the DPDP position.
4. **Activities and notes moved by a merge** (dedupe moves them from the merged lead to the surviving one) keep their original "added by" and get no history entry for the move; the survivor's History tab shows one "Merged with …" line. **Default:** as described.

## Risks / notes

- **Order and dependencies.** Run after A2 (`writeFormSubmission`, `createFormAuditLog` callers), A3 (`resolveAutomationActor`, `applyAutomationFieldUpdates`, `bestEffort`, `ENGINE_WRITABLE_COLUMNS`) and A5-3/A5-4 (locked updates). A7-6 **replaces** A3-3's `AUTOMATION_UPDATE` audit row with a normal `UPDATE` row (old/new values, `metadata.source`); A3-3's test expectation must change with it. A7-9 still reads old `AUTOMATION_UPDATE` rows.
- **Migration numbers.** `migrations/0148_phone_standardization.sql` already exists from the owner's phone work, while the master plan gives 0148 to A1; that clash is outside A7 but should be resolved before A1 is executed. A7 uses only 0162 and 0163.
- **0163 locks AuditLog while indexes build** (the runner uses `--single-transaction`, so `create index concurrently` isn't possible). On a large AuditLog, deploy at a quiet time; check the row count first (A7-2 Step 5).
- **Marketplace app actor id.** `buildAppScopedActor` returns `id: appId`, which is not a `User` id, while `AuditLog."userId"` and `Activity."createdBy"` reference `User`. If app writes fail today on the foreign key, that predates A7 but blocks "App: <name>" attribution; A7-8 Step 5 checks it and says how to fix it.
- **ASSIGN rows keep their old `userId`/`diff`** because the Distribution fairness report reads them (`inbuilt-reports.ts:3395-3420`, which treats `userId` as the assignee). The History tab reads `before`/`metadata.source` instead. The report's own correctness is not changed here.
- **Admin Audit log screen** (`Settings › Security › Audit log`) still shows `userId` (the stand-in user) for system changes. Recommended follow-up: show `describeChangeSource` there too (the data is now stored).
- **Telephony callbacks rewrite call notes.** The phone-system callback regenerates a call activity's notes on each terminal update (existing behaviour), so a person's text typed into a dialled call's notes can be overwritten by a later callback; the overwrite is now visible in the change history. Not changed here.
- **Backfill limits (0162).** Old automation/journey messages can't be traced to their automation (`sourceId` is the record), so they keep showing the person they ran under; old edits made before A7 by systems have no source. Old notes edited before A7 show no "Last modified".
- **Record preview** (`record-preview.tsx`) and the Activities list page keep the old `Timeline`/columns. Only the lead and opportunity Activity/History tabs (and the lead quick view's History) change, as requested.
- **Privacy erasure** deletes activities and notes without tombstones on purpose (the lead itself is erased). Existing `AuditLog` snapshots of an erased lead's activities are not scrubbed by erasure today; that is a phase B erasure item, made slightly larger by A7's tombstones (deleted notes' text now stays in `AuditLog.before`). Retention's audit-log purge removes them on its schedule.
- **No activity delete exists** in the app today. If one is added later, it must write `DELETE`/`ACTIVITY` with the full row as `before` (as `deleteNote` does) to appear as a tombstone; consider adding a test that fails on a new `delete from "Activity"` outside `privacy-postgres.ts` (like A6-2c's bare-fetch test).
- **History field filter** now filters the loaded pages only (25 at a time); with "Load older" it can look incomplete for a rarely changed field.
- **Rate-limit check in tests.** `createAuditLog` still calls the Redis-backed anomaly check for people; the smoke script needs the same local Redis (or fallback) the other smoke scripts use.


## Owner answers to this section's decisions (2026-12-04)

1. Score recalculations do **not** appear in History (as planned).
2. Pinned notes stay in date order, with a "Pinned" label (as planned).
3. Retention clearing gets a History entry, "Notes cleared by Data retention policy", **without the old value** (amendment note under A7-4).
4. A merge shows one "Merged with …" entry on the surviving lead (as planned).
