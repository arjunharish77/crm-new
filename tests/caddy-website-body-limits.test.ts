import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// WEB-01 / WEB-02 (audit of January 2027). The website's block of deploy/vps/caddy/Caddyfile limits the size
// of a request: 64 KB everywhere, 5 MB for the signed-in CMS (its largest request is the fees sheet, a file of
// up to 2 MB sent as JSON). The admin sign-in addresses take requests from anyone, so they stay at 64 KB: the
// website holds a body sent to /api/admin/* in memory before the route runs. The CRM's block has its own test,
// tests/caddy-upload-paths.test.ts.
const root = process.cwd();
const file = (path: string) => readFileSync(join(root, path), "utf8");

function websiteBlock() {
  const caddy = file("deploy/vps/caddy/Caddyfile");
  const start = caddy.indexOf("\n{$UNNATIVIDYA_DOMAIN} {\n");
  const end = caddy.indexOf("\n}", start + 1);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return caddy.slice(start, end);
}

/** The matchers in use here: `path` and `not path` lines, all of which must hold; a "*" only at the end. */
function readMatchers(block: string) {
  const starts = (pattern: string, path: string) => (pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern);
  const rule = (line: string) => {
    const words = line.trim().split(/\s+/);
    const not = words[0] === "not";
    const patterns = words.slice(not ? 2 : 1);
    expect(words[not ? 1 : 0]).toBe("path");
    expect(patterns.length).toBeGreaterThan(0);
    return (path: string) => patterns.some((pattern) => starts(pattern, path)) !== not;
  };
  const limits = [...block.matchAll(/^\trequest_body (?:@(\w+) )?\{\n\t\tmax_size (\S+)\n\t\}$/gm)].map(([, name, size]) => {
    expect(name, "a limit without a matcher would count beside the others").toBeTruthy();
    const many = block.match(new RegExp(`^\\t@${name} \\{\\n((?:\\t\\t.+\\n)+)\\t\\}$`, "m"));
    const one = block.match(new RegExp(`^\\t@${name} ((?:not )?path .+)$`, "m"));
    const lines = many ? many[1].trimEnd().split("\n") : one ? [one[1]] : [];
    expect(lines.length, name).toBeGreaterThan(0);
    const rules = lines.map(rule);
    return { size, matches: (path: string) => rules.every((holds) => holds(path)) };
  });
  expect(limits.length).toBe(block.match(/^\s*request_body\b/gm)?.length ?? 0);
  return limits;
}

describe("the web server's request sizes for the website (WEB-01, WEB-02)", () => {
  const limits = readMatchers(websiteBlock());
  /** Every limit that applies: more than one would all count, none would leave the body unlimited. */
  const limitsOf = (path: string) => limits.filter((limit) => limit.matches(path)).map((limit) => limit.size);
  const signedOut = [...(file("apps/unnatividya/src/proxy.ts").match(/publicAdminPaths = new Set\(\[([^\]]+)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);

  it("64 KB for pages and public routes, exactly one limit each", () => {
    for (const path of ["/", "/lead", "/courses/online-mba", "/admin", "/admin/login", "/newsletter/unsubscribe", "/api/leads", "/api/leads/x", "/api/newsletter", "/api/newsletter/confirm",
      "/api/newsletter/unsubscribe", "/api/otp/send", "/api/otp/verify", "/api/recommender", "/api/recommender/follow-up", "/api/preview-exit", "/api/health", "/api/administrator"]) {
      expect(limitsOf(path), path).toEqual(["64KB"]);
    }
  });

  it("64 KB for every admin address that is open without a sign-in", () => {
    expect(signedOut).toContain("/api/admin/login/request");
    for (const path of signedOut) expect(limitsOf(path), path).toEqual(["64KB"]);
  });

  it("5 MB for the signed-in CMS, enough for the largest fees sheet the CMS accepts", () => {
    for (const path of ["/api/admin/facts-csv", "/api/admin/articles", "/api/admin/articles/x/draft", "/api/admin/guides/x/draft", "/api/admin/catalog-drafts", "/api/admin/bulk", "/api/admin/seo/indexnow"]) {
      expect(limitsOf(path), path).toEqual(["5MB"]);
    }
    const sheet = Number(file("apps/unnatividya/src/app/api/admin/facts-csv/route.ts").match(/csv: z\.string\(\)\.min\(1\)\.max\(([\d_]+)\)/)?.[1].replaceAll("_", ""));
    expect(sheet).toBe(2_000_000);
    // In JSON a quote or a line break takes two characters, so at worst the sheet doubles.
    expect(sheet * 2 + 64_000).toBeLessThan(5_000_000);
  });

  it("the website's pages take no body: no server action and no file form (a new one may need its own limit)", () => {
    const sources = (readdirSync(join(root, "apps/unnatividya/src"), { recursive: true }) as string[]).filter((name) => /\.tsx?$/.test(name));
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.filter((name) => /^\s*["']use server["']|multipart\/form-data/m.test(file(join("apps/unnatividya/src", name))))).toEqual([]);
  });
});
