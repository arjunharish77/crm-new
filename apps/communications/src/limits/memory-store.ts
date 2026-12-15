import {
  USAGE_WINDOW_MINUTES,
  minuteOf,
  type AcquireArgs,
  type AcquireReply,
  type AlertState,
  type LimiterStore,
  type MinuteCount,
  type PersistedQuota,
} from "./store";

// In-process port of the Lua scripts (lua.ts), line for line, for hermetic tests and the
// performance harness. Production never uses it. The conformance test runs the same scenarios
// against this store and against real Redis to keep the two in step.
//
// `fail` simulates an unavailable Redis: every call rejects while it is set. `flush()` simulates an
// emptied Redis (the rebuilt marker disappears).

type Bucket = { tokens: number; ts: number };

export class MemoryLimiterStore implements LimiterStore {
  fail: Error | null = null;
  calls = 0;
  private rebuilt = false;
  private usageMap = new Map<number, number>();
  private oldest: number | null = null;
  private total = 0;
  private buckets: { auth: Bucket | null; shared: Bucket | null } = { auth: null, shared: null };
  private authHoldUntil = 0;
  private quota: PersistedQuota | null = null;
  private alerts: AlertState | null = null;

  flush(): void {
    this.rebuilt = false;
    this.usageMap.clear();
    this.oldest = null;
    this.total = 0;
    this.buckets = { auth: null, shared: null };
    this.authHoldUntil = 0;
    this.quota = null;
    this.alerts = null;
  }

  private check(): void {
    this.calls += 1;
    if (this.fail) throw this.fail;
  }

  private prune(nowMin: number): number {
    const window = USAGE_WINDOW_MINUTES;
    const cutoff = nowMin - window;
    if (this.oldest === null) {
      this.oldest = cutoff + 1;
      return this.total;
    }
    if (cutoff - this.oldest > window) {
      this.usageMap.clear();
      this.oldest = cutoff + 1;
      this.total = 0;
      return 0;
    }
    while (this.oldest <= cutoff) {
      const v = this.usageMap.get(this.oldest);
      if (v !== undefined) {
        this.total -= v;
        this.usageMap.delete(this.oldest);
      }
      this.oldest += 1;
    }
    if (this.total < 0) this.total = 0;
    return this.total;
  }

  private count(minute: number, nowMin: number, n: number): number {
    let m = Math.min(minute, nowMin);
    if (this.oldest !== null && m < this.oldest) m = this.oldest;
    this.usageMap.set(m, (this.usageMap.get(m) ?? 0) + n);
    this.total += n;
    return this.total;
  }

  private refill(which: "auth" | "shared", rate: number, cap: number, now: number): Bucket {
    if (rate <= 0) return { tokens: 0, ts: now };
    const b = this.buckets[which];
    if (!b) return { tokens: cap, ts: now };
    let { tokens, ts } = b;
    if (now > ts) {
      tokens += ((now - ts) / 1000) * rate;
      ts = now;
    }
    if (tokens > cap) tokens = cap;
    return { tokens, ts };
  }

  async acquire(args: AcquireArgs): Promise<AcquireReply> {
    this.check();
    const { nowMs: now, cls, recipients: n, budget } = args;
    if (!this.rebuilt) return { status: "REBUILD_REQUIRED" };
    if (cls !== "auth" && budget.sharedRate <= 0) return { status: "NO_CAPACITY" };
    const nowMin = minuteOf(now);
    const total = this.prune(nowMin);
    const a = this.refill("auth", budget.authRate, budget.authCapacity, now);
    const s = this.refill("shared", budget.sharedRate, budget.sharedCapacity, now);
    const save = () => {
      if (budget.authRate > 0) this.buckets.auth = { ...a };
      if (budget.sharedRate > 0) this.buckets.shared = { ...s };
    };
    const limit = cls === "auth" ? budget.daily : budget.nonAuthDailyCap;
    if (total + n > limit) {
      save();
      return { status: "QUOTA_EXHAUSTED", total };
    }
    if (cls !== "auth" && this.authHoldUntil > now) {
      save();
      return { status: "WAIT", waitMs: Math.max(1, Math.min(100, Math.ceil(this.authHoldUntil - now))), total };
    }
    const needA = Math.min(n, budget.authCapacity);
    const needS = Math.min(n, budget.sharedCapacity);
    let source: "auth" | "shared" | null = null;
    if (cls === "auth" && budget.authRate > 0 && a.tokens >= needA) {
      a.tokens -= n;
      source = "auth";
    } else if (budget.sharedRate > 0 && s.tokens >= needS) {
      s.tokens -= n;
      source = "shared";
    }
    save();
    if (source === null) {
      let wait = Infinity;
      if (budget.sharedRate > 0) wait = (needS - s.tokens) / budget.sharedRate;
      if (cls === "auth" && budget.authRate > 0) wait = Math.min(wait, (needA - a.tokens) / budget.authRate);
      if (wait === Infinity) return { status: "NO_CAPACITY" };
      const waitMs = Math.max(1, Math.ceil(wait * 1000));
      if (cls === "auth" && args.authPriorityHoldMs > 0) this.authHoldUntil = now + waitMs + args.authPriorityHoldMs;
      return { status: "WAIT", waitMs, total };
    }
    return { status: "GRANTED", source, total: this.count(nowMin, nowMin, n) };
  }

  async seed(nowMs: number, buckets: readonly MinuteCount[]) {
    this.check();
    const nowMin = minuteOf(nowMs);
    if (this.rebuilt) return { status: "ALREADY" as const, total: this.prune(nowMin) };
    this.usageMap.clear();
    const cutoff = nowMin - USAGE_WINDOW_MINUTES;
    this.oldest = cutoff + 1;
    this.total = 0;
    for (const b of buckets) if (b.minute > cutoff && b.count > 0) this.count(b.minute, nowMin, b.count);
    this.rebuilt = true;
    return { status: "SEEDED" as const, total: this.total };
  }

  async addUsage(nowMs: number, buckets: readonly MinuteCount[]) {
    this.check();
    if (!this.rebuilt) return null;
    const nowMin = minuteOf(nowMs);
    this.prune(nowMin);
    const cutoff = nowMin - USAGE_WINDOW_MINUTES;
    for (const b of buckets) if (b.minute > cutoff && b.count > 0) this.count(b.minute, nowMin, b.count);
    return this.total;
  }

  async topUp(nowMs: number, providerSent: number) {
    this.check();
    if (!this.rebuilt) return null;
    const nowMin = minuteOf(nowMs);
    const total = this.prune(nowMin);
    const sent = Math.max(0, Math.floor(providerSent));
    if (sent > total) this.count(nowMin, nowMin, sent - total);
    return this.total;
  }

  async usage(nowMs: number) {
    this.check();
    if (!this.rebuilt) return null;
    return this.prune(minuteOf(nowMs));
  }

  async readQuota() {
    this.check();
    return this.quota;
  }

  async writeQuota(quota: PersistedQuota) {
    this.check();
    this.quota = { ...quota };
  }

  async readAlertState() {
    this.check();
    return this.alerts ? structuredClone(this.alerts) : null;
  }

  async writeAlertState(state: AlertState) {
    this.check();
    this.alerts = structuredClone(state);
  }
}
