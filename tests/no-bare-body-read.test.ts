import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// AUTH-01 / ATK-01 (audit of January 2027). A route that can be called without a staff sign-in, and every
// sign-in and account route, reads its body with a limit: readJsonAtMost, readAtMost or readBytesAtMost
// (src/lib/server/read-at-most.ts) or a helper built on them. `request.json()`, `.text()`,
// `.arrayBuffer()`, `.formData()` and `.blob()` take in whatever arrives, before the caller is known:
// a few very large bodies at once stopped the server.
//
// A new route under one of these folders that reads its body directly fails here. Use the helper and
// choose the smallest limit that fits. Only a route that must read the stream itself (an upload with
// its own limit while reading) may be added to OWN_GUARD, with the limit and the reason.
const SIGNED_OUT = [
  // Sign-in and account routes.
  "src/app/api/auth", "src/app/api/mfa", "src/app/api/mcp/sign-in", "src/app/oauth", "src/app/mcp", "src/app/.well-known",
  // Public pages, links and forms.
  "src/app/api/public", "src/app/preferences", "src/app/t", "src/app/help", "src/app/api/health", "src/app/api/client-config", "src/app/api/monitoring",
  // Keys, signatures and secret addresses of other systems.
  "src/app/api/v1", "src/app/api/scim", "src/app/api/communications/webhooks", "src/app/api/integrations/inbound/leads",
  "src/app/api/integrations/inbound/case-messages", "src/app/api/integrations/telephony/webhook", "src/app/api/integrations/telephony/routing/u",
  "src/app/api/integrations/telephony/plivo/[tenantId]", "src/app/api/internal",
  // Agencies' pages and the portals' own addresses.
  "src/app/api/agency", "src/app/api/portal",
  // Timed jobs (a secret in a header).
  "src/app/api/communications/process-due", "src/app/api/metrics/process-grain-snapshots", "src/app/api/reports/rollups/process-jobs",
  "src/app/api/reports/rollups/process-schedule", "src/app/api/reports/schedules/process-due", "src/app/api/reports/schedules/retry-failed",
  "src/app/api/tasks/process-reminders",
];

// The helpers those routes call. `count`: direct reads that may stay, with the reason.
const SHARED: Record<string, { count: number; reason: string }> = {
  "src/lib/server/scim-http.ts": { count: 0, reason: "" },
  "src/lib/server/route.ts": { count: 0, reason: "" },
  "src/lib/server/route-once.ts": { count: 1, reason: "its own answer is read back to be kept, never a request" },
  "src/lib/server/api-keys.ts": { count: 0, reason: "" },
  "src/lib/server/marketplace-inbound.ts": { count: 0, reason: "" },
  "src/lib/server/inbound-webhooks.ts": { count: 0, reason: "" },
  "src/lib/server/telephony-webhook.ts": { count: 0, reason: "" },
  "src/lib/server/comm-internal-route.ts": { count: 1, reason: "reads the stream itself, up to COMM_INTERNAL_MAX_BODY_BYTES, after the stated length was checked" },
  "src/lib/server/comm-preference-http.ts": { count: 0, reason: "" },
  "src/lib/server/public-form-context.ts": { count: 0, reason: "" },
  "src/lib/server/booking/http.ts": { count: 0, reason: "" },
  "src/lib/server/capture/agency-http.ts": { count: 0, reason: "" },
  "src/lib/server/portals/body.ts": { count: 3, reason: "fileBody reads the stream itself, up to the portal's file limit, after the stated length was checked; the other two take the file out of the bytes already counted" },
  "src/lib/server/portals/payments/message-request.ts": { count: 1, reason: "reads the stream itself, up to its own limit, after the stated length was checked" },
  "src/lib/server/mcp/server.ts": { count: 0, reason: "" },
  "src/lib/server/mcp/oauth-http.ts": { count: 0, reason: "" },
  "src/lib/server/voice-bot-route.ts": { count: 1, reason: "readJson serves the signed-in voice bot screens, after the session is checked; the bot service's own route reads with a limit" },
};

// Route files that read the stream themselves, with a limit while reading.
const OWN_GUARD: Record<string, string> = {
  "src/app/api/communications/webhooks/provider/[configId]/[token]/route.ts": "64 KB, counted while reading (readBody)",
  "src/app/api/communications/webhooks/whatsapp/[connectionId]/route.ts": "3 MB, counted while reading: the signature is made over the exact bytes",
};

const DIRECT_READ = /\.\s*(?:json|text|arrayBuffer|formData|blob)\(\s*\)|\.body\??\.getReader\(|\bgetReader\(\s*\)/g;

const root = process.cwd();
const name = (file: string) => relative(root, file).split(sep).join("/");
function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}
const code = (file: string) => readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
const directReads = (file: string) => code(file).match(DIRECT_READ)?.length ?? 0;

describe("no direct body read where the caller is not signed in (AUTH-01, ATK-01)", () => {
  const routeFiles = SIGNED_OUT.flatMap((dir) => sourceFiles(join(root, dir)));

  it("every folder in the list exists (a moved route must stay covered)", () => {
    expect(SIGNED_OUT.filter((dir) => !existsSync(join(root, dir)))).toEqual([]);
    expect(routeFiles.length).toBeGreaterThan(100);
  });

  it("no route file under the signed-out folders reads its body directly", () => {
    const found = routeFiles
      .filter((file) => !OWN_GUARD[name(file)] && directReads(file) > 0)
      .map((file) => `${name(file)}: ${directReads(file)} direct body read(s) -- use readJsonAtMost / readAtMost from src/lib/server/read-at-most.ts`);
    expect(found).toEqual([]);
  });

  it("the helpers those routes call read with a limit too", () => {
    const found = Object.entries(SHARED)
      .map(([file, allowed]) => ({ file, allowed, count: existsSync(join(root, file)) ? directReads(join(root, file)) : -1 }))
      .filter(({ allowed, count }) => count !== allowed.count)
      .map(({ file, allowed, count }) => (count < 0 ? `${file}: file not found` : `${file}: ${count} direct body read(s), allowed ${allowed.count}`));
    expect(found).toEqual([]);
  });

  it("the own-guard list has no stale entries, and each one does count while it reads", () => {
    for (const file of Object.keys(OWN_GUARD)) {
      expect(existsSync(join(root, file)), file).toBe(true);
      const source = code(join(root, file));
      expect(directReads(join(root, file)), file).toBeGreaterThan(0);
      expect(source, file).toMatch(/MAX_BODY_BYTES/);
      expect(source, file).toMatch(/\.cancel\(/);
    }
  });

  it("every path the proxy lets other sites write to is in the list", () => {
    const proxy = readFileSync(join(root, "src/proxy.ts"), "utf8");
    const exempt = [...(proxy.match(/const EXEMPT_PREFIXES = \[([^\]]+)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(exempt.length).toBeGreaterThan(3);
    const uncovered = exempt.filter((prefix) => !SIGNED_OUT.some((dir) => `src/app${prefix}`.replace(/\/$/, "").startsWith(dir) || dir.startsWith(`src/app${prefix}`.replace(/\/$/, ""))));
    expect(uncovered).toEqual([]);
  });

  it("knows a direct read when it sees one", () => {
    const sample = (text: string) => text.match(DIRECT_READ)?.length ?? 0;
    expect(sample("const body = await request.json().catch(() => null);")).toBe(1);
    expect(sample("const raw = await req.clone().text();")).toBe(1);
    expect(sample("await incoming.arrayBuffer(); await incoming.formData();")).toBe(2);
    expect(sample("const reader = request.body?.getReader();")).toBe(1);
    expect(sample("return NextResponse.json({ ok: true }); const { body } = await readJsonAtMost(request, 4096);")).toBe(0);
  });
});
