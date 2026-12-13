import { beforeEach, describe, expect, it, vi } from "vitest";

let currentUser: any;
const transitionMock = vi.fn(async (_user: any, id: string, status: string) => ({ id, status }));
const restoreMock = vi.fn(async (_user: any, id: string) => ({ id, currentVersion: 3 }));

vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => currentUser) }));
vi.mock("@/lib/server/marketing-journeys", async () => {
  const actual = await vi.importActual<typeof import("@/lib/server/marketing-journeys")>("@/lib/server/marketing-journeys");
  return { ...actual, transitionJourneyStatus: transitionMock, restoreJourneyVersion: restoreMock };
});

const MESSAGE = "Ask an admin or a marketing manager to launch this journey";
const admin = { id: "u1", tenantId: "t1", isTenantAdmin: true };
const marketingFull = { id: "u2", tenantId: "t1", role: { permissions: { modules: { journeys: "full" } } } };
const marketingWrite = { id: "u3", tenantId: "t1", role: { permissions: { modules: { journeys: { read: true, create: true, update: true } } } } };
const marketingWriteLevel = { id: "u4", tenantId: "t1", role: { permissions: { modules: { journeys: "write" } } } };

const statusCall = async (status: string) => {
  const { POST } = await import("@/app/api/marketing/journeys/[id]/status/route");
  return POST(new Request("http://x/api", { method: "POST", body: JSON.stringify({ status }) }), { params: Promise.resolve({ id: "j1" }) });
};
const restoreCall = async () => {
  const { POST } = await import("@/app/api/marketing/journeys/[id]/versions/[version]/restore/route");
  return POST(new Request("http://x/api", { method: "POST" }), { params: Promise.resolve({ id: "j1", version: "1" }) });
};

describe("journey launch, resume and restore need an admin or Marketing = Full", () => {
  beforeEach(() => { transitionMock.mockClear(); restoreMock.mockClear(); });

  for (const [label, call] of [["launch (ACTIVE)", () => statusCall("ACTIVE")], ["resume (ACTIVE from paused)", () => statusCall("ACTIVE")], ["restore a version", restoreCall]] as const) {
    it(`${label}: an admin is allowed`, async () => {
      currentUser = admin;
      expect((await call()).status).toBe(200);
    });
    it(`${label}: Marketing = Full is allowed`, async () => {
      currentUser = marketingFull;
      expect((await call()).status).toBe(200);
    });
    it(`${label}: Marketing = write is refused with the manager message`, async () => {
      for (const user of [marketingWrite, marketingWriteLevel]) {
        currentUser = user;
        const response = await call();
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: MESSAGE });
      }
      expect(transitionMock).not.toHaveBeenCalled();
      expect(restoreMock).not.toHaveBeenCalled();
    });
  }

  it("switching a journey off stays open to someone who can edit it", async () => {
    currentUser = marketingWrite;
    expect((await statusCall("ARCHIVED")).status).toBe(200);
  });
});
