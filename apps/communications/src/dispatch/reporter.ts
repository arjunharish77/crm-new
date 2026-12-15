import type Redis from "ioredis";
import type { Logger } from "../log";
import { CrmOperationError, type AttemptStore, type CrmOperations, type OutcomeReportBody } from "./types";

// Outcome reporter (p1-2 Task P1-2.7). The result row in comm.attempt_result is written BEFORE the
// CRM is told; the CRM trusts that row, not the HTTP body. When the report fails with a retryable
// error it is kept in a pending set (comm Redis) and re-sent with backoff. Reports are idempotent at
// the CRM (a second report for the same attempt changes nothing), so re-sending is safe.
//
// Safety nets if the pending set itself is lost: (1) at start the reporter re-reports results
// recorded in the last few minutes (sweep); (2) the CRM's reconcileAttempts job (WP-5, p1-2 Task
// P1-2.6) applies recorded-but-unreported results by reading comm.attempt_result directly.
//
// The pending entries hold ids, outcome and codes only: never a recipient or content.

export type PendingEntry = Readonly<{ report: OutcomeReportBody; tries: number }>;

export interface PendingReportStore {
  add(entry: PendingEntry, dueAt: number): Promise<void>;
  due(now: number, limit: number): Promise<PendingEntry[]>;
  remove(entry: PendingEntry): Promise<void>;
  size(): Promise<number>;
}

export class MemoryPendingReports implements PendingReportStore {
  private items = new Map<string, { entry: PendingEntry; dueAt: number }>();

  private key(entry: PendingEntry) {
    return entry.report.attemptId;
  }

  async add(entry: PendingEntry, dueAt: number) {
    this.items.set(this.key(entry), { entry, dueAt });
  }

  async due(now: number, limit: number) {
    return [...this.items.values()]
      .filter(item => item.dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt)
      .slice(0, limit)
      .map(item => item.entry);
  }

  async remove(entry: PendingEntry) {
    this.items.delete(this.key(entry));
  }

  async size() {
    return this.items.size;
  }
}

/** Redis ZSET (member = JSON entry, score = due time) plus a hash attemptId → member for replacement. */
export class RedisPendingReports implements PendingReportStore {
  constructor(
    private readonly redis: Pick<Redis, "multi" | "hget" | "zrangebyscore" | "zcard">,
    private readonly key: string,
  ) {}

  async add(entry: PendingEntry, dueAt: number) {
    const member = JSON.stringify(entry);
    const previous = await this.redis.hget(`${this.key}:index`, entry.report.attemptId);
    const tx = this.redis.multi();
    if (previous) tx.zrem(this.key, previous);
    tx.zadd(this.key, dueAt, member).hset(`${this.key}:index`, entry.report.attemptId, member);
    await tx.exec();
  }

  async due(now: number, limit: number) {
    const members = await this.redis.zrangebyscore(this.key, 0, now, "LIMIT", 0, limit);
    const out: PendingEntry[] = [];
    for (const member of members) {
      try {
        out.push(JSON.parse(member) as PendingEntry);
      } catch {
        // ignore a malformed member; it is removed by the next add of the same attempt or by TTL ops
      }
    }
    return out;
  }

  async remove(entry: PendingEntry) {
    const member = JSON.stringify(entry);
    await this.redis.multi().zrem(this.key, member).hdel(`${this.key}:index`, entry.report.attemptId).exec();
  }

  async size() {
    return this.redis.zcard(this.key);
  }
}

export type OutcomeReporter = Readonly<{
  report(body: OutcomeReportBody): Promise<"REPORTED" | "QUEUED" | "DROPPED">;
  flush(limit?: number): Promise<number>;
  sweep(attempts: AttemptStore, since: Date, limit?: number): Promise<number>;
  start(intervalMs?: number): void;
  stop(): void;
}>;

export const MAX_REPORT_TRIES = 30;

export function reportBackoffMs(tries: number): number {
  return Math.min(300_000, 1_000 * 2 ** Math.min(tries, 9));
}

export function createOutcomeReporter(options: { crm: CrmOperations; pending: PendingReportStore; log: Logger; now?: () => number }): OutcomeReporter {
  const { crm, pending, log } = options;
  const now = options.now ?? (() => Date.now());
  let timer: NodeJS.Timeout | null = null;
  let flushing = false;

  const attempt = async (entry: PendingEntry): Promise<"REPORTED" | "QUEUED" | "DROPPED"> => {
    try {
      await crm.reportOutcome(entry.report);
      return "REPORTED";
    } catch (error) {
      const retryable = error instanceof CrmOperationError ? error.retryable : true;
      const code = error instanceof CrmOperationError ? error.code : "REPORT_FAILED";
      if (!retryable) {
        // e.g. CLAIM_SUPERSEDED: the CRM already moved on; its reconcile job owns the row now.
        log.warn("outcome_report_refused", { attemptId: entry.report.attemptId, code });
        return "DROPPED";
      }
      if (entry.tries + 1 >= MAX_REPORT_TRIES) {
        log.error("outcome_report_gave_up", { attemptId: entry.report.attemptId, code, note: "CRM reconcileAttempts applies the recorded result" });
        return "DROPPED";
      }
      try {
        await pending.add({ report: entry.report, tries: entry.tries + 1 }, now() + reportBackoffMs(entry.tries));
      } catch (storeError) {
        log.error("outcome_report_pending_failed", { attemptId: entry.report.attemptId, err: storeError, note: "CRM reconcileAttempts applies the recorded result" });
      }
      log.warn("outcome_report_deferred", { attemptId: entry.report.attemptId, code, tries: entry.tries + 1 });
      return "QUEUED";
    }
  };

  const flush = async (limit = 50): Promise<number> => {
    if (flushing) return 0;
    flushing = true;
    let done = 0;
    try {
      const entries = await pending.due(now(), limit);
      for (const entry of entries) {
        await pending.remove(entry);
        const result = await attempt(entry);
        if (result === "REPORTED") done += 1;
      }
    } catch (error) {
      log.warn("outcome_flush_failed", { err: error });
    } finally {
      flushing = false;
    }
    return done;
  };

  return Object.freeze({
    report: (body: OutcomeReportBody) => attempt({ report: body, tries: 0 }),
    flush,
    async sweep(attempts: AttemptStore, since: Date, limit = 200) {
      let count = 0;
      try {
        for (const report of await attempts.recentResults(since, limit)) {
          if ((await attempt({ report, tries: 0 })) === "REPORTED") count += 1;
        }
      } catch (error) {
        log.warn("outcome_sweep_failed", { err: error });
      }
      return count;
    },
    start(intervalMs = 5_000) {
      if (timer) return;
      timer = setInterval(() => void flush(), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  });
}
