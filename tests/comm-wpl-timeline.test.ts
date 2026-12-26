import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Communications P2 WP-L: pure rules of the timeline (latest event, monotonic sort, outcome), keyset
// paging stability of the record feed, the realtime head merge, the inert sandboxed preview, the
// low-credit decision and the strict settings parser.

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));

import {
  isLaterEvent,
  lifecycleEventForStatus,
  messageActivityOutcome,
  nextSortAt,
  timelineEventLabel,
  timelineReason,
} from "@/lib/communication-timeline/events";
import { buildInertPreviewDocument, inertEmailHtml, PREVIEW_CSP, scrubRecipientLinks } from "@/lib/communication-timeline/preview";
import { ACTIVITY_SORT_KEY, buildFeedQuery, decodeFeedCursor, encodeFeedCursor } from "@/lib/server/record-feed";
import { lowCreditDecision, senderRuleFor } from "@/lib/server/comm-timeline";
import { parseNotificationSettingsUpdate } from "@/lib/server/comm-notification-settings";
import { feedItemToRow, groupRowsByDay, mergeFeedHead } from "@/components/detail-shell/record-activity-feed";
import type { FeedItem } from "@/types/record-feed";

const T = (iso: string) => new Date(iso);

describe("latest event and sort key (spec §10, T07/T09)", () => {
  it("a newer eligible event wins; an older one or a replay never moves it back", () => {
    const current = { type: "DELIVERY", at: T("2026-12-08T10:31:00Z") };
    expect(isLaterEvent({ type: "BOUNCE", at: T("2026-12-08T10:35:00Z") }, current)).toBe(true);
    expect(isLaterEvent({ type: "BOUNCE", at: T("2026-12-08T10:30:00Z") }, current)).toBe(false);
    expect(isLaterEvent({ type: "DELIVERY", at: T("2026-12-08T10:31:00Z") }, current)).toBe(false);
    // Same instant: a stable rank, never ingestion order.
    expect(isLaterEvent({ type: "COMPLAINT", at: T("2026-12-08T10:31:00Z") }, current)).toBe(true);
    expect(isLaterEvent({ type: "DELIVERY", at: T("2026-12-08T10:31:00Z") }, { type: "COMPLAINT", at: T("2026-12-08T10:31:00Z") })).toBe(false);
  });

  it("send-side events never reorder the timeline", () => {
    for (const type of ["SEND", "DELIVERY_DELAY", "QUEUED", "SENT", "UNKNOWN_ACCEPTANCE"]) expect(isLaterEvent({ type, at: T("2030-01-01T00:00:00Z") }, null)).toBe(false);
    expect(isLaterEvent({ type: "CLICK", at: T("2026-12-09T00:30:00Z") }, null)).toBe(true);
  });

  it("the spec example: yesterday's email clicked after today's call moves up; a late delivery can't move it back", () => {
    const sent = T("2026-12-08T10:30:00Z");
    const clicked = nextSortAt(sent, null, T("2026-12-09T00:30:00Z"));
    expect(clicked.toISOString()).toBe("2026-12-09T00:30:00.000Z");
    expect(clicked.getTime()).toBeGreaterThan(T("2026-12-08T18:45:00Z").getTime()); // above the call
    expect(nextSortAt(sent, clicked, T("2026-12-08T10:31:00Z")).toISOString()).toBe("2026-12-09T00:30:00.000Z");
    expect(nextSortAt(sent, null, T("2026-12-01T00:00:00Z")).toISOString()).toBe(sent.toISOString()); // never before the activity
  });

  it("the outcome follows the message state; delivered is not replaced by a later signal", () => {
    expect(messageActivityOutcome({ status: "QUEUED" })).toBe("QUEUED");
    expect(messageActivityOutcome({ status: "SENT", deliveryState: "NONE" })).toBe("SENT");
    expect(messageActivityOutcome({ status: "SENT", deliveryState: "DELIVERED" })).toBe("DELIVERED");
    expect(messageActivityOutcome({ status: "SENT", deliveryState: "COMPLAINED" })).toBe("COMPLAINED");
    expect(messageActivityOutcome({ status: "SENT", deliveryState: "BOUNCED" })).toBe("BOUNCED");
    expect(messageActivityOutcome({ status: "SUPPRESSED" })).toBe("SUPPRESSED");
    expect(messageActivityOutcome({ status: "EXPIRED" })).toBe("NOT_SENT");
    expect(lifecycleEventForStatus("SENDING")).toBeNull();
    expect(lifecycleEventForStatus("FAILED")).toBe("FAILED");
  });

  it("labels and reasons are plain words, never raw codes for known values", () => {
    expect(timelineEventLabel("BOUNCE", "PERMANENT")).toBe("Bounced (permanent)");
    expect(timelineEventLabel("OPEN")).toMatch(/observed/);
    expect(timelineReason("CONSENT_REQUIRED")).toMatch(/consent/i);
    expect(timelineReason("SOMETHING_ELSE")).toBeNull();
  });
});

describe("notification rules (pure part)", () => {
  it("hard bounces, complaints and failures notify; soft bounces, deliveries and simulator traffic don't", () => {
    expect(senderRuleFor({ source: "PROVIDER", type: "BOUNCE", bounceType: "PERMANENT" })).toBe("SENDER_BOUNCE");
    expect(senderRuleFor({ source: "PROVIDER", type: "BOUNCE", bounceType: "TRANSIENT" })).toBeNull();
    expect(senderRuleFor({ source: "PROVIDER", type: "COMPLAINT" })).toBe("SENDER_COMPLAINT");
    expect(senderRuleFor({ source: "PROVIDER", type: "COMPLAINT", simulator: true })).toBeNull();
    expect(senderRuleFor({ source: "PROVIDER", type: "REJECT" })).toBe("SENDER_FAILURE");
    expect(senderRuleFor({ source: "LIFECYCLE", type: "FAILED" })).toBe("SENDER_FAILURE");
    expect(senderRuleFor({ source: "PROVIDER", type: "DELIVERY" })).toBeNull();
    expect(senderRuleFor({ source: "PROVIDER", type: "CLICK" })).toBeNull(); // never a scanner click as a human action
  });

  it("low credits: one alert per low episode, re-armed above the threshold, with a flapping guard", () => {
    const now = T("2026-12-14T10:00:00Z");
    const base = { enabled: true, threshold: 100, active: false, alertedAt: null, now };
    expect(lowCreditDecision({ ...base, available: 100 })).toBe("ALERT");
    expect(lowCreditDecision({ ...base, available: 0 })).toBe("ALERT");
    expect(lowCreditDecision({ ...base, available: 101 })).toBe("NONE");
    expect(lowCreditDecision({ ...base, available: 50, active: true, alertedAt: now })).toBe("NONE");
    expect(lowCreditDecision({ ...base, available: 500, active: true, alertedAt: now })).toBe("REARM");
    expect(lowCreditDecision({ ...base, available: 50, alertedAt: T("2026-12-14T08:00:00Z") })).toBe("NONE");
    expect(lowCreditDecision({ ...base, available: 50, alertedAt: T("2026-12-13T08:00:00Z") })).toBe("ALERT");
    expect(lowCreditDecision({ ...base, enabled: false, available: 0, active: true, alertedAt: now })).toBe("REARM");
    expect(lowCreditDecision({ ...base, enabled: false, available: 0 })).toBe("NONE");
  });

  it("the settings parser is strict", () => {
    expect(parseNotificationSettingsUpdate({ notifySenderOnBounce: false, lowCreditThreshold: 25 })).toEqual({ notifySenderOnBounce: false, lowCreditThreshold: 25 });
    for (const bad of [null, [], {}, { tenantId: "t2" }, { notifySenderOnBounce: "no" }, { lowCreditThreshold: -1 }, { lowCreditThreshold: 1.5 }, { lowCreditThreshold: "10" }]) {
      expect(() => parseNotificationSettingsUpdate(bad)).toThrow("INVALID_REQUEST");
    }
  });
});

describe("keyset feed (no OFFSET, stable under inserts)", () => {
  it("orders and pages activities by coalesce(activitySortAt, createdAt), id", () => {
    const cursor = { at: "2026-12-09T00:30:00.123456Z", id: "act-9" };
    const { sql, values } = buildFeedQuery({ id: "u", tenantId: "t1", role: { permissions: { recordAccess: "ALL" } } } as never, "LEAD", "lead-1", { kind: "all", cursor, since: null, limit: 25 });
    expect(sql).toContain(`${ACTIVITY_SORT_KEY} as at from "Activity"`);
    expect(sql).toContain(`(${ACTIVITY_SORT_KEY}, id) < ($`);
    expect(sql).not.toMatch(/offset/i);
    expect(sql).toContain("order by at desc, id desc limit $");
    expect(values).toContain(cursor.at);
    expect(decodeFeedCursor(encodeFeedCursor(cursor))).toEqual(cursor); // microseconds kept
  });

  it("paging with the cursor predicate never repeats or skips the original rows when new rows arrive or a card moves up", () => {
    type Row = { id: string; at: number };
    const desc = (a: Row, b: Row) => (b.at - a.at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const page = (rows: Row[], after: Row | null, size: number) => rows.slice().sort(desc).filter(r => !after || r.at < after.at || (r.at === after.at && r.id < after.id)).slice(0, size);
    const rows: Row[] = Array.from({ length: 40 }, (_, i) => ({ id: `a${String(i).padStart(2, "0")}`, at: 1000 + Math.floor(i / 3) })); // ties on purpose
    const first = page(rows, null, 10);
    // Inserts above the cursor (new activities) and a card that moves up (a later event).
    rows.push({ id: "new1", at: 5000 }, { id: "new2", at: 5000 });
    const moved = rows.find(r => r.id === "a05")!;
    moved.at = 6000;
    const seen = [...first];
    let last = first[first.length - 1];
    for (;;) {
      const next = page(rows, last, 10);
      if (!next.length) break;
      seen.push(...next);
      last = next[next.length - 1];
    }
    const ids = seen.map(r => r.id);
    expect(new Set(ids).size).toBe(ids.length); // no duplicates
    // Every original row is seen, except the one that moved ABOVE the cursor: older pages can't
    // return it; the realtime head refresh (page from the top, merged by id) does.
    for (const original of rows.filter(r => !["new1", "new2", "a05"].includes(r.id))) expect(ids).toContain(original.id);
    expect(ids).not.toContain("a05");
    const head = page(rows, null, 10).map(r => r.id);
    expect(head.slice(0, 3)).toEqual(["a05", "new2", "new1"]);
  });
});

const item = (id: string, at: string, extra: Partial<FeedItem> = {}): FeedItem => ({
  id, kind: "activity", entity: "ACTIVITY", at, icon: "Mail", color: null, title: "Email", outcome: null, excerpt: null,
  addedBy: { text: "Priya", href: null, kind: "USER", isPerson: true }, details: [], links: [], lastModified: null, history: [], ...extra,
});

describe("realtime head merge and moved cards", () => {
  it("the fresh first page wins; loaded older items stay below it without duplicates", () => {
    const current = [item("a", "2026-12-09T10:00:00Z"), item("b", "2026-12-09T09:00:00Z"), item("c", "2026-12-08T09:00:00Z"), item("d", "2026-12-07T09:00:00Z")];
    // "c" moved to the top (a click); a new "n" arrived.
    const head = [item("c", "2026-12-08T09:00:00Z", { sortAt: "2026-12-09T11:00:00Z" }), item("n", "2026-12-09T10:30:00Z"), item("a", "2026-12-09T10:00:00Z")];
    const merged = mergeFeedHead(current, head, true);
    expect(merged.items.map(i => i.id)).toEqual(["c", "n", "a", "b", "d"]);
    expect(merged.keptOlder).toBe(true);
    expect(mergeFeedHead(current, head, false).items.map(i => i.id)).toEqual(["c", "n", "a"]);
  });

  it("a moved email groups under its new day but keeps its own time, and says what happened last", () => {
    const moved = item("e", "2026-12-08T10:30:00Z", {
      sortAt: "2026-12-09T00:30:00Z",
      message: { ref: "m1", latest: { type: "CLICK", label: "Clicked", at: "2026-12-09T00:30:00Z" }, events: [], hasContent: true },
    });
    const groups = groupRowsByDay([moved, item("call", "2026-12-08T18:45:00Z")], new Date("2026-12-09T12:00:00Z"));
    expect(groups[0].items[0].id).toBe("e");
    const row = feedItemToRow(moved, { now: new Date("2026-12-09T12:00:00Z"), onOpenMessage: () => undefined });
    expect(row.at).toBe("2026-12-08T10:30:00Z");
    // The subject has the first line (owner, 25 Dec 2026); what happened last comes under it.
    expect(row.note).toMatch(/^Latest activity: Clicked at /);
    expect(row.excerpt ?? null).toBeNull();
    expect(feedItemToRow({ ...moved, excerpt: "Your admission offer" }, { now: new Date("2026-12-09T12:00:00Z") }).excerpt).toBe("Your admission offer");
    expect(row.extra).toBeTruthy();
  });

  it("a WhatsApp message's entry opens the message, and has no second line", () => {
    const message = { id: "m1", providerId: "p1", direction: "OUT" as const, kind: "TEXT", body: "Fees are due on Friday", replyTo: null, status: "READ" as const, error: null, automatic: false, senderName: "Nikhil", at: "2026-12-08T10:30:00Z", deliveredAt: "2026-12-08T10:30:05Z", readAt: "2026-12-08T10:31:00Z", template: null, file: null };
    const entry = item("w", "2026-12-08T10:30:00Z", { title: "WhatsApp", outcome: { label: "Read", tone: "success" }, excerpt: "Fees are due on Friday", whatsapp: { chatId: "c1", message } });
    const opened: unknown[] = [];
    const row = feedItemToRow(entry, { onOpenWhatsApp: (value) => opened.push(value) });
    expect([row.title, row.meta, row.excerpt, row.note]).toEqual(["WhatsApp", "Read", "Fees are due on Friday", null]);
    expect(row.extra).toBeTruthy();
    // Someone who may not read chats gets the status only: no message, so nothing to open.
    expect(feedItemToRow({ ...entry, excerpt: null, whatsapp: undefined }, { onOpenWhatsApp: () => undefined }).extra).toBeUndefined();
  });
});

describe("an email's subject on its compact line (owner, 25 Dec 2026)", () => {
  it("is kept with the email's record when it is sent, and shown from there", () => {
    const send = readFileSync("src/lib/server/comm-send-intent.ts", "utf8");
    expect(send).toContain("values ($1, $2, 'EMAIL', $3, $4, $5, $30, '', $29::jsonb");
    expect(send).toContain("item.snapshot.subject]);");
    const feed = readFileSync("src/lib/server/record-feed.ts", "utf8");
    expect(feed).toContain("excerpt: comm ? comm.subject || null :");
    expect(feed).toContain('...field("Subject", "TEXT", message.subject),');
  });
});

describe("sandboxed preview (E14, T10: no scripts, no remote loads, no tracking, links inert)", () => {
  const nasty = `<html><head><meta http-equiv="refresh" content="0;url=https://evil.test"><link rel="stylesheet" href="https://evil.test/a.css"><base href="https://evil.test/"></head>
    <body onload="alert(1)"><script>alert(2)</script><SCRIPT src="https://evil.test/x.js"></SCRIPT>
    <a href="https://track.test/click?u=1" target="_top" onclick="steal()">Apply now</a>
    <img src="https://track.test/pixel.gif" srcset="https://track.test/p2.gif 2x"><img src="data:image/png;base64,iVBORw0KGgo=">
    <iframe src="https://evil.test"></iframe><form action="https://evil.test"><input name="x"></form>
    <div style="background:url(https://track.test/bg.png)">x</div><style>@import url("https://evil.test/i.css"); p{color:red}</style>
    <svg><script>alert(3)</script></svg><!-- <script>alert(4)</script> -->
    <a href="https://crm.test/preferences/pt1.ab12.${"A".repeat(48)}">Manage preferences</a></body></html>`;

  it("removes scripts, handlers, frames, forms, refresh, remote URLs and recipient-token links", () => {
    const out = inertEmailHtml(scrubRecipientLinks(nasty)!);
    for (const banned of [/<script/i, /onload=/i, /onclick=/i, /<iframe/i, /<form/i, /http-equiv/i, /<link/i, /<base/i, /evil\.test/, /track\.test/, /<svg/i, /@import/i, /pt1\.ab12/]) expect(out).not.toMatch(banned);
    expect(out).toContain('src="data:image/png;base64,iVBORw0KGgo="'); // inline images stay
    expect(out).toContain("Apply now"); // the CTA text stays, inert
  });

  it("the document starts with the CSP and a popup-only base", () => {
    const doc = buildInertPreviewDocument(nasty);
    expect(doc.indexOf(PREVIEW_CSP)).toBeGreaterThan(0);
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<body>"));
    expect(PREVIEW_CSP).toMatch(/default-src 'none'/);
    expect(PREVIEW_CSP).toMatch(/img-src data:/);
    expect(doc).toContain('<base target="_blank">');
    expect(doc).not.toMatch(/<script/i);
  });

  it("scrubs legacy and one-click unsubscribe links from text too", () => {
    expect(scrubRecipientLinks(`a https://crm.test/api/public/comm/unsubscribe/pt1.k1.${"b".repeat(40)} b`)).toBe("a #unsubscribe-link-removed b");
    expect(scrubRecipientLinks("x https://crm.test/unsubscribe/abcdef123456 y")).toBe("x #unsubscribe-link-removed y");
    expect(scrubRecipientLinks(null)).toBeNull();
  });
});
