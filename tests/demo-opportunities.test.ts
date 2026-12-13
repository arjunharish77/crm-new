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
