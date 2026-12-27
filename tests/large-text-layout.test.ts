import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

describe("what stays reachable with large text", () => {
  it.each(["src/app/dashboard/leads/[id]/page.tsx", "src/app/dashboard/opportunities/[id]/page.tsx"])("%s: Call goes under the number instead of out of the card", (path) => {
    const source = read(path);
    const calls = [...source.matchAll(/<Button size="xs" variant="outline" className="ml-auto" onClick=\{(?:handleClickToCall|callLead)\}>Call<\/Button>/g)];
    expect(calls.length).toBeGreaterThan(0);
    // The row that holds each button is the nearest one opened before it.
    for (const call of calls) {
      const before = source.slice(0, call.index);
      const row = before.slice(Math.max(before.lastIndexOf("<li className="), before.lastIndexOf("<div className="))).split("\n")[0];
      expect(row).toContain("flex-wrap");
    }
    // The number itself may break between its groups when the card is narrower than the number.
    expect(source.match(/<PhoneText value=\{(?:lead|opportunity)\.phone\} wraps \/>/g)).toHaveLength(2);
  });

  it("the close button of a window is at the top beside its title, not in the middle of a tall header", () => {
    const dialog = read("src/components/common/standard-dialog.tsx");
    const header = dialog.slice(dialog.lastIndexOf('<div className="flex min-w-0 items-', dialog.indexOf('aria-label="Close"')));
    expect(header.split("\n")[0]).toContain("items-start");
  });
});
