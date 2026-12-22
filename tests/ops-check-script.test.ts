import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Phase B B3-2 (built 22 Dec 2026; OPS-3): the 5-minute host check. docker, df, curl and timedatectl
// are stubs; MemAvailable is read from a temp file (OPS_MEMINFO_FILE).
const SCRIPT = "deploy/vps/scripts/ops-check.sh";
const ENV = "POSTGRES_DB=crm\nPOSTGRES_USER=crm_admin\nPOSTGRES_ADMIN_USER=crm_admin\n";
const HB = "https://uptime.example/hb/abc";
const ALL = ["postgres", "redis", "web", "worker", "caddy", "communications-sender", "communications-events", "communications-provisioner", "comm-redis"];

type Opts = { health?: Record<string, string>; state?: Record<string, string>; diskPct?: number; db?: string; redis?: string; metricsExit?: number; metricsOut?: string; ntp?: string; memMb?: number; ready?: Record<string, string> };

function setup(opts: Opts = {}) {
  const vps = fakeVps([SCRIPT], { ".env": ENV });
  const ps = ALL.map((svc) => `${svc} ${opts.state?.[svc] ?? "running"} ${opts.health?.[svc] ?? "healthy"}`).join("\\n");
  vps.stub("docker", `
args="$*"
case "$args" in
  *"info -f"*) echo "/var/lib/docker" ;;
  *" ps -a --format"*) printf '${ps}\\n' ;;
  *"exec -T postgres psql"*) echo "${opts.db ?? "12 150 0"}" ;;
  *"exec -T redis"*) printf '${opts.redis ?? "used_memory:1000\\nmaxmemory:0\\n"}' ;;
  *"exec -T worker"*) printf '${opts.metricsOut ?? ""}'; exit ${opts.metricsExit ?? 0} ;;
  *"exec -T communications-sender"*) printf '%s' "${opts.ready?.["communications-sender"] ?? "ready 0 "}" ;;
  *"exec -T communications-events"*) printf '%s' "${opts.ready?.["communications-events"] ?? "ready 0 "}" ;;
  *"exec -T communications-provisioner"*) printf '%s' "${opts.ready?.["communications-provisioner"] ?? "ready 0 "}" ;;
  *" restart "*) exit 0 ;;
esac
exit 0`);
  vps.stub("df", `echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "/dev/vda1 200000000 1000 99000000 ${opts.diskPct ?? 40}% /"`);
  vps.stub("curl");
  vps.stub("timedatectl", `echo "${opts.ntp ?? "yes"}"`);
  const meminfo = join(vps.root, "meminfo");
  writeFileSync(meminfo, `MemTotal: 16000000 kB\nMemAvailable: ${(opts.memMb ?? 4000) * 1024} kB\n`);
  return { vps, run: () => vps.run("ops-check.sh", [], { OPS_HEARTBEAT_URL: HB, OPS_MEMINFO_FILE: meminfo }) };
}
const curlCalls = (vps: FakeVps) => vps.calls().filter((line) => line.startsWith("curl "));

describe("ops-check.sh (B3-2)", { timeout: 60_000 }, () => {
  it("all healthy: exactly one heartbeat, to the URL without /fail", () => {
    const { vps, run } = setup();
    expect(run().status).toBe(0);
    const calls = curlCalls(vps);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(HB);
    expect(calls[0]).not.toContain("/fail");
  });

  it("disk at 91%: a /fail heartbeat whose body names the mount", () => {
    const { vps, run } = setup({ diskPct: 91 });
    run();
    const [call] = curlCalls(vps);
    expect(call).toContain(`${HB}/fail`);
    expect(call).toContain("disk:/:91%");
  });

  it("memory, connections, long transactions, Redis, clock and app metrics each become a reason", () => {
    const { vps, run } = setup({ memMb: 500, db: "130 150 2", redis: "used_memory:900\\nmaxmemory:1000\\n", ntp: "no", metricsExit: 1, metricsOut: "queue:operational:waiting>500\\nworker:stale\\n" });
    run();
    const [call] = curlCalls(vps);
    for (const reason of ["memory:available<750MB(500MB)", "db:connections:86%", "db:long-transactions:2", "redis:memory:90%", "clock:not-synchronised", "queue:operational:waiting>500", "worker:stale"]) {
      expect(call).toContain(reason);
    }
  });

  it("Communications readiness: a paused sender and paused workspaces are reported (review fix, finding 2)", () => {
    const { vps, run } = setup({ ready: { "communications-sender": "not-ready 2 tenant_sender=SES_ACCESS_DENIED", "communications-events": "unreachable 0" } });
    run();
    const [call] = curlCalls(vps);
    expect(call).toContain("comm:communications-sender:not-ready:tenant_sender=SES_ACCESS_DENIED");
    expect(call).toContain("comm:communications-sender:workspaces-paused:2");
    expect(call).toContain("comm:communications-events:readyz-unreachable");
    expect(call).not.toContain("communications-provisioner");
  });

  it("a stopped or missing container is reported", () => {
    const { vps, run } = setup({ state: { caddy: "exited" } });
    run();
    expect(curlCalls(vps)[0]).toContain("container:caddy:exited");
  });

  it("worker unhealthy on 3 consecutive runs: restarted once, on the 3rd run; postgres is never restarted", () => {
    const { vps, run } = setup({ health: { worker: "unhealthy", postgres: "unhealthy" } });
    run(); run();
    expect(vps.calls().some((line) => line.includes(" restart "))).toBe(false);
    run();
    const restarts = vps.calls().filter((line) => line.includes(" restart "));
    expect(restarts).toHaveLength(1);
    expect(restarts[0]).toMatch(/ restart worker$/);
    expect(curlCalls(vps).at(-1)).toContain("restarted:worker");
    expect(readFileSync(join(vps.vps, "backups/.ops-state"), "utf8")).toContain("worker 0");
  });

  it("a healthy check in between resets the count", () => {
    const first = setup({ health: { web: "unhealthy" } });
    first.run(); first.run();
    expect(readFileSync(join(first.vps.vps, "backups/.ops-state"), "utf8")).toContain("web 2");
  });

  it("without OPS_HEARTBEAT_URL it refuses with exit 2 and sends nothing", () => {
    const { vps } = setup();
    const result = vps.run("ops-check.sh", [], {});
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).toContain("OPS_HEARTBEAT_URL is required");
    expect(curlCalls(vps)).toHaveLength(0);
  });

  it("never mounts the Docker socket or restarts anything but web and worker", () => {
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).not.toContain("docker.sock");
    expect(script.match(/dc restart (\w+)/g)).toEqual(["dc restart web", "dc restart worker"]);
  });

  it("never reads the terminal: a run started by hand behaves like cron (22 Dec 2026 fix)", () => {
    // By hand, `timeout` puts each container command in the background and `docker compose exec`
    // keeps stdin open, so reading the terminal froze every step until its 60-second limit. Here the
    // script gets typed text on stdin; no container command may see it (the Redis check pipes its own).
    const { vps } = setup();
    vps.stub("docker", `
if read -t 1 first; then printf 'STDIN:%s\\n' "\${first%% *}" >> "${vps.log}"; fi
case "$*" in *" ps -a --format"*) printf '%s\\n' ${ALL.map((svc) => `"${svc} running healthy"`).join(" ")} ;; *"exec -T postgres psql"*) echo "12 150 0" ;; *"exec -T communications-"*) printf 'ready 0 ' ;; esac
exit 0`);
    const meminfo = join(vps.root, "meminfo");
    writeFileSync(meminfo, "MemTotal: 16000000 kB\nMemAvailable: 4096000 kB\n");
    const result = spawnSync("/bin/bash", [join(vps.vps, "scripts", "ops-check.sh")], {
      env: { PATH: `${vps.bin}:/usr/bin:/bin`, HOME: vps.root, OPS_HEARTBEAT_URL: HB, OPS_MEMINFO_FILE: meminfo } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8", input: "typed at the terminal\nmore typing\n",
    });
    expect(result.status).toBe(0);
    const seen = vps.calls().filter((line) => line.startsWith("STDIN:"));
    expect(seen.every((line) => line === "STDIN:AUTH")).toBe(true);
    expect(readFileSync(SCRIPT, "utf8")).toContain("exec </dev/null");
  });
});
