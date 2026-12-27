import { describe, expect, it } from "vitest";
import { moveWidget, type GridItem } from "@/lib/dashboard-layout";
import { moveFieldInSection } from "@/lib/forms/field-order";
import { formAutofillHint } from "@/lib/forms/form-autofill";
import { insertMention, matchingPeople, mentionedIds, mentionQuery } from "@/lib/mentions";
import { describeDevice } from "@/lib/display/device";
import { arrowTarget } from "@/components/common/page-tabs";
import { nextTaskOf } from "@/components/tasks/next-task-section";
import { touchDetail, touchTitle } from "@/components/leads/marketing-touches";

// UI and report items of 23 Dec 2026, the remaining ones.

describe("moving a dashboard widget without dragging", () => {
  const grid: GridItem[] = [
    { i: "a", x: 0, y: 0, w: 4, h: 4, minW: 2, minH: 4 }, { i: "b", x: 4, y: 0, w: 4, h: 4, minW: 2, minH: 4 },
    { i: "c", x: 0, y: 4, w: 6, h: 8, minW: 2, minH: 8 },
  ];
  const at = (items: GridItem[] | null, id: string) => { const item = items!.find((entry) => entry.i === id)!; return [item.x, item.y, item.w, item.h]; };
  const noOverlap = (items: GridItem[]) => items.every((a) => items.every((b) => a.i === b.i || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y));

  it("up and down change places with the widget above or below", () => {
    const up = moveWidget(grid, "c", "up", 12);
    expect(at(up, "c")).toEqual([0, 0, 6, 8]);
    expect(at(up, "a")).toEqual([0, 8, 4, 4]);
    const down = moveWidget(grid, "a", "down", 12);
    expect(at(down, "c")[1]).toBeLessThan(at(down, "a")[1]);
    expect(moveWidget(grid, "a", "up", 12)).toBeNull();
    expect(moveWidget(grid, "c", "down", 12)).toBeNull();
  });
  it("left and right swap with a neighbour, or step into free space", () => {
    const swapped = moveWidget(grid, "a", "right", 12);
    expect([at(swapped, "b")[0], at(swapped, "a")[0]]).toEqual([0, 4]);
    expect(at(moveWidget(grid, "b", "right", 12), "b")[0]).toBe(5);
    expect(moveWidget(grid, "a", "left", 12)).toBeNull();
  });
  it("resizes within the grid and never below the readable size", () => {
    expect(at(moveWidget(grid, "c", "wider", 12), "c")[2]).toBe(7);
    expect(moveWidget(grid, "a", "shorter", 12)).toBeNull();
    expect(moveWidget([{ i: "x", x: 0, y: 0, w: 12, h: 4 }], "x", "wider", 12)).toBeNull();
    expect(at(moveWidget([{ i: "x", x: 8, y: 0, w: 4, h: 4 }], "x", "wider", 12), "x")).toEqual([7, 0, 5, 4]);
  });
  it("never leaves two widgets on top of each other", () => {
    for (const id of ["a", "b", "c"]) for (const move of ["up", "down", "left", "right", "wider", "narrower", "taller", "shorter"] as const) {
      const next = moveWidget(grid, id, move, 12);
      if (next) expect(noOverlap(next), `${id} ${move}`).toBe(true);
    }
  });
});

describe("form builder and public forms", () => {
  const tabs = [{ id: "t1" }, { id: "t2" }];
  const sections = [{ id: "s1", tabId: "t1" }, { id: "s2", tabId: "t1" }, { id: "s3", tabId: "t2" }];
  const fields = [{ id: "1" }, { id: "2", tabId: "t1", sectionId: "s2" }, { id: "3", tabId: "t1", sectionId: "s1" }, { id: "4", tabId: "t2" }];
  const ids = (list: { id: string }[]) => list.map((field) => field.id).join("");
  it("moves a field among the fields of its own section", () => {
    expect(ids(moveFieldInSection(fields, tabs, sections, "3", -1))).toBe("3214");
    expect(ids(moveFieldInSection(fields, tabs, sections, "3", 1))).toBe("1234");
    expect(ids(moveFieldInSection(fields, tabs, sections, "4", -1))).toBe("1234");
    expect(moveFieldInSection(fields, tabs, sections, "gone", 1)).toBe(fields);
  });
  it("tells the browser what it may fill in, only for the person's own fields", () => {
    expect(formAutofillHint({ mapping: "lead.name" }, "text")).toBe("name");
    expect(formAutofillHint({ mapping: "email" }, "email")).toBe("email");
    expect(formAutofillHint({ mapping: "customFields.pin_code", label: "PIN code" }, "text")).toBe("postal-code");
    expect(formAutofillHint({ label: "Company" }, "text")).toBe("organization");
    expect(formAutofillHint({ mapping: "opportunity.name" }, "text")).toBeUndefined();
    expect(formAutofillHint({ label: "Course" }, "text")).toBeUndefined();
  });
});

describe("mentions", () => {
  const people = [{ id: "p", name: "Priya Nair" }, { id: "q", name: "Priya" }, { id: "s", name: "Sneha Rao" }];
  it("finds the name being typed, but not an email address", () => {
    expect(mentionQuery("Ask @Pri", 8)).toEqual({ start: 4, query: "Pri" });
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQuery("mail a@b", 8)).toBeNull();
    expect(mentionQuery("done", 4)).toBeNull();
  });
  it("offers people by any part of their name and puts the name in the text", () => {
    expect(matchingPeople(people, "rao").map((person) => person.id)).toEqual(["s"]);
    expect(matchingPeople(people, "pri")).toHaveLength(2);
    expect(insertMention("Ask @Pri please", 4, 8, people[0])).toEqual({ text: "Ask @Priya Nair please", caret: 15 });
    expect(insertMention("Ask @Pri", 4, 8, people[0]).text).toBe("Ask @Priya Nair ");
  });
  it("reads who is mentioned from the text, the longest name first", () => {
    expect(mentionedIds("@Priya Nair, call back. cc @sneha rao", people)).toEqual(["p", "s"]);
    expect(mentionedIds("@Priya call", people)).toEqual(["q"]);
    expect(mentionedIds("@Priyanka and x@Priya", people)).toEqual([]);
  });
});

describe("small display helpers", () => {
  it("names a browser and system", () => {
    expect(describeDevice("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120 Safari/537.36 Edg/120")).toBe("Edge on Windows");
    expect(describeDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17 Safari/604")).toBe("Safari on iPhone");
    expect(describeDevice(null)).toBe("Unknown device");
  });
  it("arrow keys wrap around a row of tabs", () => {
    expect([arrowTarget("ArrowRight", 2, 3), arrowTarget("ArrowLeft", 0, 3), arrowTarget("Home", 2, 3), arrowTarget("End", 0, 3), arrowTarget("a", 0, 3)]).toEqual([0, 2, 0, 2, null]);
  });
  it("the next task is the open one due first", () => {
    const task = (id: string, dueAt: string | null, status = "PENDING") => ({ id, title: id, status, dueAt });
    expect(nextTaskOf([task("none", null), task("late", "2026-12-25"), task("soon", "2026-12-24"), task("done", "2026-12-01", "COMPLETED")])?.id).toBe("soon");
    expect(nextTaskOf([task("none", null)])?.id).toBe("none");
    expect(nextTaskOf([task("done", null, "COMPLETED")])).toBeNull();
  });
  it("says how marketing reached a lead", () => {
    expect(touchTitle({ channel: "FORM_SUBMISSION", touchType: "FIRST" } as never)).toBe("Sent a form");
    expect(touchTitle({ channel: "X", touchType: "CONVERSION" } as never)).toBe("Opportunity created");
    expect(touchDetail({ source: "google", medium: "cpc", campaign: "x", campaignName: "MBA June", journeyName: null } as never)).toBe("MBA June · google · cpc");
    expect(touchDetail({ source: "google", medium: null, campaign: null, campaignName: null, journeyName: null, formName: "Enquiry" } as never)).toBe("Enquiry · google");
  });
});
