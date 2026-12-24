import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { linkedRecordScope, seesOnlySomeRecords, voiceBotCallScope } from "@/lib/server/linked-record-scope";

// Owner, 24 Dec 2026 ("A"): form submissions and voice bot calls follow the record access of their
// lead. Checked on a real database by scripts/linked-record-access-smoke.ts.
const person = (permissions: Record<string, unknown> | null, more: Record<string, unknown> = {}) => ({ id: "user-1", tenantId: "tenant-1", role: permissions ? { permissions } : null, ...more }) as any;
const placeholders = (sql: string) => [...new Set([...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])))].sort((a, b) => a - b);

describe("access to things linked to a lead", () => {
  it("adds nothing for roles that see every record", () => {
    for (const user of [person({ recordAccess: "ALL" }), person({}), person(null)]) {
      expect(seesOnlySomeRecords(user)).toBe(false);
      expect(linkedRecordScope(user, "item")).toBeNull();
      expect(voiceBotCallScope(user, "c")).toBeNull();
    }
  });

  it("limits own, team and partner roles to the leads they can open", () => {
    for (const user of [person({ recordAccess: "OWN" }), person({ recordAccess: "TEAM" }, { teamId: "team-1" }), person({ recordAccess: "ALL", isPartnerRole: true })]) {
      expect(seesOnlySomeRecords(user)).toBe(true);
      expect(linkedRecordScope(user, "item")!.sql).toContain(`item."leadId" in (select id from "Lead" where "tenantId" = $1`);
    }
  });

  it("goes by the opportunity only when there is no lead", () => {
    expect(linkedRecordScope(person({ recordAccess: "OWN" }), "item")!.sql).toContain(`item."leadId" is null and item."opportunityId" in (select id from "Opportunity"`);
  });

  it("binds every placeholder once it is numbered, with none left over", () => {
    for (const user of [person({ recordAccess: "OWN" }), person({ recordAccess: "TEAM" }, { teamId: "team-1" })]) {
      for (const scope of [linkedRecordScope(user, "item")!, voiceBotCallScope(user, "c")!]) {
        expect(placeholders(scope.sql)).toEqual(scope.values.map((_, index) => index + 1));
      }
    }
  });

  it("keeps a person's own test calls to their phone", () => {
    const scope = voiceBotCallScope(person({ recordAccess: "OWN" }), "c")!;
    expect(scope.sql).toContain(`c.trigger = 'TEST_PHONE' and c."startedBy" = $${scope.values.length}`);
    expect(scope.values.at(-1)).toBe("user-1");
  });
});

describe("every reader uses it", () => {
  const source = (path: string) => readFileSync(path, "utf8");
  const body = (text: string, name: string) => text.slice(text.indexOf(`function ${name}(`)).split(/\n}\n/)[0];

  it("form submissions: the list, its file, the figures and the counts", () => {
    const forms = source("src/lib/repositories/forms-postgres.ts");
    for (const name of ["listFormsForTenant", "getFormStatsForTenant", "getFormSubmissionsForTenant"]) expect(body(forms, name), name).toContain(`linkedRecordScope(user as any, "item")`);
    expect(body(forms, "exportFormSubmissionsForTenant")).toContain("getFormSubmissionsForTenant(user");
    expect(source("src/lib/server/exports.ts")).toContain(`s."formId" = f.id\${submissionScope}) as "Submissions"`);
  });

  it("voice bot calls: the list, one call, cancelling, its session, the dashboard and the report", () => {
    const calls = source("src/lib/server/voice-bot-calls.ts");
    for (const name of ["listVoiceBotCalls", "getVoiceBotCallDetail", "cancelVoiceBotCall"]) expect(body(calls, name), name).toContain(`voiceBotCallScope(user as any, "c")`);
    expect(body(source("src/lib/server/voice-bot-sessions.ts"), "getVoiceBotSession")).toContain(`voiceBotCallScope(user as any, "c")`);
    const stats = source("src/lib/server/voice-bot-stats.ts");
    for (const name of ["perBot", "voiceBotDashboard"]) expect(body(stats, name), name).toContain(`voiceBotCallScope(user as any, "c")`);
    expect(body(stats, "voiceBotPerformanceReport")).toContain("perBot(user,");
  });
});
