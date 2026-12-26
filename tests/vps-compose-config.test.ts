import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Phase B B2-2 (built 22 Dec 2026; OPS-7): log rotation and memory limits on every service, PostgreSQL
// tuned and kept out of swap, Redis capped with noeviction (BullMQ must never lose jobs). Text-level
// checks (no YAML dependency), as the phase B plan asked.
const compose = readFileSync("deploy/vps/docker-compose.yml", "utf8");
function serviceBlock(name: string) {
  const start = compose.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`service ${name} missing`);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  const endOfServices = rest.search(/\n[a-z]/);
  const ends = [next < 0 ? Infinity : next + 1, endOfServices < 0 ? Infinity : endOfServices].filter(Number.isFinite);
  return rest.slice(0, Math.min(...ends));
}
const LIMITED = ["postgres", "redis", "web", "worker", "ml-service", "voice-bot", "unnatividya-web", "unnatividya-crm-worker", "caddy", "backup", "migrate", "communications-sender", "communications-events", "communications-provisioner", "comm-redis"];

describe("VPS compose limits (OPS-7)", () => {
  it("defines one shared log-rotation anchor", () => {
    expect(compose).toMatch(/^x-logging: &default-logging\n  driver: json-file\n  options:\n    max-size: "10m"\n    max-file: "5"\n/m);
  });

  it.each(LIMITED)("%s has a memory limit and rotated logs", (name) => {
    const block = serviceBlock(name);
    expect(block).toMatch(/\n    mem_limit: \d+(\.\d+)?[mg]\n/);
    expect(block).toMatch(/\n    logging: \*default-logging\n/);
  });

  it("keeps PostgreSQL out of swap, last in line for the OOM killer, and tuned", () => {
    const pg = serviceBlock("postgres");
    expect(pg).toMatch(/memswap_limit: 5g/);
    expect(pg).toMatch(/oom_score_adj: -500/);
    for (const flag of ["shared_buffers=1536MB", "max_connections=150", "idle_in_transaction_session_timeout=", "log_parameter_max_length=0"]) expect(pg).toContain(flag);
  });

  it("gives Redis a noeviction memory cap", () => {
    expect(serviceBlock("redis")).toContain('"--maxmemory", "512mb", "--maxmemory-policy", "noeviction"');
  });

  it("sets the Node heap just under the web and worker limits, in their environment (not build args)", () => {
    for (const name of ["web", "worker"]) {
      const block = serviceBlock(name);
      const env = block.slice(block.indexOf("\n    environment:\n"));
      expect(env, name).toContain("      NODE_OPTIONS: --max-old-space-size=1536\n");
      const build = block.slice(block.indexOf("\n    build:\n"), block.indexOf("\n    restart:"));
      expect(build, name).not.toContain("NODE_OPTIONS");
    }
  });
});

describe("the address for AI apps (MCP, 26 Dec 2026)", () => {
  it("is given to the web service, at the API domain", () => {
    expect(serviceBlock("web")).toContain("      MCP_PUBLIC_URL: https://${API_DOMAIN}/mcp\n");
  });
});

describe("pinned images and baseline numbers (B2-2, 22 Dec 2026 baseline)", () => {
  it("pins every third-party image to the exact version running on 22 Dec", () => {
    expect(serviceBlock("postgres")).toContain("image: postgres:16.14-alpine");
    expect(serviceBlock("redis")).toContain("image: redis:7.4.9-alpine");
    expect(serviceBlock("comm-redis")).toContain("image: redis:7.4.9-alpine");
    expect(serviceBlock("caddy")).toContain("image: caddy:2.11.4-alpine");
    expect(compose).not.toMatch(/image: (postgres:16|redis:7|caddy:2)-alpine\n/);
  });
  it("gives the website and voice bot room above their measured use", () => {
    expect(serviceBlock("unnatividya-web")).toContain("mem_limit: 1536m");
    expect(serviceBlock("voice-bot")).toContain("mem_limit: 2g");
  });
});
