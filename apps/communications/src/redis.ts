import Redis from "ioredis";
import type { CheckResult } from "./db";
import type { Logger } from "./log";

// The dedicated comm Redis (P1_PLAN E9): its own container, its own password, AOF, maxmemory with
// `noeviction`. Never the CRM Redis. WP-1 only proves connectivity and the eviction policy; the
// workload queues arrive in WP-6. No automatic reconnect loop: readiness reconnects on demand.

export function createCommRedis(options: { url: string; connectionName: string; log: Logger }): Redis {
  const client = new Redis(options.url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
    connectionName: options.connectionName,
    retryStrategy: () => null,
  });
  let lastLogged = 0;
  client.on("error", (error: NodeJS.ErrnoException) => {
    // ioredis messages can carry host:port but never the password; log the code only, at most
    // once a minute.
    if (Date.now() - lastLogged > 60_000) {
      lastLogged = Date.now();
      options.log.warn("redis_error", { code: error.code ?? "UNKNOWN" });
    }
  });
  return client;
}

/** Readiness: PING answers and, when required (production), the eviction policy is noeviction. */
export async function checkRedis(client: Redis, requireNoEviction: boolean): Promise<CheckResult> {
  try {
    if (["wait", "end", "close"].includes(client.status)) await client.connect();
    const pong = await client.ping();
    if (pong !== "PONG") return { ok: false, code: "REDIS_UNREACHABLE" };
    if (requireNoEviction) {
      const info = await client.info("memory");
      const policy = /^maxmemory_policy:(\S+)/m.exec(info)?.[1];
      if (policy !== "noeviction") return { ok: false, code: "REDIS_EVICTION_POLICY" };
    }
    return { ok: true };
  } catch {
    return { ok: false, code: "REDIS_UNREACHABLE" };
  }
}
