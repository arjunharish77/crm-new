import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ href, children }: any) => createElement("a", { href }, children) }));

import { newOpportunityDefaults } from "@/app/dashboard/opportunities/opportunity-form";
import { dispositionOutcome } from "@/app/dashboard/activities/columns";
import { linkedTabLabel } from "@/components/detail-shell/linked-records";
import { applyNoteChange } from "@/components/detail-shell/note-actions";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CallRow, MessageRow } from "@/components/detail-shell/record-communications";
import { RecordLoadErrorState, recordLoadError } from "@/components/detail-shell/record-load-error";
import { contactFlagsSummary } from "@/components/leads/contact-flags-card";
import { boardTypeToOpen } from "@/components/opportunities/board-type";
import { CONTACT_FLAGS } from "@/lib/contact-flags";

const PAGES = { lead: "src/app/dashboard/leads/[id]/page.tsx", opportunity: "src/app/dashboard/opportunities/[id]/page.tsx" };

describe("a record that can't be opened (B6)", () => {
  const props = { noun: "lead", listHref: "/dashboard/leads", listLabel: "Back to leads", onRetry: () => undefined };
  it("someone else's record: a plain sentence and the way back, no retry", () => {
    expect([403, 404].map((status) => recordLoadError({ status }))).toEqual(["no-access", "no-access"]);
    const html = renderToStaticMarkup(createElement(RecordLoadErrorState, { ...props, error: "no-access" }));
    expect(html).toContain("You don&#x27;t have access to this lead");
    expect(html).toContain('href="/dashboard/leads"');
    expect(html).not.toContain("Try again");
  });
  it("a real failure keeps the retry", () => {
    expect([recordLoadError({ status: 500 }), recordLoadError(new Error("offline"))]).toEqual(["failed", "failed"]);
    expect(renderToStaticMarkup(createElement(RecordLoadErrorState, { ...props, error: "failed" }))).toContain("<button");
  });
});

describe("Do not contact in one line", () => {
  it("says what is off", () => {
    expect(contactFlagsSummary({}, CONTACT_FLAGS)).toBe("Can be contacted");
    expect(contactFlagsSummary({ doNotEmail: true, doNotCall: true }, CONTACT_FLAGS)).toBe("No email, no calls");
  });
  it("doesn't promise contact when a setting is hidden from the viewer", () => {
    expect(contactFlagsSummary({}, CONTACT_FLAGS, { doNotSms: "They replied STOP" })).toBe("No SMS");
    expect(contactFlagsSummary({}, ["doNotEmail"])).toBe("No contact limits shown");
  });
});

describe("notes", () => {
  const note = { id: "n1", kind: "note", outcome: null, excerpt: "Old", details: [{ label: "Note", type: "LONG_TEXT", value: "Old" }, { label: "Added", type: "DATETIME", value: "x" }], note: { content: "Old", isPinned: false, canEdit: true } } as any;
  it("shows an edit, a pin and a delete at once", () => {
    const [edited] = applyNoteChange([note], { id: "n1", content: "New\nmore" });
    expect(edited).toMatchObject({ excerpt: "New", note: { content: "New\nmore" }, details: [{ value: "New\nmore" }, { value: "x" }] });
    expect(applyNoteChange([note], { id: "n1", isPinned: true })[0]).toMatchObject({ outcome: { label: "Pinned" }, note: { isPinned: true, content: "Old" } });
    expect(applyNoteChange([note], { id: "n1", deleted: true })).toEqual([]);
    expect(applyNoteChange([note], { id: "other", deleted: true })).toEqual([note]);
  });
});

describe("Communications tab", () => {
  const call = { id: "c", direction: "OUTBOUND", status: "completed", duration: 517, startedAt: "2026-12-20T10:00:00.000Z", hasRecording: false, isExpired: false, transcript: null };
  const row = (over: object) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(CallRow, { call: { ...call, ...over } })));
  it("reads calls in words, without a line about a missing recording", () => {
    expect(row({})).toContain("Outgoing call · 8 min 37 s");
    expect(row({})).toContain("Answered");
    expect(row({})).not.toMatch(/OUTBOUND|completed|517|recording/i);
    expect(row({ hasRecording: true })).toContain('aria-label="Play recording"');
    expect(row({ hasRecording: true, isExpired: true })).toContain("Recording expired");
    expect(row({ hasRecording: true, isExpired: true })).not.toContain("Play recording");
  });
  it("shows a message's channel and state", () => {
    const html = renderToStaticMarkup(createElement(MessageRow, { message: { id: "m", channel: "WHATSAPP", eventType: "DELIVERED", subject: null, body: "Hello", recipient: "+919876543210", occurredAt: "2026-12-20T10:00:00.000Z" } }));
    expect(html).toContain("WhatsApp");
    expect(html).toContain("Delivered");
  });
});

describe("Applications and Cases tabs", () => {
  it("count only when every record is shown", () => {
    const linked = { loading: false, failed: false, partial: false, rows: [{}, {}] as any[] };
    expect(linkedTabLabel("Cases", linked)).toBe("Cases (2)");
    expect(linkedTabLabel("Cases", { ...linked, partial: true })).toBe("Cases");
    expect(linkedTabLabel("Cases", { ...linked, rows: [] })).toBe("Cases");
    expect(linkedTabLabel("Cases", { ...linked, rows: [], loading: true })).toBe("Cases");
  });
});

describe("opportunities", () => {
  const types = [{ id: "a", stages: [{ id: "a1" }] }, { id: "b", stages: [{ id: "b1" }, { id: "b2" }] }] as any[];
  it("the board opens the last used type, else the one with the most open deals", () => {
    expect(boardTypeToOpen(types, "a", { b: 9 })).toBe("a");
    expect(boardTypeToOpen(types, "deleted", { a: 1, b: 9 })).toBe("b");
    expect(boardTypeToOpen([], null)).toBeNull();
  });
  it("a new opportunity starts with a type, its first stage and medium priority", () => {
    expect(newOpportunityDefaults(types, { leadId: "l1" }, "b")).toEqual({ leadId: "l1", priority: "MEDIUM", opportunityTypeId: "b", stageId: "b1" });
    expect(newOpportunityDefaults([types[0]], {}, null)).toMatchObject({ opportunityTypeId: "a", stageId: "a1" });
    expect(newOpportunityDefaults(types, {}, null)).toEqual({ priority: "MEDIUM" });
    expect(newOpportunityDefaults(types, { opportunityTypeId: "a", stageId: "x", priority: "HIGH" }, "b")).toMatchObject({ opportunityTypeId: "a", stageId: "x", priority: "HIGH" });
    // A type that isn't offered (closed, or not theirs to create) isn't saved unseen.
    expect(newOpportunityDefaults(types, { opportunityTypeId: "closed", stageId: "x" }, "b")).toEqual({ priority: "MEDIUM", opportunityTypeId: "", stageId: "" });
  });
});

describe("Activities outcome (B8)", () => {
  it("prefers the disposition's own outcome", () => {
    expect(dispositionOutcome({ outcome: null, outcomeLabel: "Follow up › Later" } as any)).toBe("Follow up › Later");
    expect(dispositionOutcome({ outcome: "SUCCESS" } as any)).toBeNull();
  });
});

describe("record page layout", () => {
  const frame = readFileSync("src/components/records/page/record-page-frame.tsx", "utf8");
  const state = readFileSync("src/components/records/page/use-record-page.ts", "utf8");
  it("the email composer waits for the record, and the header has one line", () => {
    expect(state).toContain("useEmailComposer(type, record ? id : null, record?.email ?? null)");
    expect(frame).toContain("addItems={addItems}");
    expect(frame).toContain("<ContextualFormsPanel placement=");
    expect(frame).toContain("<ExternalPushBadge ");
    expect(frame).toContain("<WhatsAppButton ");
    expect(frame).not.toContain("CallRecordingsPanel");
    expect(frame.indexOf("{summary}")).toBeLessThan(frame.indexOf("<ContactFlagsCard"));
  });
  it.each(Object.entries(PAGES))("%s: one design, drawn anew for every record", (kind, path) => {
    const page = readFileSync(path, "utf8");
    expect(page).toContain("<RecordPageFrame");
    expect(page).toMatch(/<(Lead|Opportunity)Page key=\{id\}/);
    if (kind === "lead") expect(page).toContain('id="lead-facts-heading"');
    else expect(page).toContain("<StagePath ");
  });
  it("the windows are downloaded when they are opened", () => {
    for (const source of [frame, ...Object.values(PAGES).map((path) => readFileSync(path, "utf8"))]) {
      for (const name of ["create-activity-dialog", "record-composer", "ai-assistant-panel", "email-composer-dialog", "log-call-outcome-dialog", "external-push-dialog", "record-share-dialog", "apply-playbook-dialog", "create-case-button", "create-application-dialog", "invite-window", "edit-lead-dialog", "edit-opportunity-dialog", "create-opportunity-dialog"]) {
        expect(source).not.toMatch(new RegExp(`^import [^\\n]*${name}"`, "m"));
      }
    }
  });
});
