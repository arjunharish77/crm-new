import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// AUTH-01 / ATK-01 (audit of January 2027). The web server (deploy/vps/caddy/Caddyfile, the CRM's block)
// refuses a body over 1 MB, and lets up to 30 MB through only on the addresses that take a file, the rows
// of a file or a large saved document. The list stands twice in the file (`@uploads path ...` and
// `@notUploads not path ...`), so that exactly one limit applies to a request.
//
// This fails when the two lists differ, when a listed address has no route any more, and when a route that
// reads a large body is missing from the list (its uploads would be cut at 1 MB in production).
// A new upload route: add its address to BOTH lines of the Caddyfile.
const root = process.cwd();
const MEBIBYTE = 1024 * 1024;

// Listed for a reason the code does not show by itself.
const LISTED_BY_HAND: Record<string, string> = {
  "/api/applications/import": "up to 2,000 rows of a file as JSON (APPLICATION_IMPORT_ROWS)",
  "/api/targets/import": "the rows of a file as JSON",
  "/api/communications/templates": "an email template: design up to 1 MB beside HTML up to 512 KB and text up to 256 KB",
  "/api/communications/templates/*": "the same, for saving a version, a preview and a test send",
};

function crmBlock() {
  const file = readFileSync(join(root, "deploy/vps/caddy/Caddyfile"), "utf8");
  const start = file.indexOf("(crm_host) {");
  const end = file.indexOf("\n}\n", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return file.slice(start, end);
}
const listOf = (block: string, matcher: RegExp) => (block.match(matcher)?.[1] ?? "").trim().split(/\s+/).filter(Boolean);

/** Caddy's `path` matcher: one "*" at the very end is "starts with"; otherwise "*" stands for one part of the path. */
function matches(pattern: string, path: string) {
  const stars = pattern.split("*").length - 1;
  if (stars === 1 && pattern.endsWith("*")) return path.startsWith(pattern.slice(0, -1));
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*");
  return new RegExp(`^${source}$`).test(path);
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? routeFiles(path) : entry.name === "route.ts" ? [path] : [];
  });
}
const code = (file: string) => readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
/** The address of a route file, with "x" for each changing part. */
const addressOf = (file: string) => `/${relative(join(root, "src/app"), file).split(sep).slice(0, -1).map((part) => (part.startsWith("[") ? "x" : part)).join("/")}`.toLowerCase();
const writes = (source: string) => /export\s+(?:async\s+function|const|function)\s+(?:POST|PUT|PATCH)\b/.test(source);

/** Why a route's body can be over 1 MB, or null. */
function largeBody(source: string): string | null {
  const marker = source.match(/\.formData\(\)|\bfileBody\(|\breadImportBody\(|\bcreateTemplateFromForm\(|BrandingHandler\("save"\)|\bMAX_ATTACHMENT_BYTES\b|\buploadTicketFile\(|\bAPPLICATION_DOCUMENT_MAX_BYTES\b|\bMAX_DOCUMENT_BYTES\b/);
  if (marker) return marker[0];
  // A size written out: 3 * 1024 * 1024, 30 * 1000 * 1000.
  for (const found of source.matchAll(/\b\d[\d_]*(?:\s*\*\s*\d[\d_]*)+/g)) {
    const factors = found[0].split("*").map((factor) => Number(factor.trim().replaceAll("_", "")));
    const isSize = factors.includes(1024) || factors.filter((factor) => factor === 1000).length >= 2;
    if (isSize && factors.reduce((product, factor) => product * factor, 1) > MEBIBYTE) return found[0];
  }
  return null;
}

describe("the web server's list of upload addresses (AUTH-01, ATK-01)", () => {
  const block = crmBlock();
  const uploads = listOf(block, /^\t@uploads path (.+)$/m);
  const notUploads = listOf(block, /^\t@notUploads not path (.+)$/m);
  const routes = routeFiles(join(root, "src/app")).map((file) => ({ file: relative(root, file).split(sep).join("/"), address: addressOf(file), source: code(file) })).filter((route) => writes(route.source));

  it("has the same list in both matchers, each address once", () => {
    expect(uploads.length).toBeGreaterThan(10);
    expect(notUploads).toEqual(uploads);
    expect(new Set(uploads).size).toBe(uploads.length);
  });

  it("writes each address as Caddy reads it: under /api/, in small letters, a star only for a whole part", () => {
    for (const pattern of uploads) {
      expect(pattern, pattern).toMatch(/^\/api\/[a-z0-9/*-]+$/);
      expect(pattern.split("/").filter((part) => part.includes("*") && part !== "*"), pattern).toEqual([]);
    }
  });

  it("sets 30 MB on the list and 1 MB on everything else, and no third limit", () => {
    expect(block).toMatch(/\n\trequest_body @uploads \{\n\t\tmax_size 30MB\n\t\}\n/);
    expect(block).toMatch(/\n\trequest_body @notUploads \{\n\t\tmax_size 1MB\n\t\}\n/);
    expect(block.match(/^\s*request_body\b/gm)).toHaveLength(2);
    expect(block.match(/max_size/g)).toHaveLength(2);
  });

  it("every listed address is a route that takes a write", () => {
    const stale = uploads.filter((pattern) => !routes.some((route) => matches(pattern, route.address)));
    expect(stale).toEqual([]);
  });

  it("every listed address takes a large body, as the code shows or as noted here", () => {
    const unexplained = uploads.filter((pattern) => !LISTED_BY_HAND[pattern] && !routes.some((route) => matches(pattern, route.address) && largeBody(route.source)));
    expect(unexplained).toEqual([]);
    expect(Object.keys(LISTED_BY_HAND).filter((pattern) => !uploads.includes(pattern))).toEqual([]);
  });

  it("every route that reads a large body is on the list", () => {
    const missing = routes
      .filter((route) => route.address.startsWith("/api/") && !route.address.startsWith("/api/internal/") && largeBody(route.source) && !uploads.some((pattern) => matches(pattern, route.address)))
      .map((route) => `${route.file}: reads a large body (${largeBody(route.source)}) -- add ${route.address.replaceAll("/x", "/*")} to both lines of the Caddyfile`);
    expect(missing).toEqual([]);
  });

  it("does not open more than the listed routes", () => {
    // Each pattern may match several routes (a folder of them); none of them may be a sign-in route.
    const opened = routes.filter((route) => uploads.some((pattern) => matches(pattern, route.address))).map((route) => route.address);
    expect(opened.filter((address) => /^\/api\/(auth|mfa|v1|scim)\//.test(address) || address.startsWith("/api/public/forms"))).toEqual([]);
    expect(opened.length).toBeLessThan(45);
  });

  it("reads a path pattern the way Caddy does", () => {
    expect(matches("/api/cases/*/attachments", "/api/cases/abc/attachments")).toBe(true);
    expect(matches("/api/cases/*/attachments", "/api/cases/abc/notes")).toBe(false);
    expect(matches("/api/cases/*/attachments", "/api/cases/a/b/attachments")).toBe(false);
    expect(matches("/api/public/portal-upload/*", "/api/public/portal-upload/token")).toBe(true);
    expect(matches("/api/communications/templates/*", "/api/communications/templates/x/versions")).toBe(true);
    expect(matches("/api/communications/templates", "/api/communications/templates/x")).toBe(false);
    expect(matches("/api/agency/*/uploads/*", "/api/agency/s/uploads/u")).toBe(true);
    expect(matches("/api/agency/*/uploads/*", "/api/agency/s/uploads")).toBe(false);
    expect(matches("/api/agency/*/uploads/*", "/api/agency/s/link")).toBe(false);
  });
});
