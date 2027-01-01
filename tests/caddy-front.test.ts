import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// ATK-08 and ATK-15 (audit of January 2027): how long the web server waits for a slow connection, and the timed-job
// addresses, which nobody outside may reach. Text-level checks: there is no Caddy here. `caddy validate` in the
// container is the check before the web server is started again.
//
// A new route that is opened by a cron secret: add its address, with a "*" at the end, to the `@timedJobs` line of
// deploy/vps/caddy/Caddyfile. Nothing outside the server calls these.
const root = process.cwd();
const caddy = readFileSync(join(root, "deploy/vps/caddy/Caddyfile"), "utf8");
const withoutComments = (text: string) => text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
const globalOptions = withoutComments(caddy.slice(0, caddy.indexOf("\n}\n") + 2));
const crmStart = caddy.indexOf("(crm_host) {");
const crmBlock = caddy.slice(crmStart, caddy.indexOf("\n}\n", crmStart));

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? routeFiles(path) : entry.name === "route.ts" ? [path] : [];
  });
}
const addressOf = (file: string) => `/${relative(join(root, "src/app"), file).split(sep).slice(0, -1).map((part) => (part.startsWith("[") ? "x" : part)).join("/")}`.toLowerCase();
const routes = routeFiles(join(root, "src/app")).map((file) => ({ address: addressOf(file), source: withoutComments(readFileSync(file, "utf8")) }));
const timedJobs = routes.filter((route) => /cronSecretMatches|cron-auth|CRON_SECRET|cron-secret/.test(route.source)).map((route) => route.address);

describe("the web server's time limits (ATK-08)", () => {
  it("10 seconds for the headers, 5 minutes for a body, 2 minutes idle, for every site of the file", () => {
    expect(globalOptions).toMatch(/\n\tservers \{\n\t\ttimeouts \{\n\t\t\tread_header 10s\n\t\t\tread_body 5m\n\t\t\tidle 2m\n\t\t\}\n\t\}\n/);
    expect(withoutComments(caddy).match(/^\s*servers\b/gm)).toHaveLength(1);
  });

  it("no limit on an answer: live updates stay open", () => {
    expect(withoutComments(caddy)).not.toMatch(/^\s*(write|write_idle|stream_timeout|write_timeout)\b/m);
  });
});

describe("timed-job addresses are not reachable from outside (ATK-15)", () => {
  const blocked = (crmBlock.match(/^\t@timedJobs path (.+)$/m)?.[1] ?? "").split(/\s+/).filter(Boolean);
  const isBlocked = (address: string) => blocked.some((pattern) => address.startsWith(pattern.slice(0, -1)));

  it("finds the routes that a cron secret opens", () => {
    expect(timedJobs).toContain("/api/automation-v2/process-due");
    expect(timedJobs.length).toBeGreaterThanOrEqual(8);
  });

  it("answers 404 for each of them", () => {
    expect(crmBlock).toMatch(/\n\trespond @timedJobs 404\n/);
    expect(timedJobs.filter((address) => !address.startsWith("/api/internal/") && !isBlocked(address)).map((address) => `add ${address}* to @timedJobs in the Caddyfile`)).toEqual([]);
  });

  it("blocks these routes only, and has no address that is gone", () => {
    for (const pattern of blocked) expect(pattern, pattern).toMatch(/^\/api\/[a-z0-9/-]+\*$/);
    expect(routes.map((route) => route.address).filter(isBlocked).sort()).toEqual(timedJobs.filter((address) => !address.startsWith("/api/internal/")).sort());
    expect(blocked.filter((pattern) => !timedJobs.includes(pattern.slice(0, -1)))).toEqual([]);
  });

  it("on every address that leads to the CRM, also those of clients", () => {
    const sites = withoutComments(caddy).split(/\n(?=\S[^\n]* \{\n)/).filter((site) => /reverse_proxy web:3000|import crm_host/.test(site));
    expect(sites.map((site) => site.trimStart().split(" {\n")[0])).toEqual(["(crm_host)", "{$APP_DOMAIN}, {$API_DOMAIN}", "https://"]);
    for (const site of sites.slice(1)) { expect(site).toMatch(/\n\timport crm_host\n/); expect(site).not.toContain("reverse_proxy"); }
    expect(crmBlock).toMatch(/\n\trespond \/api\/internal\/\* 404\n/);
  });
});
