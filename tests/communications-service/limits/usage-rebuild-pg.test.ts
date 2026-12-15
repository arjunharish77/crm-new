import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgAttemptStore, newCommId } from "../../../apps/communications/src/dispatch/attempts";
import { createRateLimiter } from "../../../apps/communications/src/limits/limiter";
import { createAlertEmitter } from "../../../apps/communications/src/limits/alerts";
import { MemoryLimiterStore } from "../../../apps/communications/src/limits/memory-store";
import { createQuotaMonitor } from "../../../apps/communications/src/limits/quota";
import { DEFAULT_LIMITER_SETTINGS as S } from "../../../apps/communications/src/limits/settings";
import { createAttemptUsageSource, sumUsage } from "../../../apps/communications/src/limits/usage-rebuild";
import { silentLog } from "../helpers";
import { createPgFixture, PG_ADMIN_URL, type PgFixture } from "./pg-fixture";

// Rebuild of the rolling 24 h usage from comm.attempt (0172) on a disposable PostgreSQL, connecting
// as a comm_service-shaped login. Skipped unless COMM_TEST_PG_ADMIN_URL is set (hermetic default).

const ACCOUNT = "433464105528";
const REGION = "ap-south-1";

describe.skipIf(!PG_ADMIN_URL)("usage rebuild from comm.attempt (disposable PG16)", () => {
  let fx: PgFixture;
  const now = Date.now();

  beforeAll(async () => {
    fx = await createPgFixture();
    const store = createPgAttemptStore(fx.service);
    const insert = async (i: number, minutesAgo: number, account = ACCOUNT, region = REGION) => {
      // 0183: the intent must be SENDING under this claim when the attempt is written.
      const claimId = newCommId();
      await fx.lease(fx.intentIds[i], claimId);
      return store.insertAttempt(
        {
          id: newCommId(),
          scope: "PLATFORM",
          targetId: fx.intentIds[i],
          tenantId: null,
          claimId,
          claimGeneration: 1,
          attemptNumber: 1,
          configurationSet: "unnatify-prod-platform-auth",
          correlationId: `att.${newCommId()}`,
          startedAt: new Date(now - minutesAgo * 60_000),
        },
        { provider: "SES", account, region },
      );
    };
    // 3 in the last minute, 2 an hour ago, 1 at 23h59m, 1 at 24h02m (outside), 1 other region, 1 other account.
    for (const i of [0, 1, 2]) await insert(i, 0.2);
    for (const i of [3, 4]) await insert(i, 60);
    await insert(5, 24 * 60 - 1);
    await insert(6, 24 * 60 + 2);
    await insert(7, 1, ACCOUNT, "us-east-1");
    await insert(8, 1, "111122223333", REGION);
  }, 60_000);

  afterAll(async () => {
    await fx?.cleanup();
  });

  it("counts recipients per minute for this account and region over the last 24 h", async () => {
    const source = createAttemptUsageSource(fx.service, { account: ACCOUNT, region: REGION });
    const buckets = await source.recentUsage(now);
    expect(sumUsage(buckets)).toBe(6);
    expect(buckets.every(b => Number.isInteger(b.minute) && b.count > 0)).toBe(true);
    const nowMin = Math.floor(now / 60_000);
    expect(buckets.find(b => b.minute >= nowMin - 1)?.count).toBe(3);
  });

  it("runs as the comm_service-shaped login (it cannot read anything in public)", async () => {
    const who = await fx.service.query<{ current_user: string }>("select current_user");
    expect(who.rows[0].current_user).toMatch(/^wp6svc_/);
    await expect(fx.service.query(`select count(*) from public."PlatformMessageIntent"`)).rejects.toMatchObject({ code: "42501" });
  });

  it("seeds an emptied limiter store before the first send", async () => {
    const store = new MemoryLimiterStore();
    const { log } = silentLog();
    const alerts = createAlertEmitter({ sink: { emit: async () => {} }, store, settings: S, log });
    const quota = createQuotaMonitor({ source: { read: async () => ({ maxSendRate: 14, max24HourSend: 50_000, sentLast24Hours: null }) }, store, settings: S, alerts, log });
    const limiter = createRateLimiter({ store, quota, rebuild: createAttemptUsageSource(fx.service, { account: ACCOUNT, region: REGION }), alerts, settings: S, log });
    expect((await limiter.acquire("auth")).kind).toBe("blocked"); // quota not read yet
    await limiter.start();
    expect(await store.usage(Date.now())).toBe(6);
    expect((await limiter.acquire("auth")).kind).toBe("granted");
    expect(await store.usage(Date.now())).toBe(7);
  });
});
