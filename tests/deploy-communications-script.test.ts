import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Communications P1 WP-3 (p1-1 Task P1-1.7): deploy-communications.sh pulls/builds the comm image and
// recreates ONLY the communications containers, with health and readiness checks and a revert.
// Stub binaries only (no Docker); each docker call is logged with the COMM_VERSION .env held then.

type Options = {
  previous?: string | null;
  pullExit?: number;
  buildExit?: number;
  redisExit?: number;
  /** Exit of `up -d ... communications-*` while .env holds the NEW version (a revert to the previous one succeeds). */
  upExit?: number;
  /** Exit of the readiness probe per service (0 ready, 3 ready with allowed failures, 1 not ready). */
  ready?: { events?: number; sender?: number; provisioner?: number };
  services?: string[];
};

const vpsList: FakeVps[] = [];
afterEach(() => {
  for (const vps of vpsList.splice(0)) rmSync(vps.root, { recursive: true, force: true });
});

const ALL_SERVICES = ["postgres", "redis", "web", "worker", "ml-service", "voice-bot", "unnatividya-web", "caddy", "migrate", "comm-redis", "communications-sender", "communications-events", "communications-provisioner"];

function setup(opts: Options = {}) {
  const previous = opts.previous === undefined ? "sha-old" : opts.previous;
  const env = `POSTGRES_DB=crm\nCRM_VERSION=sha-crm\n${previous ? `COMM_VERSION=${previous}\n` : ""}`;
  const vps = fakeVps(["deploy/vps/scripts/deploy-communications.sh"], { ".env": env, "docker-compose.yml": "services: {}\n" });
  vpsList.push(vps);
  const envFile = join(vps.vps, ".env");
  const version = `$(grep '^COMM_VERSION=' "${envFile}" | tail -1 | cut -d= -f2-)`;
  vps.stub(
    "docker",
    `printf '%s\\n' "  version=${version}" >> "${vps.log}"
args="$*"
case "$args" in
  *"config --services"*) printf '%s\\n' ${(opts.services ?? ALL_SERVICES).join(" ")}; exit 0 ;;
  *" pull "*) exit ${opts.pullExit ?? 0} ;;
  *" build "*) exit ${opts.buildExit ?? 0} ;;
  *"up -d --no-deps --wait --wait-timeout 180 comm-redis"*) exit ${opts.redisExit ?? 0} ;;
  *"up -d --no-deps --wait --wait-timeout 180 communications-events communications-sender"*)
    if [ "${version}" = "sha-new" ]; then exit ${opts.upExit ?? 0}; fi; exit 0 ;;
  *"exec -T communications-events node -e"*) echo '{"ready":true}'; exit ${opts.ready?.events ?? 0} ;;
  *"exec -T communications-sender node -e"*) echo '{"ready":true}'; exit ${opts.ready?.sender ?? 0} ;;
  *"exec -T communications-provisioner node -e"*) echo '{"ready":true}'; exit ${opts.ready?.provisioner ?? 0} ;;
esac
exit 0`,
  );
  return vps;
}

const idx = (calls: string[], needle: string) => calls.findIndex(call => call.includes(needle));
const envVersion = (vps: FakeVps) => readFileSync(join(vps.vps, ".env"), "utf8").match(/^COMM_VERSION=(.*)$/m)?.[1];
const history = (vps: FakeVps) => (existsSync(join(vps.vps, ".deploy-history-comm")) ? readFileSync(join(vps.vps, ".deploy-history-comm"), "utf8") : "");
const UP_APP = "up -d --no-deps --wait --wait-timeout 180 communications-events communications-sender";
const UP_REDIS = "up -d --no-deps --wait --wait-timeout 180 comm-redis";
const FORBIDDEN = ["web", "worker", "postgres", "redis", "caddy", "voice-bot", "ml-service", "unnatividya-web", "unnatividya-crm-worker", "migrate", "backup"];

/** Every docker call is a comm-profile call and never names a non-communications service. */
function expectOnlyCommServices(calls: string[]) {
  const dockerCalls = calls.filter(call => call.startsWith("docker "));
  expect(dockerCalls.length).toBeGreaterThan(0);
  for (const call of dockerCalls) {
    expect(call).toContain("--profile comm");
    const words = call.split(/\s+/);
    for (const name of FORBIDDEN) expect(words, call).not.toContain(name);
    expect(call).not.toMatch(/ (down|rm|restart|run)( |$)/);
  }
}

describe("deploy-communications.sh", { timeout: 30_000 }, () => {
  it("pulls, ensures comm-redis, recreates the two containers, checks readiness, records history", () => {
    const vps = setup();
    const run = vps.run("deploy-communications.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    const pull = idx(calls, "pull communications-events communications-sender");
    expect(pull).toBeGreaterThan(idx(calls, "config --services"));
    expect(calls[pull + 1]).toBe("  version=sha-new");
    expect(idx(calls, UP_REDIS)).toBeGreaterThan(pull);
    expect(idx(calls, UP_APP)).toBeGreaterThan(idx(calls, UP_REDIS));
    expect(idx(calls, "exec -T communications-events node -e")).toBeGreaterThan(idx(calls, UP_APP));
    expect(idx(calls, "exec -T communications-sender node -e")).toBeGreaterThan(idx(calls, UP_APP));
    expect(idx(calls, " build ")).toBe(-1);
    expectOnlyCommServices(calls);
    expect(envVersion(vps)).toBe("sha-new");
    expect(readFileSync(join(vps.vps, ".env"), "utf8")).toContain("CRM_VERSION=sha-crm"); // the CRM version is untouched
    expect(history(vps)).toMatch(/ sha-new ready\n$/);
  });

  it("--build builds the communications target once instead of pulling", () => {
    const vps = setup();
    const run = vps.run("deploy-communications.sh", ["sha-new", "--build"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(idx(calls, "build communications-sender")).toBeGreaterThan(-1);
    expect(idx(calls, " pull ")).toBe(-1);
    expectOnlyCommServices(calls);
  });

  it("a failed pull or build changes nothing and puts the version back", () => {
    for (const [opts, args] of [[{ pullExit: 1 }, ["sha-new"]], [{ buildExit: 1 }, ["sha-new", "--build"]]] as const) {
      const vps = setup(opts);
      const run = vps.run("deploy-communications.sh", [...args]);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("nothing was changed");
      expect(idx(vps.calls(), " up -d ")).toBe(-1);
      expect(envVersion(vps)).toBe("sha-old");
    }
  });

  it("an unhealthy comm-redis stops before the communications containers are touched", () => {
    const vps = setup({ redisExit: 1 });
    const run = vps.run("deploy-communications.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("comm-redis isn't healthy");
    expect(idx(vps.calls(), UP_APP)).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("not live (/livez healthcheck) -> the previous version is started again", () => {
    const vps = setup({ upExit: 1 });
    const run = vps.run("deploy-communications.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    const calls = vps.calls();
    const ups = calls.map((call, i) => (call.includes(UP_APP) ? calls[i + 1] : null)).filter(Boolean);
    expect(ups).toEqual(["  version=sha-new", "  version=sha-old"]);
    expect(envVersion(vps)).toBe("sha-old");
    expect(history(vps)).toBe("");
    expectOnlyCommServices(calls);
  });

  it("not ready (/readyz) -> revert, naming the allowed list", () => {
    const vps = setup({ ready: { sender: 1 } });
    const run = vps.run("deploy-communications.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("communications-sender isn't ready");
    expect(run.stderr).toContain("Allowed to fail: none");
    expect(envVersion(vps)).toBe("sha-old");
    const calls = vps.calls();
    expect(calls.map((call, i) => (call.includes(UP_APP) ? calls[i + 1] : null)).filter(Boolean)).toEqual(["  version=sha-new", "  version=sha-old"]);
  });

  it("--allow-unready passes the list to the probe; allowed failures deploy as ready-with-allowed", () => {
    const vps = setup({ ready: { sender: 3 } });
    const run = vps.run("deploy-communications.sh", ["sha-new", "--allow-unready", "crm_ping"]);
    expect(run.status, run.stderr).toBe(0);
    // The probe's script spans several log lines; its last argument (the allowed list) ends the call.
    const calls = vps.calls();
    const start = idx(calls, "exec -T communications-sender node -e");
    const end = calls.findIndex((call, i) => i > start && call.startsWith("  version="));
    expect(calls.slice(start, end).at(-1)?.trim().endsWith("crm_ping")).toBe(true);
    expect(history(vps)).toMatch(/ sha-new ready-with-allowed\n$/);
  });

  it("first deploy that fails: the containers are stopped (fail closed) and COMM_VERSION is removed again", () => {
    const vps = setup({ previous: null, ready: { events: 1 } });
    const run = vps.run("deploy-communications.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    const calls = vps.calls();
    expect(idx(calls, "stop communications-events communications-sender")).toBeGreaterThan(idx(calls, UP_APP));
    expect(envVersion(vps)).toBeUndefined();
    expectOnlyCommServices(calls);
  });

  it("refuses an old checkout whose compose file lacks the services, before changing anything", () => {
    const vps = setup({ services: ["web", "worker", "postgres"] });
    const run = vps.run("deploy-communications.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("has no 'comm-redis' service");
    expect(idx(vps.calls(), " pull ")).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("rejects bad arguments with exit 2", () => {
    const vps = setup();
    expect(vps.run("deploy-communications.sh", []).status).toBe(2);
    expect(vps.run("deploy-communications.sh", ["sha new;rm"]).status).toBe(2);
    expect(vps.run("deploy-communications.sh", ["sha-new", "--allow-unready"]).status).toBe(2);
    expect(vps.run("deploy-communications.sh", ["sha-new", "--allow-unready", "a b"]).status).toBe(2);
    expect(vps.run("deploy-communications.sh", ["sha-new", "--force"]).status).toBe(2);
    expect(vps.calls().filter(call => call.startsWith("docker "))).toEqual([]);
  });

  it("by default (P1) the provisioner is never pulled, started, stopped or checked", () => {
    for (const opts of [{}, { upExit: 1 }, { previous: null, ready: { events: 1 } }] as Options[]) {
      const vps = setup(opts);
      vps.run("deploy-communications.sh", ["sha-new"]);
      for (const call of vps.calls()) expect(call).not.toContain("communications-provisioner");
    }
  });

  it("--with-provisioner adds it to the pull, the recreate, the readiness checks and the history", () => {
    const vps = setup();
    const run = vps.run("deploy-communications.sh", ["sha-new", "--with-provisioner"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    const all = "communications-events communications-sender communications-provisioner";
    expect(idx(calls, `pull ${all}`)).toBeGreaterThan(-1);
    const up = idx(calls, `up -d --no-deps --wait --wait-timeout 180 ${all}`);
    expect(up).toBeGreaterThan(idx(calls, UP_REDIS));
    expect(idx(calls, "exec -T communications-provisioner node -e")).toBeGreaterThan(up);
    expectOnlyCommServices(calls);
    expect(history(vps)).toMatch(/ sha-new ready\n$/);
  });

  it("--with-provisioner: a provisioner that isn't ready reverts all three; a first deploy stops all three", () => {
    const vps = setup({ ready: { provisioner: 1 } });
    const run = vps.run("deploy-communications.sh", ["sha-new", "--with-provisioner"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("communications-provisioner isn't ready");
    const calls = vps.calls();
    const all = "up -d --no-deps --wait --wait-timeout 180 communications-events communications-sender communications-provisioner";
    expect(calls.map((call, i) => (call.includes(all) ? calls[i + 1] : null)).filter(Boolean)).toEqual(["  version=sha-new", "  version=sha-old"]);
    expect(envVersion(vps)).toBe("sha-old");

    const first = setup({ previous: null, ready: { provisioner: 1 } });
    expect(first.run("deploy-communications.sh", ["sha-new", "--with-provisioner"]).status).toBe(1);
    expect(idx(first.calls(), "stop communications-events communications-sender communications-provisioner")).toBeGreaterThan(-1);
  });

  it("--with-provisioner refuses an old checkout whose compose file has no provisioner, before changing anything", () => {
    const vps = setup({ services: ALL_SERVICES.filter(name => name !== "communications-provisioner") });
    const run = vps.run("deploy-communications.sh", ["sha-new", "--with-provisioner"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("has no 'communications-provisioner' service");
    expect(idx(vps.calls(), " pull ")).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
    // Without the flag the same checkout still deploys P1 as before.
    const p1 = setup({ services: ALL_SERVICES.filter(name => name !== "communications-provisioner") });
    expect(p1.run("deploy-communications.sh", ["sha-new"]).status).toBe(0);
  });

  it("the script text names no service outside the comm profile", () => {
    const text = readFileSync("deploy/vps/scripts/deploy-communications.sh", "utf8");
    const code = text.split("\n").filter(line => !line.trim().startsWith("#")).join("\n");
    for (const name of ["web", "worker", "caddy", "voice-bot", "ml-service", "unnatividya"]) expect(code).not.toMatch(new RegExp(`(^|[\\s"'])${name}([\\s"']|$)`));
  });
});

describe("deploy-communications.sh readiness probe (the node script run inside the container)", () => {
  const script = readFileSync("deploy/vps/scripts/deploy-communications.sh", "utf8").match(/READY_JS='([\s\S]*?)'\n/)![1];

  async function probe(body: object, allow: string) {
    const server = createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const result = await new Promise<ReturnType<typeof spawnSync>>(resolve => {
      // spawnSync would block the server's event loop; run it on the next tick through a child process.
      const child = require("node:child_process").spawn(process.execPath, ["-e", script.replace("http://127.0.0.1:8080", `http://127.0.0.1:${port}`), allow], { encoding: "utf8" });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += String(chunk); });
      child.on("close", (status: number) => resolve({ status, stdout } as any));
    });
    server.close();
    return result;
  }

  it("exit 0 ready, 3 when only allowed checks fail, 1 otherwise; prints checks and codes only", async () => {
    expect((await probe({ ready: true, checks: { db: true }, codes: {} }, "")).status).toBe(0);
    const allowed = await probe({ ready: false, checks: { crm_ping: false }, codes: { crm_ping: "CRM_NOT_FOUND" } }, "crm_ping");
    expect(allowed.status).toBe(3);
    expect(String(allowed.stdout)).toContain("CRM_NOT_FOUND");
    expect((await probe({ ready: false, checks: { crm_ping: false, db: false }, codes: { crm_ping: "CRM_NOT_FOUND", db: "DB_UNREACHABLE" } }, "crm_ping")).status).toBe(1);
    expect((await probe({ ready: false, codes: { crm_ping: "CRM_NOT_FOUND" } }, "")).status).toBe(1);
  });
});
