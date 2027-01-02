import { describe, expect, it, vi } from "vitest";
import { sourceChoices, toggleSource } from "@/components/leads/source-values";
import { getSmartViewFields } from "@/components/views/smart-view-fields";
import { LEAD_FIELDS } from "@/app/dashboard/automations-v2/[id]/builder-shared";
import { fetchCached, SHORT_AGE_MS } from "@/lib/views-metadata-cache";
import { parseRoutingConditions } from "@/lib/communication-senders/routing";

describe("choosing sources", () => {
  it("offers the workspace's list, and keeps what a saved rule names", () => {
    expect(sourceChoices(["Website", "Expo"], ["WEBSITE", "REFERRAL", " "])).toEqual(["Website", "Expo", "REFERRAL"]);
  });
  it("takes a source out in every spelling", () => {
    expect(toggleSource(["WEBSITE", "Expo"], "Website")).toEqual(["Expo"]);
    expect(toggleSource(["Expo"], "Website")).toEqual(["Expo", "Website"]);
  });
  it("has no fixed list in Smart Views and in the automations builder", () => {
    expect(getSmartViewFields("LEADS").find((field) => field.key === "source")).toEqual({ key: "source", label: "Source", type: "select", options: [] });
    expect(LEAD_FIELDS.find((field) => field.key === "source")).toEqual({ key: "source", label: "Source", type: "SELECT", leadSource: true });
  });
  it("lets a sender rule name one or several sources", () => {
    const one = (operator: string, value: unknown) => parseRoutingConditions([{ field: "lead.source", operator, value }]);
    expect(one("in", ["Website", "Expo"])).toMatchObject({ ok: true, value: { conditions: [{ value: ["Website", "Expo"] }] } });
    expect(one("equals", ["Website"]).ok).toBe(true);
    expect(one("equals", "Website")).toMatchObject({ ok: true, value: { conditions: [{ value: "Website" }] } });
    expect(one("contains", "web").ok).toBe(true);
    expect(one("contains", ["web"]).ok).toBe(false);
    expect(one("in", []).ok).toBe(false);
    expect(parseRoutingConditions([{ field: "lead.company", operator: "in", value: ["A"] }]).ok).toBe(false);
  });
  it("asks for the sources again after half a minute", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {}); // Kept in a browser only.
    try {
      let sources = ["Website"];
      const ask = () => fetchCached("lead-sources", async () => sources, SHORT_AGE_MS);
      expect(await ask()).toEqual(["Website"]);
      sources = ["Website", "Expo"];
      expect(await ask()).toEqual(["Website"]);
      vi.advanceTimersByTime(SHORT_AGE_MS + 1);
      expect(await ask()).toEqual(["Website", "Expo"]);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
});
