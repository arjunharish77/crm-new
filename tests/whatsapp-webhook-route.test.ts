import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ after: vi.fn(), limit: vi.fn(), receive: vi.fn(), verify: vi.fn(), process: vi.fn(), files: vi.fn() }));
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), after: mocks.after }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<typeof import("@/lib/server/rate-limit")>()), checkRateLimit: mocks.limit }));
vi.mock("@/lib/server/whatsapp/files", () => ({ fetchReceivedFiles: mocks.files }));
vi.mock("@/lib/server/whatsapp/inbound", () => ({ receiveWebhook: mocks.receive, verifyWebhook: mocks.verify, processWebhookEvents: mocks.process }));
import { GET, POST } from "@/app/api/communications/webhooks/whatsapp/[connectionId]/route";
import { forgetSendersForTests } from "@/lib/server/rate-limit-keys";

const ID = "3f0c9a52-6d1e-4b7a-9c35-0a1b2c3d4e5f";
const params = { params: Promise.resolve({ connectionId: ID }) };
const post = (body: BodyInit, headers: Record<string, string> = {}, at = params) => POST(new Request("https://crm.example/x", { method: "POST", body, headers }), at);

describe("Meta's WhatsApp webhook", () => {
  beforeEach(() => { vi.clearAllMocks(); forgetSendersForTests(); mocks.limit.mockResolvedValue({ allowed: true }); mocks.process.mockResolvedValue({}); mocks.files.mockResolvedValue({}); });

  it("stores the exact body first, answers, and works on it afterwards", async () => {
    mocks.receive.mockResolvedValue({ result: "STORED", eventId: "e1", tenantId: "t1" });
    expect((await post('{"a": 1}', { "x-hub-signature-256": "sha256=1" })).status).toBe(200);
    expect(mocks.receive).toHaveBeenCalledWith(ID, Buffer.from('{"a": 1}'), "sha256=1");
    expect(mocks.process).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0][0]();
    expect([mocks.process.mock.calls[0][0], mocks.files.mock.calls[0][0]]).toEqual([{ eventId: "e1" }, { tenantId: "t1" }]);
  });
  it("gives an unknown address and a forged signature the same answer", async () => {
    mocks.receive.mockResolvedValue({ result: "REFUSED" });
    expect((await post("{}")).status).toBe(404);
    expect(mocks.after).not.toHaveBeenCalled();
  });
  it("answers a repeat without working on it again", async () => {
    mocks.receive.mockResolvedValue({ result: "IGNORED" });
    expect((await post("{}")).status).toBe(200);
    expect(mocks.after).not.toHaveBeenCalled();
  });
  it("answers a signed body it couldn't read, so Meta doesn't send it again for days", async () => {
    mocks.receive.mockResolvedValue({ result: "UNREADABLE" });
    expect((await post("not json")).status).toBe(200);
    expect(mocks.after).not.toHaveBeenCalled();
  });
  it("refuses an address that isn't a connection's id, which never names a rate-limit counter", async () => {
    for (const connectionId of ["c1", "x".repeat(5000), `${ID}/../x`, ID.toUpperCase()]) {
      const at = { params: Promise.resolve({ connectionId }) };
      expect((await post("{}", {}, at)).status).toBe(404);
      expect((await GET(new Request("https://crm.example/x"), at)).status).toBe(404);
    }
    expect([mocks.receive.mock.calls.length, mocks.verify.mock.calls.length]).toEqual([0, 0]);
    expect([...new Set(mocks.limit.mock.calls.map(([limit]) => limit.key))]).toEqual(["whatsapp-webhook:refused:unknown", "whatsapp-webhook-check:refused:unknown"]);
    mocks.receive.mockResolvedValue({ result: "IGNORED" });
    for (let turn = 0; turn < 2; turn += 1) expect((await post("{}")).status).toBe(200);
    expect(mocks.limit.mock.calls.at(-1)![0].key).toBe(`whatsapp-webhook:${ID}`);
  });
  it("refuses a body that is too large before reading it as an event", async () => {
    expect((await post(new Uint8Array(3 * 1024 * 1024 + 1))).status).toBe(413);
    expect(mocks.receive).not.toHaveBeenCalled();
  });
  it("asks Meta to send again when the event couldn't be stored", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.receive.mockRejectedValue(new Error("database down"));
    expect((await post("{}")).status).toBe(500);
  });
  it("echoes Meta's challenge as plain text, only for the right token", async () => {
    mocks.verify.mockResolvedValueOnce("12345").mockResolvedValueOnce(null);
    const good = await GET(new Request("https://crm.example/x"), params);
    expect([good.status, await good.text(), good.headers.get("content-type")]).toEqual([200, "12345", "text/plain"]);
    expect((await GET(new Request("https://crm.example/x"), params)).status).toBe(404);
  });
});
