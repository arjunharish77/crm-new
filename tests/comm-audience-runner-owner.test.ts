import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

// P3 WP-3D (coordinator name P3E-F1): the migration runner never revokes UPDATE/DELETE/TRUNCATE on an
// append-only table from the app login while that login OWNS the table (bootstrap path, local development).
// Doing so stripped the owner's own UPDATE, and foreign-key checks into the table (SELECT ... FOR KEY SHARE,
// run as the owner) failed: MarketingCampaignVariant -> MarketingCampaignVersion and
// MarketingCampaignAudienceDefinition -> MarketingCampaignVersion. Proven natively by
// scripts/comm-audiences-smoke.ts (bootstrapped, then hardened: HARDENED incl. check 20, submit works).
const require = createRequire(import.meta.url);
const runner = require("../scripts/db-migrate-local.js") as {
  grantAppRolePrivileges: (client: { query: (sql: string, args?: unknown[]) => Promise<unknown> }, upgradeOnly?: boolean) => Promise<void>;
  APPEND_ONLY_TABLES: string[];
};

afterEach(() => vi.unstubAllEnvs());

describe("migration runner: append-only revokes and table ownership", () => {
  it("lists the WP-3D append-only tables", () => {
    expect(runner.APPEND_ONLY_TABLES).toEqual(expect.arrayContaining([
      "MarketingCampaignVersion", "MarketingCampaignVariant",
      "MarketingCampaignAudienceDefinition", "MarketingCampaignAudienceSnapshotMember", "MarketingCampaignAudienceExclusion",
    ]));
  });

  it("skips the revoke on tables the app login owns and keeps it on tables another login owns", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://p3d_app:secret@localhost:5432/p3d");
    const owners: Record<string, string> = { MarketingCampaignVersion: "p3d_app", MarketingCampaignAudienceDefinition: "crm_owner" };
    const query = vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql === "select current_user as login") return { rows: [{ login: "crm_owner" }] };
      if (sql.includes("to_regnamespace('auth')")) return { rows: [{ present: false }] };
      const table = Object.keys(owners).find((name) => String(args?.[0] ?? "").includes(`"${name}"`));
      if (sql.startsWith("select pg_get_userbyid(relowner)")) return { rows: table ? [{ owner: owners[table] }] : [] };
      if (sql.includes("to_regclass($1)")) return { rows: [{ present: !!table }] };
      return { rows: [] };
    });
    await runner.grantAppRolePrivileges({ query }, true);
    const sqls = query.mock.calls.map(([sql]) => String(sql));
    expect(sqls).not.toContain('revoke update, delete, truncate on public."MarketingCampaignVersion" from "p3d_app"');
    expect(sqls).toContain('revoke update, delete, truncate on public."MarketingCampaignAudienceDefinition" from "p3d_app"');
    // The blanket grant (which gives an owning app login its UPDATE back) still runs first.
    expect(sqls.findIndex((sql) => /grant select, insert, update, delete on all tables/.test(sql)))
      .toBeLessThan(sqls.indexOf('revoke update, delete, truncate on public."MarketingCampaignAudienceDefinition" from "p3d_app"'));
  });
});
