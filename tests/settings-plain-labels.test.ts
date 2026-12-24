import { describe, expect, it } from "vitest";
import { PLATFORM_ACTION_LABELS, channelLabel, countOf, plainStatus, platformActionLabel } from "@/lib/display/labels";
import { HEALTH_QUEUES, healthPart, overallHealth, type SystemHealth } from "@/lib/display/system-health";
import { sectionHeading } from "@/lib/forms/section-names";
import { PLATFORM_AUDIT_ACTIONS } from "@/lib/server/platform-audit";
import { singular } from "@/components/catalog/catalog-entity-manager";
import { nothingToDo } from "@/components/dashboard/my-day";

describe("plain labels", () => {
  it("names every platform audit action, and no others", () => {
    expect(Object.keys(PLATFORM_ACTION_LABELS).sort()).toEqual(Object.keys(PLATFORM_AUDIT_ACTIONS).sort());
  });

  it("never shows a raw code", () => {
    for (const action of Object.keys(PLATFORM_AUDIT_ACTIONS)) expect(platformActionLabel(action)).not.toMatch(/_|^[A-Z]{2,} [A-Z]{2,}/);
    expect(platformActionLabel("SOME_NEW_ACTION")).toBe("Some new action");
    expect(channelLabel("WHATSAPP")).toBe("WhatsApp");
    expect(plainStatus("PAST_DUE")).not.toContain("_");
  });

  it("counts in words", () => {
    expect(countOf(1, "workspace")).toBe("1 workspace");
    expect(countOf(0, "workspace")).toBe("0 workspaces");
    expect(countOf(2, "university", "universities")).toBe("2 universities");
  });

  it("makes catalog names singular", () => {
    expect(singular("Universities")).toBe("university");
    expect(singular("Campuses")).toBe("campus");
    expect(singular("Courses")).toBe("course");
    expect(singular("Specializations")).toBe("specialization");
  });
});

describe("Super Admin health", () => {
  const good: SystemHealth = {
    status: "ok",
    database: "ok",
    redis: "ok",
    worker: "ok",
    version: "sha-1",
    heartbeats: Object.fromEntries(HEALTH_QUEUES.map((name) => [name, "2026-12-23T05:00:00.000Z"])),
    queues: Object.fromEntries(HEALTH_QUEUES.map((name) => [name, { waiting: 0, failed: 0 }])),
    failedLastDay: 0,
  };

  it("is good only when every part was checked and works", () => {
    expect(overallHealth(good)).toEqual({ label: "All good", tone: "success", reasons: [] });
  });

  it.each<[string, Partial<SystemHealth>]>([
    ["the worker was never seen", { worker: "unknown" }],
    ["the worker stopped", { worker: "stale" }],
    ["one queue never reported", { heartbeats: { ...good.heartbeats, heavy: null } }],
    ["no heartbeats at all", { heartbeats: {} }],
    ["a queue couldn't be counted", { queues: { ...good.queues, ml: null } }],
    ["failed jobs couldn't be counted", { failedLastDay: null }],
    ["Redis isn't set up", { redis: "not configured" }],
    ["Redis has an error", { redis: "error" }],
    ["the check itself says degraded", { status: "degraded" }],
  ])("needs attention when %s", (_name, change) => {
    const result = overallHealth({ ...good, ...change });
    expect(result.tone).toBe("warning");
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it("is down when the database doesn't answer", () => {
    expect(overallHealth({ ...good, database: "error" }).tone).toBe("danger");
  });

  it("never colours an unknown part as good", () => {
    for (const value of [null, undefined, "", "unknown", "stale", "something new"]) expect(healthPart(value).tone).not.toBe("success");
    expect(healthPart("ok").tone).toBe("success");
  });
});

describe("public form sections", () => {
  it("hides the builder's placeholder names and keeps the author's", () => {
    for (const label of ["Section 1", "section 12", "Section", "", null, undefined]) expect(sectionHeading(label)).toBeNull();
    expect(sectionHeading("Your details")).toBe("Your details");
    expect(sectionHeading("Section 1: Parents")).toBe("Section 1: Parents");
  });
});

describe("My day", () => {
  it("says there is nothing to do only once every list has loaded empty", () => {
    expect(nothingToDo([{ total: 0 }, { total: 0 }])).toBe(true);
    expect(nothingToDo([{ total: 0 }, { total: 2 }])).toBe(false);
    expect(nothingToDo([{ total: 0 }, null])).toBe(false);
    expect(nothingToDo([])).toBe(false);
  });
});
