import { writeFileSync } from "node:fs";
import type { Logger } from "./log";

// Per-role heartbeat ("comm-sender" / "comm-events"). Each tick proves the event loop is running
// (liveness) and touches /tmp/<name>.heartbeat. The durable comm.service_heartbeat row arrives
// with the comm schema (WP-2) and is written through `sinks` by the role's loops (WP-6/WP-8).

export type Heartbeat = {
  name: string;
  lastBeatAt(): number;
  isFresh(now?: number): boolean;
  stop(): void;
};

export function startHeartbeat(options: {
  name: string;
  intervalMs?: number;
  file?: string | null;
  log: Logger;
  sinks?: Array<(name: string, at: Date) => void | Promise<void>>;
  now?: () => number;
}): Heartbeat {
  const intervalMs = options.intervalMs ?? 15_000;
  const now = options.now ?? Date.now;
  let last = now();
  let fileErrorLogged = false;
  const beat = () => {
    last = now();
    if (options.file) {
      try {
        writeFileSync(options.file, `${options.name} ${new Date(last).toISOString()}\n`);
      } catch (error) {
        if (!fileErrorLogged) options.log.warn("heartbeat_file_failed", { heartbeat: options.name, err: error });
        fileErrorLogged = true;
      }
    }
    for (const sink of options.sinks ?? []) {
      Promise.resolve()
        .then(() => sink(options.name, new Date(last)))
        .catch(error => options.log.warn("heartbeat_sink_failed", { heartbeat: options.name, err: error }));
    }
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  return {
    name: options.name,
    lastBeatAt: () => last,
    // Stale after three missed ticks: the loop is blocked or the timer stopped.
    isFresh: (at = now()) => at - last <= intervalMs * 3,
    stop: () => clearInterval(timer),
  };
}

/**
 * The durable comm.service_heartbeat row for one worker (migration 0172: comm_service may INSERT and
 * UPDATE only "seenAt", "queueAgesMs" and version; the trigger stamps "seenAt" and "dbRole").
 * `write` is throttled to one upsert per `minIntervalMs`; a failure is logged and never thrown, so a
 * database hiccup can't stop the loop that reports it. The CRM's health views read this row.
 */
export function createDbHeartbeat(options: {
  pool: { query(text: string, values?: unknown[]): Promise<unknown> };
  worker: string;
  version?: string | null;
  log: Logger;
  minIntervalMs?: number;
  now?: () => number;
}) {
  const minIntervalMs = options.minIntervalMs ?? 15_000;
  const now = options.now ?? Date.now;
  let lastWrite = Number.NEGATIVE_INFINITY;
  let pending: Promise<void> | null = null;
  return {
    /** Upserts the row unless one was written less than minIntervalMs ago (or a write is running). */
    write(queueAgesMs: Record<string, number> = {}): Promise<void> {
      const at = now();
      if (pending || at - lastWrite < minIntervalMs) return pending ?? Promise.resolve();
      lastWrite = at;
      pending = options.pool
        .query(
          `insert into comm.service_heartbeat (worker, "queueAgesMs", version) values ($1, $2::jsonb, $3)
           on conflict (worker) do update set "seenAt" = clock_timestamp(), "queueAgesMs" = excluded."queueAgesMs", version = excluded.version`,
          [options.worker, JSON.stringify(queueAgesMs), options.version ?? null],
        )
        .then(
          () => undefined,
          error => options.log.warn("heartbeat_db_write_failed", { heartbeat: options.worker, code: (error as { code?: string })?.code ?? "UNKNOWN" }),
        )
        .finally(() => {
          pending = null;
        });
      return pending;
    },
  };
}
