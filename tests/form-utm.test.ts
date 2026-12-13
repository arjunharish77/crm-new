import { describe, expect, it } from "vitest";
import { cleanUtmParams } from "@/lib/form-utm";

describe("cleanUtmParams", () => {
  it("keeps the five standard utm keys and cuts values to 200 characters", () => {
    const out = cleanUtmParams({ utm_source: "x".repeat(500), utm_medium: "m", utm_campaign: "c", utm_term: "t", utm_content: "k", name: "A" });
    expect(Object.keys(out)).toEqual(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]);
    expect(out.utm_source).toHaveLength(200);
  });
  it("caps extra utm_ keys at 10 in total and drops non-strings and long keys", () => {
    const payload: Record<string, unknown> = { utm_source: "s", utm_n: 5, ["utm_" + "k".repeat(80)]: "v" };
    for (let i = 0; i < 30; i++) payload[`utm_extra${i}`] = "v";
    const out = cleanUtmParams(payload);
    expect(Object.keys(out)).toHaveLength(10);
    expect(out.utm_source).toBe("s");
    expect(out).not.toHaveProperty("utm_n");
  });
});
