import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
const told = vi.hoisted(() => ({ reportWarning: vi.fn() }));
vi.mock("@/lib/server/error-reporting", () => told);

import { acrossSql, CALL_LINKS, checkWorkspaceLinks, LINKS_SQL } from "@/lib/server/workspace-links";

describe("records that point at another workspace", () => {
  beforeEach(() => { db.queryAsSystem.mockReset(); told.reportWarning.mockReset(); });

  it("looks at every link the database knows and the call log's three, and reports what it finds", async () => {
    const line = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const owner = { from: "Lead", column: "ownerId", to: "User" };
    db.queryAsSystem.mockImplementation(async (sql: string) => sql === LINKS_SQL ? [owner] : sql === acrossSql(owner) ? [{ rows: 2, workspaces: ["tenant-a"] }] : [{ rows: 0, workspaces: null }]);
    expect(await checkWorkspaceLinks()).toEqual({ links: 1 + CALL_LINKS.length, across: [{ ...owner, rows: 2 }] });
    expect(line.mock.calls[0][0]).toContain('"msg":"RECORD_POINTS_AT_ANOTHER_WORKSPACE"');
    expect(told.reportWarning).toHaveBeenCalledTimes(1);
    expect(told.reportWarning).toHaveBeenCalledWith(expect.any(String), "workspace-link:Lead.ownerId", { link: "Lead.ownerId", to: "User", rows: 2 });
    line.mockRestore();
  });

  it("only reads", () => {
    for (const sql of [LINKS_SQL, ...CALL_LINKS.map(acrossSql)]) expect(sql.trim()).toMatch(/^select /);
  });
});
