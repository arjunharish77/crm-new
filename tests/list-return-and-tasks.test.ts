import { describe, expect, it } from "vitest";
import { previousPageIsApp } from "@/lib/app-navigation";
import { pageFromParam } from "@/hooks/use-url-paging";
import { dueChoiceOf, dueInputFor } from "@/lib/task-due";
import { shownDatasetColumns } from "@/components/communications/campaigns/analytics-dataset";
import { currencySymbol } from "@/lib/display/format";

describe("Back on a record", () => {
  const navigation = (urls: string[], index: number) => ({ entries: () => urls.map((url) => ({ url })), currentEntry: { index } });
  const lead = "https://crm.example/dashboard/leads/1";
  it("goes back only when the page before is a CRM page", () => {
    expect(previousPageIsApp(navigation(["https://crm.example/dashboard/leads?page=3", lead], 1), 1)).toBe(true);
    expect(previousPageIsApp(navigation([lead], 0), 5)).toBe(false); // a new tab
    expect(previousPageIsApp(navigation(["https://crm.example/login", lead], 1), 1)).toBe(false);
    expect(previousPageIsApp(navigation(["https://crm.example/dashboards-other", lead], 1), 1)).toBe(false);
  });
  it("counts the CRM pages seen where the browser can't list its history", () => {
    expect(previousPageIsApp(undefined, 1)).toBe(false);
    expect(previousPageIsApp(undefined, 2)).toBe(true);
  });
});

describe("page number in the address", () => {
  it("counts from 1 and falls back to the first page", () => {
    expect(["3", "1", "0", "-2", "2.5", "x", ""].map(pageFromParam)).toEqual([2, 0, 0, 0, 0, 0, 0]);
  });
});

describe("due choices of the task window", () => {
  const morning = "2026-12-23T10:20";
  it("are 5 pm on the day, on the workspace's clock", () => {
    expect(dueInputFor("today", morning)).toBe("2026-12-23T17:00");
    expect(dueInputFor("tomorrow", "2026-12-31T23:50")).toBe("2027-01-01T17:00");
    expect(dueInputFor("week", morning)).toBe("2026-12-30T17:00");
    expect(dueInputFor("none", morning)).toBe("");
  });
  it("never start a task for today already overdue", () => {
    expect(dueInputFor("today", "2026-12-23T16:59")).toBe("2026-12-23T18:00");
    expect(dueInputFor("today", "2026-12-23T18:05")).toBe("2026-12-23T20:00");
    expect(dueInputFor("today", "2026-12-23T22:30")).toBe("2026-12-23T23:59");
  });
  it("show which one is set, and none for a time typed by hand", () => {
    expect(dueChoiceOf("2026-12-24T17:00", morning)).toBe("tomorrow");
    expect(dueChoiceOf("", morning)).toBe("none");
    expect(dueChoiceOf("2026-12-24T09:00", morning)).toBeNull();
  });
});

describe("wide campaign tables", () => {
  const all = [{ key: "campaignName", label: "Campaign", kind: "text" }, { key: "runId", label: "Run", kind: "text" }, { key: "delivered", label: "Delivered", kind: "count" }, { key: "bounced", label: "Bounced", kind: "count" }] as const;
  const keys = (main: string[] | undefined, every: boolean) => shownDatasetColumns([...all], main, every).map((column) => column.key);
  it("start with the main columns and can show the rest, never the ids", () => {
    expect(keys(["campaignName", "delivered"], false)).toEqual(["campaignName", "delivered"]);
    expect(keys(["campaignName", "delivered"], true)).toEqual(["campaignName", "delivered", "bounced"]);
    expect(keys(undefined, false)).toEqual(["campaignName", "delivered", "bounced"]);
  });
});

it("a field's label shows the currency's own sign", () => {
  expect([currencySymbol("INR"), currencySymbol("USD"), currencySymbol("EUR")]).toEqual(["₹", "$", "€"]);
});
