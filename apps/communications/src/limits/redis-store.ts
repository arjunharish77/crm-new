import { createHash } from "node:crypto";
import Redis from "ioredis";
import type { LimitClass } from "./budget";
import { ACQUIRE_LUA, ADD_USAGE_LUA, SEED_LUA, TOP_UP_LUA, USAGE_LUA } from "./lua";
import {
  USAGE_WINDOW_MINUTES,
  type AcquireArgs,
  type AcquireReply,
  type AlertState,
  type LimiterStore,
  type MinuteCount,
  type PersistedQuota,
} from "./store";

// The production limiter store: Lua scripts on the comm Redis (never the CRM Redis). Keys are scoped
// by provider account and region, because SES quotas are per account and region:
//   <prefix>:<account>:<region>:meta | :usage | :bucket:auth | :bucket:shared | :quota | :alerts
// The client must fail fast (no offline queue, short command timeout) so a lost Redis is noticed
// within about a second and the limiter switches to its fail-closed / local-auth mode.

export type RedisLike = Pick<Redis, "evalsha" | "eval" | "hgetall" | "hset" | "get" | "set">;

type Script = Readonly<{ lua: string; sha: string; keys: number }>;

function script(lua: string, keys: number): Script {
  return Object.freeze({ lua, sha: createHash("sha1").update(lua).digest("hex"), keys });
}

const SCRIPTS = {
  acquire: script(ACQUIRE_LUA, 4),
  seed: script(SEED_LUA, 2),
  addUsage: script(ADD_USAGE_LUA, 2),
  topUp: script(TOP_UP_LUA, 2),
  usage: script(USAGE_LUA, 2),
};

/** A dedicated ioredis client for the limiter: fail fast, reconnect in the background. */
export function createLimiterRedis(url: string, connectionName: string): Redis {
  return new Redis(url, {
    lazyConnect: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 2_000,
    commandTimeout: 1_000,
    connectionName,
    retryStrategy: times => Math.min(250 * times, 2_000),
  });
}

function pairs(buckets: readonly MinuteCount[]): string[] {
  const out: string[] = [];
  for (const bucket of buckets) {
    if (!Number.isInteger(bucket.minute) || !Number.isInteger(bucket.count) || bucket.count <= 0) continue;
    out.push(String(bucket.minute), String(bucket.count));
  }
  return out;
}

export class RedisLimiterStore implements LimiterStore {
  private readonly keys: Readonly<Record<"meta" | "usage" | "auth" | "shared" | "quota" | "alerts", string>>;

  constructor(
    private readonly redis: RedisLike,
    options: { prefix: string; account: string; region: string },
  ) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(options.account) || !/^[a-z0-9-]{2,32}$/.test(options.region)) {
      throw new Error("LIMITER_SCOPE_INVALID");
    }
    const base = `${options.prefix}:${options.account}:${options.region}`;
    this.keys = Object.freeze({
      meta: `${base}:meta`,
      usage: `${base}:usage`,
      auth: `${base}:bucket:auth`,
      shared: `${base}:bucket:shared`,
      quota: `${base}:quota`,
      alerts: `${base}:alerts`,
    });
  }

  private async run(s: Script, keys: string[], args: Array<string | number>): Promise<string[]> {
    const argv = args.map(String);
    try {
      return (await this.redis.evalsha(s.sha, s.keys, ...keys, ...argv)) as string[];
    } catch (error) {
      if (!String((error as Error).message ?? "").includes("NOSCRIPT")) throw error;
      return (await this.redis.eval(s.lua, s.keys, ...keys, ...argv)) as string[];
    }
  }

  async acquire(args: AcquireArgs): Promise<AcquireReply> {
    const b = args.budget;
    const reply = await this.run(SCRIPTS.acquire, [this.keys.meta, this.keys.usage, this.keys.auth, this.keys.shared], [
      args.nowMs,
      args.cls,
      args.recipients,
      b.authRate,
      b.sharedRate,
      b.authCapacity,
      b.sharedCapacity,
      b.daily,
      b.nonAuthDailyCap,
      USAGE_WINDOW_MINUTES,
      Math.max(0, Math.floor(args.authPriorityHoldMs)),
    ]);
    switch (reply[0]) {
      case "GRANTED":
        return { status: "GRANTED", source: reply[1] as LimitClass, total: Number(reply[2]) };
      case "WAIT":
        return { status: "WAIT", waitMs: Number(reply[1]), total: Number(reply[2]) };
      case "QUOTA_EXHAUSTED":
        return { status: "QUOTA_EXHAUSTED", total: Number(reply[1]) };
      case "NO_CAPACITY":
        return { status: "NO_CAPACITY" };
      case "REBUILD_REQUIRED":
        return { status: "REBUILD_REQUIRED" };
      default:
        throw new Error("LIMITER_SCRIPT_REPLY_INVALID");
    }
  }

  async seed(nowMs: number, buckets: readonly MinuteCount[]) {
    const reply = await this.run(SCRIPTS.seed, [this.keys.meta, this.keys.usage], [nowMs, USAGE_WINDOW_MINUTES, ...pairs(buckets)]);
    return { status: reply[0] === "SEEDED" ? ("SEEDED" as const) : ("ALREADY" as const), total: Number(reply[1]) };
  }

  async addUsage(nowMs: number, buckets: readonly MinuteCount[]) {
    const reply = await this.run(SCRIPTS.addUsage, [this.keys.meta, this.keys.usage], [nowMs, USAGE_WINDOW_MINUTES, ...pairs(buckets)]);
    return reply[0] === "OK" ? Number(reply[1]) : null;
  }

  async topUp(nowMs: number, providerSent: number) {
    const sent = Math.max(0, Math.floor(providerSent));
    const reply = await this.run(SCRIPTS.topUp, [this.keys.meta, this.keys.usage], [nowMs, USAGE_WINDOW_MINUTES, sent]);
    return reply[0] === "OK" ? Number(reply[1]) : null;
  }

  async usage(nowMs: number) {
    const reply = await this.run(SCRIPTS.usage, [this.keys.meta, this.keys.usage], [nowMs, USAGE_WINDOW_MINUTES]);
    return reply[0] === "OK" ? Number(reply[1]) : null;
  }

  async readQuota(): Promise<PersistedQuota | null> {
    const row = await this.redis.hgetall(this.keys.quota);
    const maxSendRate = Number(row.maxSendRate);
    const max24HourSend = Number(row.max24HourSend);
    const readAt = Number(row.readAt);
    if (!(maxSendRate > 0) || !(max24HourSend > 0) || !(readAt > 0)) return null;
    return { maxSendRate, max24HourSend, readAt };
  }

  async writeQuota(quota: PersistedQuota): Promise<void> {
    await this.redis.hset(this.keys.quota, {
      maxSendRate: String(quota.maxSendRate),
      max24HourSend: String(quota.max24HourSend),
      readAt: String(quota.readAt),
    });
  }

  async readAlertState(): Promise<AlertState | null> {
    const text = await this.redis.get(this.keys.alerts);
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as AlertState) : null;
    } catch {
      return null;
    }
  }

  async writeAlertState(state: AlertState): Promise<void> {
    await this.redis.set(this.keys.alerts, JSON.stringify(state), "EX", 7 * 86_400);
  }
}
