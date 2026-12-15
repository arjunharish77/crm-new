import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkAttemptFenceCatalog, createAttemptFenceMonitor, probeAttemptFence } from "../../../apps/communications/src/dispatch/attempt-fence";
import { silentLog } from "../helpers";
import { createPgFixture, PG_ADMIN_URL, type PgFixture } from "../limits/pg-fixture";

// Review M-3: the sender's readiness/start check for the 0183 claim fence, run AS the
// comm_service-shaped login on a disposable PG16 (migrations 0172 + 0183). Each case breaks the fence
// one way (committed by the superuser admin so the service sees it), checks that the monitor fails
// closed with a stable code, then reinstalls the fence. Skipped unless COMM_TEST_PG_ADMIN_URL is set.

describe.skipIf(!PG_ADMIN_URL)("attempt fence check (disposable PG16, comm_service-shaped login)", () => {
  let fx: PgFixture;
  const reinstall = async () => {
    await fx.admin.query(`
      alter function comm.attempt_claim_fence() owner to current_user;
      alter function comm.attempt_claim_fence() security definer;
      alter function comm.attempt_claim_fence() set search_path = pg_catalog, pg_temp;
      revoke all on function comm.attempt_claim_fence() from public;
      drop trigger if exists comm_claim_fence on comm.attempt;
      create trigger comm_claim_fence before insert on comm.attempt for each row execute function comm.attempt_claim_fence();
      alter table comm.attempt enable always trigger comm_claim_fence;
    `);
  };
  beforeAll(async () => {
    fx = await createPgFixture();
    await fx.admin.query("create role m3_plain_owner nologin nosuperuser nobypassrls");
  }, 60_000);
  afterAll(async () => {
    await fx?.admin.query("drop owned by m3_plain_owner").catch(() => undefined);
    await fx?.admin.query("drop role if exists m3_plain_owner").catch(() => undefined);
    await fx?.cleanup();
  });

  it("passes as comm_service when 0183 is installed (catalog + functional probe), and the service still can't read public", async () => {
    expect(await checkAttemptFenceCatalog(fx.service)).toEqual({ ok: true });
    expect(await probeAttemptFence(fx.service)).toEqual({ ok: true });
    const { log } = silentLog();
    const monitor = createAttemptFenceMonitor({ pool: fx.service, log });
    expect(monitor.healthy()).toBe(false);
    expect(await monitor.check()).toEqual({ ok: true });
    expect(monitor.healthy()).toBe(true);
    // The probe never leaves a row behind.
    expect((await fx.admin.query(`select count(*)::int as n from comm.attempt where "platformIntentId" like 'fence-probe:%'`)).rows[0].n).toBe(0);
    await expect(fx.service.query(`select 1 from public."PlatformMessageIntent" limit 1`)).rejects.toMatchObject({ code: "42501" });
    await expect(fx.service.query(`select comm.attempt_claim_fence()`)).rejects.toMatchObject({ code: "42501" });
  });

  const cases: Array<[string, string, string]> = [
    ["the trigger is dropped", "drop trigger comm_claim_fence on comm.attempt", "ATTEMPT_FENCE_MISSING"],
    ["the trigger is disabled", "alter table comm.attempt disable trigger comm_claim_fence", "ATTEMPT_FENCE_NOT_ENABLED_ALWAYS"],
    ["the trigger is ENABLE (origin only), not ALWAYS", "alter table comm.attempt enable trigger comm_claim_fence", "ATTEMPT_FENCE_NOT_ENABLED_ALWAYS"],
    ["the function is SECURITY INVOKER", "alter function comm.attempt_claim_fence() security invoker", "ATTEMPT_FENCE_NOT_DEFINER"],
    ["the search_path is not fixed", "alter function comm.attempt_claim_fence() reset search_path", "ATTEMPT_FENCE_SEARCH_PATH"],
    ["PUBLIC may execute it", "grant execute on function comm.attempt_claim_fence() to public", "ATTEMPT_FENCE_PUBLIC_EXECUTE"],
    ["its owner cannot read the message tables past row security", "alter function comm.attempt_claim_fence() owner to m3_plain_owner", "ATTEMPT_FENCE_OWNER_CANNOT_READ"],
  ];
  for (const [label, breakSql, code] of cases) {
    it(`fails closed with ${code} when ${label}`, async () => {
      const { log, lines } = silentLog();
      const monitor = createAttemptFenceMonitor({ pool: fx.service, log });
      expect(await monitor.check()).toEqual({ ok: true });
      await fx.admin.query(breakSql);
      try {
        expect(await monitor.check()).toEqual({ ok: false, code });
        expect(monitor.healthy()).toBe(false);
        expect(lines.join("\n")).toContain("attempt_fence_unavailable");
      } finally {
        await reinstall();
      }
      expect(await monitor.check()).toEqual({ ok: true });
      expect(lines.join("\n")).toContain("attempt_fence_restored");
    });
  }

  it("a body that no longer refuses anything passes the catalog check but fails the functional probe (ATTEMPT_FENCE_NOT_ENFORCED)", async () => {
    const original = (await fx.admin.query(`select pg_get_functiondef('comm.attempt_claim_fence()'::regprocedure) as def`)).rows[0].def as string;
    await fx.admin.query(`create or replace function comm.attempt_claim_fence() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$ begin return new; end $$`);
    try {
      expect(await checkAttemptFenceCatalog(fx.service)).toEqual({ ok: true });
      const { log } = silentLog();
      expect(await createAttemptFenceMonitor({ pool: fx.service, log }).check()).toEqual({ ok: false, code: "ATTEMPT_FENCE_NOT_ENFORCED" });
    } finally {
      await fx.admin.query(original);
      await reinstall();
    }
    expect(await probeAttemptFence(fx.service)).toEqual({ ok: true });
  });
});
