import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { CheckResult } from "./db";
import type { Logger } from "./log";

// Health endpoints (p1-1 Task P1-1.2), one HTTP listener per container on PORT (default 8080),
// reachable only on the private Compose networks (no `ports:`):
//   GET /livez  -> 200 while the event loop is alive; never depends on the DB, Redis, SES or CRM.
//   GET /readyz -> 200 only when every required check of THIS role passes, else 503. The body has
//                  booleans per check plus stable codes for failures: never values or secrets.

export type ReadinessCheck = Readonly<{ name: string; run: () => Promise<CheckResult> | CheckResult }>;

export type ReadinessReport = Readonly<{
  ready: boolean;
  checks: Record<string, boolean>;
  codes: Record<string, string>;
}>;

const CHECK_TIMEOUT_MS = 3_000;

async function runCheck(check: ReadinessCheck, timeoutMs: number): Promise<CheckResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(check.run),
      new Promise<CheckResult>(resolve => {
        timer = setTimeout(() => resolve({ ok: false, code: "CHECK_TIMEOUT" }), timeoutMs);
      }),
    ]);
  } catch {
    return { ok: false, code: "CHECK_FAILED" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Runs all checks concurrently; concurrent probes share one evaluation. */
export function createReadiness(checks: readonly ReadinessCheck[], options: { timeoutMs?: number } = {}) {
  let pending: Promise<ReadinessReport> | null = null;
  const evaluate = async (): Promise<ReadinessReport> => {
    const results = await Promise.all(checks.map(check => runCheck(check, options.timeoutMs ?? CHECK_TIMEOUT_MS)));
    const report: { ready: boolean; checks: Record<string, boolean>; codes: Record<string, string> } = { ready: true, checks: {}, codes: {} };
    checks.forEach((check, index) => {
      const result = results[index];
      report.checks[check.name] = result.ok;
      if (!result.ok) {
        report.ready = false;
        report.codes[check.name] = result.code;
      }
    });
    return report;
  };
  return {
    evaluate(): Promise<ReadinessReport> {
      pending ??= evaluate().finally(() => {
        pending = null;
      });
      return pending;
    },
  };
}

export type HealthServer = { listen(): Promise<number>; close(): Promise<void>; server: Server };

export function createHealthServer(options: {
  port: number;
  host?: string;
  role: string;
  isLive: () => boolean;
  readiness: { evaluate(): Promise<ReadinessReport> };
  details: () => Record<string, unknown>;
  log: Logger;
}): HealthServer {
  const server = createServer((request, response) => {
    const send = (status: number, body: Record<string, unknown>) => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(request.method === "HEAD" ? undefined : JSON.stringify(body));
    };
    const path = (request.url ?? "/").split("?")[0];
    if (request.method !== "GET" && request.method !== "HEAD") return send(405, { error: "METHOD_NOT_ALLOWED" });
    if (path === "/livez") {
      const live = options.isLive();
      return send(live ? 200 : 503, { live, role: options.role });
    }
    if (path === "/readyz") {
      options.readiness
        .evaluate()
        .then(report => send(report.ready ? 200 : 503, { ...report, role: options.role, ...options.details() }))
        .catch(() => send(503, { ready: false, role: options.role, codes: { readiness: "CHECK_FAILED" } }));
      return;
    }
    send(404, { error: "NOT_FOUND" });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;
  return {
    server,
    listen: () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port, options.host ?? "0.0.0.0", () => {
          server.off("error", reject);
          const port = (server.address() as AddressInfo).port;
          options.log.info("health_listening", { port });
          resolve(port);
        });
      }),
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
