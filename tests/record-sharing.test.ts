import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const reportsTo = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/reporting-line", () => ({ reportsTo }));
import { canManageRecordSharing } from "@/lib/server/record-sharing";

const user = (recordAccess?: string) => ({ id: "me", tenantId: "t", role: { permissions: { recordAccess } } });

describe("who may share a lead or an opportunity", () => {
  beforeEach(() => reportsTo.mockReset().mockResolvedValue(false));

  it("is its owner, or someone whose role sees the team's or all records", async () => {
    expect(await canManageRecordSharing(user("OWN"), { ownerId: "me" })).toBe(true);
    expect(await canManageRecordSharing(user("TEAM"), { ownerId: "other" })).toBe(true);
    expect(await canManageRecordSharing(user("ALL"), { ownerId: null })).toBe(true);
    expect(reportsTo).not.toHaveBeenCalled();
  });
  it("is a manager of the owner, with nothing but the reporting line", async () => {
    expect(await canManageRecordSharing(user("OWN"), { ownerId: "other" })).toBe(false);
    reportsTo.mockResolvedValue(true);
    expect(await canManageRecordSharing(user("OWN"), { ownerId: "other" })).toBe(true);
  });
  it("is one rule for the API and the button on the page", () => {
    for (const kind of ["leads", "opportunities"]) {
      const route = readFileSync(`src/app/api/${kind}/[id]/share/route.ts`, "utf8");
      expect(route).toContain("canManage: await canManageRecordSharing(");
      expect(route).toContain("if (!(await canManageRecordSharing(");
    }
    // Both pages take it from the same place (components/records/page).
    expect(readFileSync("src/components/records/page/use-record-page.ts", "utf8")).toContain("useCanShareRecord(words.nouns, record)");
    expect(readFileSync("src/components/records/page/record-page-frame.tsx", "utf8")).toMatch(/label: "Share".*hidden: !page\.canShare/);
    expect(readFileSync("src/hooks/use-can-share-record.ts", "utf8")).toContain("hasReports");
  });
});
