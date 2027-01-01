import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { closeLiveStreams } from "@/lib/server/live-streams";
import { redactForLog } from "@/lib/log-redaction";

// BE-102 (January 2027 audit): how the web process stops. On SIGTERM Next (start-server.js, 16.4.6) stops taking
// connections, waits for the running requests and their after() work, and then calls process.exit. Until this
// existed, the CRM ended its database pool and the process at the same moment, so a running request failed.
//
// Now: close the live streams (they never end by themselves), wait for Next to say that it is done, end the
// database pool, exit. Next gives no other sign than its process.exit call, so that call is what we wait for.
// A request still running after REQUEST_WAIT_MS is cut. Both waits together fit inside web's
// `stop_grace_period` in deploy/vps/docker-compose.yml (tests/stop-times.test.ts).
export const REQUEST_WAIT_MS = 20_000;
export const CLOSE_WAIT_MS = 5_000;
const IDLE_CHECK_MS = 250;

type HttpServer = Pick<import("node:http").Server, "closeIdleConnections">;

/** Next doesn't hand out its HTTP server; Node names it with every request. */
export function trackHttpServer() {
  let server: HttpServer | undefined;
  const remember = (message: unknown) => {
    server = (message as { server?: HttpServer }).server;
    unsubscribe("http.server.request.start", remember);
  };
  subscribe("http.server.request.start", remember);
  return {
    // A browser's or Caddy's kept-open connection with no request on it would hold the stop for 5 seconds
    // more, and could bring new requests to a process that is stopping.
    closeIdleConnections: () => server?.closeIdleConnections(),
  };
}

export function createWebShutdown(options: {
  endConnections: () => Promise<void>;
  closeIdleConnections: () => void;
  proc?: Pick<NodeJS.Process, "exit">;
  waitMs?: number;
  closeWaitMs?: number;
  log?: (line: string) => void;
}) {
  const { endConnections, closeIdleConnections, proc = process, waitMs = REQUEST_WAIT_MS, closeWaitMs = CLOSE_WAIT_MS, log = (line) => console.log(line) } = options;
  let stopping = false;

  return (signal: string) => {
    if (stopping) return;
    stopping = true;
    const exit = proc.exit.bind(proc);
    let finishing = false;

    const finish = async () => {
      if (finishing) return;
      finishing = true;
      clearInterval(idleCheck);
      clearTimeout(limit);
      const closed = endConnections().catch((error) => console.error("[web] Error while closing the database connections:", redactForLog(error)));
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, closeWaitMs))]);
      exit(0);
    };

    proc.exit = (() => void finish()) as unknown as typeof proc.exit;
    const streams = closeLiveStreams();
    log(`[web] Received ${signal}: closed ${streams} live streams, waiting for running requests`);
    const idleCheck = setInterval(closeIdleConnections, IDLE_CHECK_MS);
    const limit = setTimeout(() => {
      log(`[web] Requests were still running after ${waitMs / 1000} seconds; stopping anyway`);
      void finish();
    }, waitMs);
  };
}
