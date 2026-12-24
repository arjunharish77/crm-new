import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// Server code calls an address a workspace configured only through
// safeOutboundFetch (src/lib/server/safe-fetch.ts): SSRF guard, no redirects, timeout, size cap.
// The files below may still call fetch() directly -- the count and the reason are part of each
// entry. A new direct fetch( anywhere in server code, or one more in a listed file, fails here.
// Use safeOutboundFetch. Only a fixed vendor host or an env-configured internal service may be
// added here, with its reason.
const ROOTS = ["src/lib/server", "src/lib/repositories", "src/app/api"];

const ALLOWED: Record<string, { count: number; reason: string }> = {
  "src/lib/server/safe-fetch.ts": { count: 3, reason: "the helpers themselves (text, binary for call recordings and a stream for WhatsApp files: same guard, pinned agent, redirects refused or re-checked)" },
  "src/lib/server/voice-bot-knowledge.ts": { count: 1, reason: "public web pages: follows redirects on purpose, guard re-checked at every hop" },
  // Fixed vendor hosts (not configurable by a workspace).
  "src/lib/server/plivo.ts": { count: 2, reason: "api.plivo.com / media.plivo.com" },
  "src/lib/server/voice-bots.ts": { count: 1, reason: "api.plivo.com" },
  "src/lib/server/voice-bot-calls.ts": { count: 3, reason: "api.plivo.com" },
  "src/lib/server/voice-providers.ts": { count: 5, reason: "Google/Azure TTS (guarded), api.anthropic.com, api.groq.com" },
  "src/app/api/integrations/telephony/plivo/test/route.ts": { count: 1, reason: "api.plivo.com" },
  // Administrator-owned internal services, configured only by server env vars.
  "src/lib/server/ml-service-client.ts": { count: 1, reason: "ML_SERVICE_URL" },
  "src/lib/server/connector-health.ts": { count: 1, reason: "ML_SERVICE_URL health check" },
  "src/lib/server/voice-bot-service.ts": { count: 2, reason: "VOICE_BOT_SERVICE_URL" },
  "src/app/api/monitoring/route.ts": { count: 1, reason: "Sentry tunnel, only to the SENTRY_DSN_WEB host" },
  // Not a server call.
  "src/app/api/tracking/script/route.ts": { count: 1, reason: "text of the browser script this route serves" },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

function countFetchCalls(source: string) {
  const code = source.split("\n").filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join("\n");
  return (code.match(/(?<![\w.$])fetch\s*\(/g)?.length ?? 0) + (code.match(/\bglobalThis\.fetch\s*\(/g)?.length ?? 0);
}

describe("no bare fetch in server code (SEC-11)", () => {
  const root = process.cwd();
  const files = ROOTS.flatMap((dir) => sourceFiles(join(root, dir)));
  const name = (file: string) => relative(root, file).split(sep).join("/");
  const found = new Map(files.map((file) => [name(file), countFetchCalls(readFileSync(file, "utf8"))]));

  it("every direct fetch( is allow-listed, no more often than allowed", () => {
    const unexpected = [...found]
      .filter(([file, count]) => count > (ALLOWED[file]?.count ?? 0))
      .map(([file, count]) => `${file}: ${count} direct fetch call(s), allowed ${ALLOWED[file]?.count ?? 0} -- use safeOutboundFetch from src/lib/server/safe-fetch.ts`);
    expect(unexpected).toEqual([]);
  });

  it("the allow-list has no stale entries (lower a count when a call moves to safeOutboundFetch)", () => {
    const stale = Object.entries(ALLOWED)
      .filter(([file, entry]) => (found.get(file) ?? 0) < entry.count)
      .map(([file, entry]) => `${file}: allowed ${entry.count}, found ${found.get(file) ?? 0}`);
    expect(stale).toEqual([]);
  });

  it("no server code opens raw HTTP connections instead", () => {
    const raw = files.filter((file) => /from\s+["'](node:)?https?["']|require\(["'](node:)?https?["']\)/.test(readFileSync(file, "utf8"))).map(name);
    expect(raw).toEqual([]);
  });

  it("the SEC-11 call sites use safeOutboundFetch", () => {
    for (const file of [
    "src/lib/repositories/marketplace-postgres.ts",
    "src/lib/repositories/external-integrations-postgres.ts",
    "src/lib/server/telephony-transport.ts",
    "src/lib/server/marketplace-sync.ts",
    "src/lib/server/marketplace-events.ts",
    "src/lib/server/marketplace-diagnostics.ts",
    "src/lib/server/communications.ts",
    "src/lib/server/ai-assistant.ts",
  ]) {
      expect(readFileSync(join(root, file), "utf8"), file).toMatch(/safeOutboundFetch\(/);
    }
  });
});
