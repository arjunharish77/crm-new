import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

// The tests have no browser: a window that calls its listeners in the order they were added, as browsers do.
const fakeWindow = () => {
  const listeners: (() => void)[] = [];
  return { addEventListener: (_: string, run: () => void) => { listeners.push(run); }, goBack: () => listeners.forEach((run) => run()) };
};

test("a page that Next draws during the Back event already knows that somebody went back", async () => {
  const page = fakeWindow();
  vi.stubGlobal("window", page);
  const { sinceWentBack } = await import("@/lib/went-back");
  let seen = NaN;
  page.addEventListener("popstate", () => { seen = sinceWentBack(); });
  expect(sinceWentBack()).toBe(Infinity);
  page.goBack();
  expect(seen).toBeLessThan(1000);
});

test("it listens before Next does: loaded first by the file that runs before the app", () => {
  expect(readFileSync("src/instrumentation-client.ts", "utf8").split("\n")[0]).toMatch(/^import "@\/lib\/went-back";/);
});
