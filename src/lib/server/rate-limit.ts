import Redis from "ioredis";
import { alertAbuseThresholdCrossed, type RateLimitSubject } from "@/lib/server/abuse-alerts";
import { clientIpFromHeaders, connectionOf } from "@/lib/server/client-ip";
import { activityCounters, summariseActivity } from "@/lib/server/request-activity";

let client: Redis | null | undefined;

function redisConnection() {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return null;
  const parsed = new URL(redisUrl);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: parsed.pathname && parsed.pathname !== "/" ? Number(parsed.pathname.slice(1)) : undefined,
    tls: parsed.protocol === "rediss:" ? {} : undefined,
  };
}

function getClient(): Redis | null {
  if (client !== undefined) return client;
  const connection = redisConnection();
  if (!connection) {
    client = null;
    return client;
  }
  client = new Redis({ ...connection, lazyConnect: true, maxRetriesPerRequest: 1 });
  client.on("error", () => {
    // Swallowed intentionally: when Redis is unavailable the limiter falls back to an
    // in-process counter (see memoryFallback below) instead of failing the request.
  });
  return client;
}

export interface RateLimitOptions {
  /** Unique key for the thing being limited, e.g. `login:<ip>` or `form-submit:<formId>:<ip>`. */
  key: string;
  /** Max allowed requests within the window. */
  limit: number;
  /** Window size in seconds. */
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** Seconds until the window resets, for a Retry-After header. */
  resetSeconds: number;
}

// Round-2 plan S9: when Redis is configured but unreachable, limits used to be skipped
// entirely, so sign-in, two-factor and reset attempts became unlimited during an outage. They now
// fall back to a per-process fixed-window counter: looser than the shared one (each server process
// counts on its own) but never "unlimited" and never "locked out".
const memoryWindows = new Map<string, { count: number; limit: number; resetAt: number }>();

// The map never holds more than this (ATK-04). When it is full of counters that still run, the tenth that is furthest
// from its limit makes room. Refusing new keys instead would lock everyone out, and letting them through uncounted
// would end the limits: this way a flood of ever new keys (one request each) pushes out its own counters, while one
// that is being tried again and again, like the sign-in of one account, stays. A dropped counter starts at 0 again.
const MOST_MEMORY_WINDOWS = 10_000;

function makeRoomInMemory(now: number) {
  for (const [key, entry] of memoryWindows) if (entry.resetAt <= now) memoryWindows.delete(key);
  if (memoryWindows.size < MOST_MEMORY_WINDOWS) return;
  const used = ({ count, limit }: { count: number; limit: number }) => count / Math.max(1, limit);
  const leastUsed = [...memoryWindows].sort(([, a], [, b]) => used(a) - used(b));
  for (const [key] of leastUsed.slice(0, MOST_MEMORY_WINDOWS / 10)) memoryWindows.delete(key);
}

function memoryFallback(key: string, limit: number, windowSeconds: number, increment: boolean): RateLimitResult {
  const now = Date.now();
  let entry = memoryWindows.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, limit, resetAt: now + windowSeconds * 1000 };
    if (increment) {
      if (!memoryWindows.has(key) && memoryWindows.size >= MOST_MEMORY_WINDOWS) makeRoomInMemory(now);
      memoryWindows.set(key, entry);
    }
  }
  if (increment) entry.count += 1;
  const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  const allowed = increment ? entry.count <= limit : entry.count < limit;
  return { allowed, remaining: Math.max(0, limit - entry.count), resetSeconds };
}

/** Test hook: how many in-process fallback counters there are. */
export function rateLimitMemorySizeForTests() {
  return memoryWindows.size;
}

/** Test hook: clears the in-process fallback counters. */
export function resetRateLimitMemoryForTests() {
  memoryWindows.clear();
}

/**
 * Fixed-window counter backed by Redis (already required for BullMQ, so no new
 * infra dependency). With REDIS_URL unset (local development) nothing is limited; if Redis is
 * set but unreachable, an in-process counter takes over (S9).
 */
export async function checkRateLimit({ key, limit, windowSeconds }: RateLimitOptions): Promise<RateLimitResult> {
  const redis = getClient();
  if (!redis) {
    return { allowed: true, remaining: limit, resetSeconds: windowSeconds };
  }

  const redisKey = `ratelimit:${key}`;
  try {
    // F29 fix (WP11): INCR and EXPIRE were previously two separate round trips -- if the
    // process crashed (or Redis failed over) between them, a key created by that INCR would be
    // left with NO expiry at all, permanently pinning that counter above its limit (or, if the
    // count happened to reset via some other path, silently losing the window semantics
    // entirely). A single MULTI/EXEC makes both changes atomic from Redis's perspective, and
    // `EXPIRE ... NX` (only set the TTL if the key doesn't already have one) means this is safe
    // to run on every call, not just when `count === 1` -- so even a key that somehow ended up
    // without a TTL from a prior failure gets one fixed on the very next increment.
    const results = await redis.multi().incr(redisKey).expire(redisKey, windowSeconds, "NX").ttl(redisKey).exec();
    if (!results) throw new Error("Redis MULTI returned null (connection likely in a bad state)");
    const [[incrError, count], , [ttlError, ttl]] = results as [
      [Error | null, number],
      [Error | null, number],
      [Error | null, number],
    ];
    if (incrError) throw incrError;
    if (ttlError) throw ttlError;
    const resetSeconds = ttl > 0 ? ttl : windowSeconds;
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      resetSeconds,
    };
  } catch {
    return memoryFallback(redisKey, limit, windowSeconds, true);
  }
}

/**
 * Read-only counterpart to checkRateLimit -- reports the current count without incrementing.
 * Needed for account-lockout semantics specifically: a login attempt should be REJECTED before
 * ever touching the password (so a locked-out attacker can't keep probing), then the counter
 * only INCREMENTS on an actual failed password check (a successful login shouldn't count
 * against the lockout budget). checkRateLimit's own INCR-on-every-call semantics can't express
 * "check without counting," so this is a distinct function, not a flag on the existing one.
 */
export async function peekRateLimit({ key, limit, windowSeconds }: RateLimitOptions): Promise<RateLimitResult> {
  const redis = getClient();
  if (!redis) {
    return { allowed: true, remaining: limit, resetSeconds: windowSeconds };
  }
  const redisKey = `ratelimit:${key}`;
  try {
    const [countRaw, ttl] = await Promise.all([redis.get(redisKey), redis.ttl(redisKey)]);
    const count = Number(countRaw ?? 0);
    const resetSeconds = ttl > 0 ? ttl : windowSeconds;
    return { allowed: count < limit, remaining: Math.max(0, limit - count), resetSeconds };
  } catch {
    return memoryFallback(redisKey, limit, windowSeconds, false);
  }
}

/** Starts a count again, for one that is meant to hold wrong tries only and is counted before the try is checked. */
export async function clearRateLimit(key: string): Promise<void> {
  const redisKey = `ratelimit:${key}`;
  memoryWindows.delete(redisKey);
  await getClient()?.del(redisKey).catch(() => undefined);
}

/**
 * Takes one try back out of a count that is meant to hold wrong ones only: the try was counted before it was checked
 * (so that many at once can't all slip through), and it was right, or was never checked. A count that comes to nothing
 * is removed, so the next wrong try starts a window of its own.
 */
export async function giveBackRateLimit(key: string): Promise<void> {
  const redisKey = `ratelimit:${key}`;
  const inMemory = memoryWindows.get(redisKey);
  if (inMemory && (inMemory.count -= 1) <= 0) memoryWindows.delete(redisKey);
  // One step in Redis, and never below zero or on a count that has run out meanwhile.
  await getClient()?.eval(
    `local n = tonumber(redis.call("get", KEYS[1]) or "0") if n <= 1 then return redis.call("del", KEYS[1]) end return redis.call("decr", KEYS[1])`,
    1, redisKey,
  ).catch(() => undefined);
}

// What entry-flood.ts keeps: how many there were in the last minutes, and a mark that ends by itself. Nothing is refused
// here. Without Redis, or when it can't be reached, they answer null: nobody knows, and the caller goes on without.

/** Counts one and says how many there were in the last `minutes`, counted by the minute. Each key is gone a minute later. */
export async function countInLastMinutes(key: string, minutes: number): Promise<number | null> {
  const redis = getClient();
  if (!redis) return null;
  const now = Math.floor(Date.now() / 60_000), at = (minute: number) => `minute-count:${key}:${minute}`;
  try {
    const done = await redis.multi().incr(at(now)).expire(at(now), (minutes + 1) * 60).mget(...Array.from({ length: minutes }, (_, back) => at(now - back))).exec();
    const counts = done?.[2]?.[1];
    return Array.isArray(counts) ? counts.reduce<number>((sum, count) => sum + Number(count ?? 0), 0) : null;
  } catch {
    return null;
  }
}

/** Sets a mark for this long, from now on. True when it wasn't there. */
export async function setMark(key: string, seconds: number): Promise<boolean | null> {
  try {
    const redis = getClient();
    if (!redis) return null;
    if (await redis.set(`mark:${key}`, "1", "EX", seconds, "NX")) return true;
    await redis.expire(`mark:${key}`, seconds);
    return false;
  } catch {
    return null;
  }
}

export async function hasMark(key: string): Promise<boolean | null> {
  try {
    const redis = getClient();
    return redis ? (await redis.exists(`mark:${key}`)) > 0 : null;
  } catch {
    return null;
  }
}

/** Client IP behind Caddy (see client-ip.ts); "unknown" when there is none. */
export function clientIpFromRequest(request: Request): string {
  return clientIpFromHeaders(request.headers) ?? "unknown";
}

/**
 * What a limit per address counts by (AUTH-20, audit of January 2027): the address, and for IPv6 the whole /64 of a
 * home or office, which would otherwise give one person more addresses than any limit can hold.
 */
export function connectionFromRequest(request: Request): string {
  return connectionOf(clientIpFromRequest(request));
}

// Thrown by the various *RateLimit* helpers below so a single choke point (serverError, see
// http.ts) can map it to a real 429 + Retry-After across the whole app, without every one of
// this codebase's ~340 route handlers needing an individual `error.message === "RATE_LIMITED"`
// check added to its own catch block.
export class RateLimitExceededError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super("RATE_LIMITED");
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// 26 Dec 2026: production keeps no list of single requests, so an alert could not say what a person's
// requests were. From this many in a minute on, each one adds to a short-lived count of its screen
// and address (request-activity.ts), which the alert reads. Ordinary use never gets this far.
const BUSY_FROM = 300;
const busyKey = (userId: string) => `ratelimit-busy:${userId}`;

async function countBusyActivity(userId: string, request: Request, expireSeconds: number) {
  try {
    const redis = getClient();
    const counters = activityCounters(request);
    if (!redis || !counters.length) return;
    const key = busyKey(userId);
    const batch = redis.multi();
    for (const counter of counters) batch.hincrby(key, counter, 1);
    await batch.expire(key, expireSeconds, "NX").exec();
  } catch {
    // Only a hint for the alert: never fails or changes the request.
  }
}

async function readBusyActivity(userId: string) {
  try {
    return summariseActivity(await getClient()?.hgetall(busyKey(userId)));
  } catch {
    return null;
  }
}

// "Abuse alerting": a rate limit merely blocking the offending request is silent by design
// (checkRateLimit itself has no side effects beyond the counter) -- this is the separate,
// explicit opt-in a caller makes when a REPEATED pattern of hits, not a single one, should
// actually notify someone. Tracked as its own Redis counter (independent of the rate-limit
// counter itself, which resets every window) so "5 violations in the last 10 minutes" survives
// across several separate rate-limit windows. Fires at most once per 10-minute window (the
// violation counter's own TTL) -- an ongoing hammering doesn't re-notify on every single hit.
async function recordRateLimitViolation(tenantId: string | null, category: string, detail: string, subject?: RateLimitSubject) {
  if (!tenantId) return;
  const redis = getClient();
  if (!redis) return;
  const key = `ratelimit-violations:${tenantId}:${category}`;
  try {
    // F29 fix (WP11): same atomic INCR+EXPIRE-NX fix as checkRateLimit above -- see its comment
    // for why the previous separate-round-trips version could leave this counter without a TTL.
    const results = await redis.multi().incr(key).expire(key, 600, "NX").exec();
    if (!results) throw new Error("Redis MULTI returned null (connection likely in a bad state)");
    const [[incrError, count]] = results as [[Error | null, number]];
    if (incrError) throw incrError;
    if (count === 5) await alertAbuseThresholdCrossed(tenantId, category, detail, subject && { ...subject, activity: await readBusyActivity(subject.userId) });
  } catch {
    // Best-effort, same fail-open philosophy as checkRateLimit itself.
  }
}

// F23 fix (WP11): /dashboard/admin/rate-limits previously called an API route that didn't exist
// at all, silently showing 0 for everything. There is no PERSISTENT rate-limit violation log in
// this codebase (recordRateLimitViolation's own counters above are intentionally ephemeral,
// 10-minute fixed windows, by design -- see its own comment), so a genuine "last 24h" history
// cannot be built without adding one. Rather than fabricate a number this system doesn't track,
// this returns a real, honestly-scoped snapshot of CURRENTLY ACTIVE violation counters (i.e.
// "who's being rate-limited right now, in roughly the last 10 minutes") -- true, live data, just
// with a narrower time window than "last 24h" implies. The caller must present this as a live
// snapshot, not a 24h history (see the API route's own response shape/the frontend's label).
export async function getActiveRateLimitViolationSnapshot(): Promise<{
  scanned: boolean;
  totalActive: number;
  byTenant: Array<{ tenantId: string; violationCount: number }>;
  byCategory: Array<{ category: string; violationCount: number }>;
}> {
  const redis = getClient();
  if (!redis) return { scanned: false, totalActive: 0, byTenant: [], byCategory: [] };

  const tenantCounts = new Map<string, number>();
  const categoryCounts = new Map<string, number>();
  try {
    let cursor = "0";
    do {
      const [nextCursor, keys] = await redis.scan(cursor, "MATCH", "ratelimit-violations:*", "COUNT", 200);
      cursor = nextCursor;
      if (keys.length) {
        const values = await redis.mget(...keys);
        keys.forEach((key, index) => {
          const count = Number(values[index] ?? 0);
          if (!count) return;
          const [, tenantId, ...categoryParts] = key.split(":");
          const category = categoryParts.join(":");
          if (tenantId) tenantCounts.set(tenantId, (tenantCounts.get(tenantId) ?? 0) + count);
          if (category) categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + count);
        });
      }
    } while (cursor !== "0");
  } catch {
    return { scanned: false, totalActive: 0, byTenant: [], byCategory: [] };
  }

  const byTenant = [...tenantCounts.entries()]
    .map(([tenantId, violationCount]) => ({ tenantId, violationCount }))
    .sort((a, b) => b.violationCount - a.violationCount);
  const byCategory = [...categoryCounts.entries()]
    .map(([category, violationCount]) => ({ category, violationCount }))
    .sort((a, b) => b.violationCount - a.violationCount);

  return {
    scanned: true,
    totalActive: byTenant.reduce((sum, row) => sum + row.violationCount, 0),
    byTenant,
    byCategory,
  };
}

export async function checkRateLimitWithAlert(opts: RateLimitOptions & { tenantId: string | null; category: string; detail: string; subject?: RateLimitSubject }) {
  const result = await checkRateLimit(opts);
  if (!result.allowed) await recordRateLimitViolation(opts.tenantId, opts.category, opts.detail, opts.subject);
  return result;
}

// "General per-user/per-tenant limit independent of a specific credential" -- the gap the
// existing per-API-key/per-app/login-throttling limits didn't cover: an ordinary logged-in
// session hammering the app. This is an abuse ceiling, not a normal-usage budget. Wired into
// requireCurrentUser (auth.ts), the single choke point nearly every session-authenticated route
// already calls.
//
// 22 Dec 2026: 300/min was too low for real work. UNext sales users tripped it by opening a batch
// of lead pages at once: one lead page makes about 23 requests (measured on the production build),
// so 13 lead tabs in a minute crossed it, while 15 idle tabs cost nothing. Their saving pace (about
// 3 dispositions a minute) never came close. 1,200 lets one person open about 50 lead pages in a
// minute; a runaway script still hits it.
export const GENERAL_USER_LIMIT = 1200;

// The ceiling for a whole workspace: 30,000 requests a minute. Measured in January 2027 (audit, FE-02): opening a
// lead page is 26 calls, a list 17 to 20. 120 a minute per person is about four lead pages and a list, and 250 is the
// largest workspace planned for. The ceiling before this, 5,000, came from a guess of 20 calls a minute per person:
// 190 lead pages in a minute used it up, and then everyone in that workspace was refused, also while saving.
// One person alone can't come near it (GENERAL_USER_LIMIT). Measure again when a page's number of calls changes.
const CAPACITY_LARGEST_TENANT_ACTIVE_USERS = 250;
const CAPACITY_REASONABLE_REQUESTS_PER_USER_PER_MINUTE = 120;
const GENERAL_TENANT_LIMIT = CAPACITY_LARGEST_TENANT_ACTIVE_USERS * CAPACITY_REASONABLE_REQUESTS_PER_USER_PER_MINUTE;

// Both counters in one trip to Redis (audit January 2027, BE-103), with the meaning they had as two: each counts as in
// checkRateLimit, and a person who is refused isn't counted for their workspace. A script, because a pipeline would
// have counted the workspace before it knew. Answers [person, seconds left] or [person, seconds left, workspace, seconds left].
const COUNT_BOTH_SCRIPT = `
local function count(key)
  local n = redis.call("incr", key)
  redis.call("expire", key, ARGV[1], "NX")
  return n, redis.call("ttl", key)
end
local person, left = count(KEYS[1])
if person > tonumber(ARGV[2]) or not KEYS[2] then return { person, left } end
local workspace, rest = count(KEYS[2])
return { person, left, workspace, rest }`;
const GENERAL_WINDOW_SECONDS = 60;

async function countPersonAndWorkspace(userId: string, tenantId: string | null): Promise<{ person: RateLimitResult; workspace: RateLimitResult | null }> {
  const redis = getClient();
  const untouched = (limit: number) => ({ allowed: true, remaining: limit, resetSeconds: GENERAL_WINDOW_SECONDS });
  if (!redis) return { person: untouched(GENERAL_USER_LIMIT), workspace: null };
  const personKey = `ratelimit:general:user:${userId}`;
  const workspaceKey = tenantId ? `ratelimit:general:tenant:${tenantId}` : null;
  try {
    const keys = workspaceKey ? [personKey, workspaceKey] : [personKey];
    const counted = await redis.eval(COUNT_BOTH_SCRIPT, keys.length, ...keys, GENERAL_WINDOW_SECONDS, GENERAL_USER_LIMIT);
    if (!Array.isArray(counted) || typeof counted[0] !== "number") throw new Error("Redis answered the rate-limit script with something else");
    const [person, left, workspace, rest] = counted as number[];
    const result = (count: number, limit: number, ttl: number): RateLimitResult => ({
      allowed: count <= limit, remaining: Math.max(0, limit - count), resetSeconds: ttl > 0 ? ttl : GENERAL_WINDOW_SECONDS,
    });
    return { person: result(person, GENERAL_USER_LIMIT, left), workspace: workspace === undefined ? null : result(workspace, GENERAL_TENANT_LIMIT, rest) };
  } catch {
    const person = memoryFallback(personKey, GENERAL_USER_LIMIT, GENERAL_WINDOW_SECONDS, true);
    return { person, workspace: workspaceKey && person.allowed ? memoryFallback(workspaceKey, GENERAL_TENANT_LIMIT, GENERAL_WINDOW_SECONDS, true) : null };
  }
}

export async function assertGeneralRateLimit(user: { id: string; tenantId: string | null }, request?: Request) {
  const { person: userResult, workspace } = await countPersonAndWorkspace(user.id, user.tenantId);
  if (!userResult.allowed) {
    await recordRateLimitViolation(user.tenantId, "GENERAL_USER", `user ${user.id}`, { userId: user.id, limitPerMinute: GENERAL_USER_LIMIT });
    throw new RateLimitExceededError(userResult.resetSeconds);
  }
  // Not awaited: the request doesn't wait for it.
  if (request && GENERAL_USER_LIMIT - userResult.remaining > BUSY_FROM) void countBusyActivity(user.id, request, userResult.resetSeconds + 5);

  if (workspace && !workspace.allowed) {
    await recordRateLimitViolation(user.tenantId, "GENERAL_TENANT", `tenant ${user.tenantId}`);
    throw new RateLimitExceededError(workspace.resetSeconds);
  }
}
