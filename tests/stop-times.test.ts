import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CLOSE_WAIT_MS, REQUEST_WAIT_MS } from "@/lib/server/web-shutdown";
import { WORKER_CLEANUP_WAIT_MS, WORKER_JOB_WAIT_MS } from "@/lib/server/worker-shutdown";

// OPS-07, BE-102 (January 2027 audit): Docker kills a container when its stop time is over (10 seconds unless
// docker-compose.yml says otherwise), so what the process waits for has to fit inside it.
const compose = readFileSync("deploy/vps/docker-compose.yml", "utf8");
const graceSeconds = (service: string) => {
  const block = compose.split(`\n  ${service}:\n`)[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0];
  return Number(block.match(/\n    stop_grace_period: (\d+)s\n/)?.[1]);
};

describe("the time a container gets to stop", () => {
  it("web: running requests, then closing the connections, with room to spare", () => {
    expect(graceSeconds("web")).toBe(30);
    expect(REQUEST_WAIT_MS).toBe(20_000);
    expect((REQUEST_WAIT_MS + CLOSE_WAIT_MS) / 1000).toBeLessThanOrEqual(graceSeconds("web") - 5);
  });

  it("worker: running jobs, then the clean-up, with room to spare", () => {
    expect(graceSeconds("worker")).toBe(120);
    expect(WORKER_JOB_WAIT_MS).toBe(100_000);
    expect((WORKER_JOB_WAIT_MS + WORKER_CLEANUP_WAIT_MS) / 1000).toBeLessThanOrEqual(graceSeconds("worker") - 5);
  });

  it("no script stops web or worker sooner", () => {
    for (const script of ["deploy.sh", "ops-check.sh", "rollback.sh"]) {
      const text = readFileSync(`deploy/vps/scripts/${script}`, "utf8").replace(/^\s*#.*$/gm, "");
      for (const [, seconds, service] of text.matchAll(/(?:stop|restart|up)\b[^\n|]*?(?:-t|--timeout)[ =](\d+)[^\n|]*?\b(web|worker)\b/g)) {
        expect(Number(seconds), `${script}: ${service}`).toBeGreaterThanOrEqual(graceSeconds(service));
      }
    }
  });

  // `.bin/tsx` passes a stop signal on and kills its child when that hasn't answered within 30 ms: a worker in
  // the middle of an export or a password hash was cut at once, whatever it wanted to wait for.
  it("nothing stands between Docker's stop signal and the worker", () => {
    const block = compose.split("\n  worker:\n")[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0];
    expect(block).toMatch(/\n    command: \["node", "--import", "\.\/node_modules\/tsx\/dist\/loader\.mjs", "scripts\/worker\.ts"\]\n/);
  });

  it("the worker really stops this way", () => {
    const worker = readFileSync("scripts/worker.ts", "utf8");
    expect(worker).toContain("stopWorkers({");
    expect(worker.match(/running\.watch\(/g)).toHaveLength(4);
  });
});
