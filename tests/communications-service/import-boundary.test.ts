import { readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { describe, expect, it } from "vitest";

// Communications P1 Task P1-1.2 (D01): the service never imports the CRM graph. Relative imports
// may stay inside apps/communications or reach packages/communication-contracts; bare imports are
// limited to Node built-ins and the few root dependencies the service is allowed to use.
const root = process.cwd();
const serviceDir = join(root, "apps/communications/src");
const contractsDir = join(root, "packages/communication-contracts/src");
// The service may use only these packages (all pinned in package.json); the CRM graph (`@/…`, next) stays out.
const ALLOWED_PACKAGES = new Set(["pg", "ioredis", "zod", "bullmq", "@aws-sdk/credential-provider-ini", "@aws-sdk/client-sesv2", "@aws-sdk/client-sqs", "@aws-sdk/client-sts"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

function specifiers(text: string): string[] {
  const out: string[] = [];
  // An import/export clause holds only names, braces, commas, `*`, `as` and `type` -- so SQL text such as
  // `extract(epoch from "startedAt")` further down a file is never mistaken for a module specifier.
  for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[\w$*{},\s]*?\bfrom\s+["']([^"']+)["']/g)) out.push(match[1]);
  for (const match of text.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) out.push(match[1]);
  for (const match of text.matchAll(/(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)) out.push(match[1]);
  return out;
}

describe("communications service import boundary", () => {
  const sources = files(serviceDir);

  it("finds the service sources", () => {
    expect(sources.map(file => relative(serviceDir, file))).toEqual(expect.arrayContaining(["main.ts", "config.ts", "service.ts", "ops/credential-check.ts"]));
  });

  it("imports nothing from the CRM, Next.js or React", () => {
    for (const file of sources) {
      for (const specifier of specifiers(readFileSync(file, "utf8"))) {
        expect(specifier, `${relative(root, file)} -> ${specifier}`).not.toMatch(/^(@\/|next($|\/)|react($|\/)|react-dom($|\/))/);
      }
    }
  });

  it("relative imports stay in the service or reach the contracts package only", () => {
    for (const file of sources) {
      for (const specifier of specifiers(readFileSync(file, "utf8")).filter(s => s.startsWith("."))) {
        const target = resolve(dirname(file), specifier);
        const inside = target.startsWith(serviceDir + "/") || target.startsWith(contractsDir + "/");
        expect(inside, `${relative(root, file)} -> ${specifier}`).toBe(true);
      }
    }
  });

  it("bare imports are Node built-ins or allowlisted root dependencies", () => {
    for (const file of sources) {
      for (const specifier of specifiers(readFileSync(file, "utf8")).filter(s => !s.startsWith("."))) {
        const ok = specifier.startsWith("node:") || ALLOWED_PACKAGES.has(specifier);
        expect(ok, `${relative(root, file)} -> ${specifier}`).toBe(true);
      }
    }
  });
});
