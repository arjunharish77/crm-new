import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Phone metadata (libphonenumber-js/max, ~157 KB) stays on the server. Client code may load
// libphonenumber-js/min, and only lazily.
const SRC = path.resolve("src");
const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
});
const resolveImport = (from: string, spec: string) => {
  const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  return null;
};
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm;

function reachable(entry: string) {
  const seen = new Set<string>(); const packages = new Set<string>(); const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue; seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      const spec = match[1] ?? match[2];
      const local = resolveImport(file, spec);
      if (local) stack.push(local); else packages.add(spec);
    }
  }
  return { files: seen, packages };
}

describe("client bundle has no phone metadata", () => {
  const clientEntries = files(SRC).filter(file => /^\s*["']use client["']/.test(readFileSync(file, "utf8")));
  it("finds the client files", () => expect(clientEntries.length).toBeGreaterThan(50));
  it.each(clientEntries.map(file => [path.relative(SRC, file), file]))("%s", (_name, file) => {
    const { files: reached, packages } = reachable(file);
    expect([...reached].map(f => path.relative(SRC, f)).filter(f => f === "lib/phone.ts" || f.startsWith("lib/server/"))).toEqual([]);
    expect([...packages].filter(p => p.startsWith("libphonenumber-js"))).toEqual([]);
  });
});
