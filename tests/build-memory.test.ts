import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The Docker image build once ran out of memory while CI's own build passed, because only CI's had more
// memory (28 Dec 2026). Both must build with the same limit, and the running containers must not get it.
const HEAP = /--max-old-space-size=(\d+)/;
const dockerfile = readFileSync("Dockerfile", "utf8");
const stage = (name: string) => dockerfile.split(/^FROM /m).find((part) => part.split("\n")[0].endsWith(` AS ${name}`)) ?? "";

describe("memory for the production build", () => {
  it("is set in the image build, before the build runs", () => {
    const builder = stage("builder");
    expect(builder).toContain("RUN npm run build");
    expect(builder.split("RUN npm run build")[0]).toMatch(HEAP);
  });

  it("is the same in CI's own build", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    const step = ci.split("- name: Production build")[1].split("- name:")[0];
    expect(step).toContain("run: npm run build");
    expect(step.match(HEAP)?.[1]).toBe(stage("builder").match(HEAP)?.[1]);
  });

  it("isn't passed on to the running containers", () => {
    expect(stage("runner")).not.toBe("");
    expect(stage("runner")).not.toMatch(HEAP);
    expect(stage("communications")).not.toMatch(HEAP);
  });

  // Left out of the bundle, a library has to be in the image by itself.
  it("finds the libraries that aren't compiled in among the installed ones", () => {
    const names = [...(readFileSync("next.config.ts", "utf8").match(/serverExternalPackages: \[([^\]]*)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(names).toContain("bullmq");
    const { dependencies } = JSON.parse(readFileSync("package.json", "utf8")) as { dependencies: Record<string, string> };
    expect(names.filter((name) => !dependencies[name])).toEqual([]);
    expect(stage("runner")).toMatch(/COPY --from=deps [^\n]*\/app\/node_modules \.\/node_modules/);
  });
});
