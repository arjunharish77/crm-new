import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";
import { copiedPaths, filesInContext, isIgnored, parseDockerignore } from "./helpers/docker-context";

// The matcher Next itself uses (it ships without types).
const picomatch = createRequire(__filename)("next/dist/compiled/picomatch") as (glob: string | string[], options?: object) => (path: string) => boolean;

// OPS-01 (January 2027 audit): the image is built on the server, from the folder that also holds the production
// settings files and the backups. The old patterns counted only at the top of the folder, so `COPY . .` gave
// deploy/vps/.env and everything beside it to the build and to every package that runs in it.
const rules = parseDockerignore(readFileSync(".dockerignore", "utf8"));
const context = filesInContext(".", rules);
const inContext = new Set(context);
const compose = readFileSync("deploy/vps/docker-compose.yml", "utf8");
// Every image built from the top folder; voice-bot and ml-service are built from their own folders.
const ROOT_DOCKERFILES = [...new Set([...compose.matchAll(/context: \.\.\/\.\.\n\s+dockerfile: (\S+)/g)].map((match) => match[1]))];

describe("what the image build is given", () => {
  it("reads the patterns as Docker does", () => {
    const sample = parseDockerignore("# note\n*.log\nbackups\n**/.env*\n!**/.env.example\n**/cache/\n/top\n");
    const ignored = ["a.log", "backups/x/y.sql", ".env", "deploy/vps/.env.backup", "a/b/cache/c", "top/a"];
    const kept = ["deploy/a.log", "src/backups/x", "deploy/vps/.env.example", "src/top/a", "src/environment.ts"];
    expect(ignored.filter((path) => !isIgnored(sample, path))).toEqual([]);
    expect(kept.filter((path) => isIgnored(sample, path))).toEqual([]);
  });

  it("holds no settings file, backup, dump or log of this folder", () => {
    const secret = /(^|\/)\.env[^/]*$|(^|\/)(backups|db-dumps)\/|^storage\/|\.(log|dump|age|sql\.gz)$|\.deploy-history/;
    expect(context.filter((path) => secret.test(path) && !path.endsWith(".env.example"))).toEqual([]);
  });

  // The files as they are on the server (docs/ops/OPERATIONS.md); they don't exist here.
  it.each([
    ".env", ".env.local", "apps/unnatividya/.env",
    "deploy/vps/.env", "deploy/vps/.env.backup", "deploy/vps/.env.db-admin", "deploy/vps/.env.ops", "deploy/vps/.env.communications", "deploy/vps/.env.before-upgrade",
    "deploy/vps/backups/staging/crm.dump.age", "deploy/vps/backups/manual/crm.sql", "deploy/vps/backups/.offsite.lock/pid",
    "deploy/vps/backup.log", "deploy/vps/.deploy-history", "deploy/vps/.deploy-history.1", "deploy/vps/crm.dump", "crm.sql.gz",
    "db-dumps/crm.sql", "storage/tenant/file.pdf", "docs/ops/OPERATIONS.md", "docs-archive/a.md", "ui-audit-2026-09/a.png",
    "apps/unnatividya/node_modules/a/index.js", "apps/unnatividya/.next/standalone/.env", "deploy/vps/scripts/__pycache__/a.pyc", "apps/unnatividya/tsconfig.tsbuildinfo",
  ])("leaves out %s", (path) => {
    expect(isIgnored(rules, path)).toBe(true);
  });
});

describe("what the image build needs", () => {
  it("knows the Dockerfiles that are built from the top folder", () => {
    expect(ROOT_DOCKERFILES).toEqual(["Dockerfile", "apps/unnatividya/Dockerfile"]);
  });

  it.each(ROOT_DOCKERFILES)("%s: every path it copies is there, complete", (dockerfile) => {
    const paths = copiedPaths(dockerfile);
    expect(paths.length).toBeGreaterThanOrEqual(5);
    const madeHere = parseDockerignore("**/node_modules\n**/.next\n**/.env*\n!**/.env.example\n**/*.log\n**/*.tsbuildinfo\n**/__pycache__");
    for (const path of paths) {
      expect(existsSync(path), path).toBe(true);
      const files = statSync(path).isDirectory() ? filesInContext(path, []).map((file) => `${path}/${file}`) : [path];
      expect(files.filter((file) => !inContext.has(file) && !isIgnored(madeHere, file)), path).toEqual([]);
    }
  });

  // `next build` checks the types of every .ts file it finds, scripts included, and some of those import helpers
  // from tests/: without that folder the build stops.
  it("every file that the code imports by path is there", () => {
    const missing: string[] = [];
    for (const file of context.filter((path) => /^(src|scripts|packages|tests|apps)\/.*\.(ts|tsx|js|mjs|cjs)$|^[^/]+\.(ts|mjs)$/.test(path) && !path.endsWith("next-env.d.ts"))) {
      for (const [, target] of readFileSync(file, "utf8").matchAll(/(?:\bfrom|\bimport\(|\bimport|\brequire\()\s*["'](\.\.?\/[^"'\n]+)["']/g)) {
        const base = normalize(join(dirname(file), target));
        const found = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.json`, `${base}/index.ts`, `${base}/index.tsx`].find((path) => existsSync(path) && statSync(path).isFile());
        if (found && !inContext.has(found)) missing.push(`${file} -> ${found}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("keeps the help articles, the example settings and the build's own files", () => {
    for (const path of ["package.json", "package-lock.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs", ".env.example", "deploy/vps/.env.example", "src/help/shots.json", "src/lib/storage/file-storage.ts", "apps/unnatividya/scripts/export-catalog.ts", "apps/unnatividya/package.json"]) {
      expect(inContext.has(path), path).toBe(true);
    }
    expect(context.some((path) => /^src\/help\/.+\.md$/.test(path))).toBe(true);
  });
});

// The second guard: Next copies every file it thinks a page reads into .next/standalone, which becomes the image.
describe("what the built app may not carry (outputFileTracingExcludes)", () => {
  const excludes = nextConfig.outputFileTracingExcludes ?? {};
  // As next/dist/build/collect-build-traces.js (16.4.6) applies them: the route against the key, then the file's
  // full path against the folder of the project joined with the pattern.
  const leftOut = (route: string, file: string) => Object.entries(excludes)
    .filter(([key]) => picomatch(key, { dot: true, contains: true })(route))
    .some(([, patterns]) => picomatch(patterns.map((pattern) => join("/app", pattern)), { dot: true, contains: true })(join("/app", file)));

  it.each(["/app/api/leads", "/app/dashboard/leads/[id]", "/app"])("leaves the folder's other files out of %s", (route) => {
    for (const file of ["deploy/vps/docker-compose.yml", "deploy/vps/backups/staging/a.age", "tests/api.test.ts", "docs/README.md", "docs-archive/a/b.md", "db-dumps/crm.sql", "storage/t/a.pdf", "ui-audit-2026-09/a.png", ".env", ".env.local", "deploy/vps/.env.backup"]) {
      expect(leftOut(route, file), file).toBe(true);
    }
  });

  it("takes nothing the app runs on, whatever a folder inside it is called", () => {
    for (const file of ["src/lib/storage/file-storage.ts", "src/help/start/a.md", "node_modules/pkg/docs/index.js", "node_modules/pkg/tests/a.js", "node_modules/pkg/storage/a.js", "migrations/0001_a.sql", ".next/server/app/page.js", "package.json"]) {
      expect(leftOut("/app/api/leads", file), file).toBe(false);
    }
  });

  // That key would be matched against relative paths anywhere in the tree: `docs/**` would take node_modules/x/docs.
  it("isn't applied to Next's own server files", () => {
    for (const key of Object.keys(excludes)) expect(picomatch(key)("next-server"), key).toBe(false);
  });
});
