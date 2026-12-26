import { beforeEach, describe, expect, it, vi } from "vitest";

const queryOne = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/query", () => ({ queryOne }));

import { createObjectDefinition } from "@/lib/repositories/object-definitions";

// 25 Dec 2026: the first page of a brand-new workspace asks for several things at once, and all but
// one request failed on the unique name.
describe("createObjectDefinition", () => {
  beforeEach(() => queryOne.mockReset());

  it("returns the row it made", async () => {
    queryOne.mockResolvedValueOnce({ id: "new" });
    expect(await createObjectDefinition("t1", "lead", "Lead")).toBe("new");
    expect(queryOne).toHaveBeenCalledTimes(1);
    expect(queryOne.mock.calls[0][0]).toContain('on conflict ("tenantId", name) do nothing');
  });

  it("uses the other request's row, in the same transaction", async () => {
    const client = { tx: true } as never;
    queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "theirs" });
    expect(await createObjectDefinition("t1", "lead", "Lead", client)).toBe("theirs");
    expect(queryOne.mock.calls[1][1]).toEqual(["t1", "lead"]);
    expect(queryOne.mock.calls.every((call) => call[2] === client)).toBe(true);
  });

  it("says so when there is no row at all", async () => {
    queryOne.mockResolvedValue(null);
    await expect(createObjectDefinition("t1", "lead", "Lead")).rejects.toThrow("Missing object definition for lead");
  });
});
