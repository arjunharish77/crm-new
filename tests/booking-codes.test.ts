import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({ rows: [] as Array<Record<string, any>> }));
const sent = vi.hoisted(() => ({ codes: [] as string[], ok: true }));
const blocked = vi.hoisted(() => ({ numbers: [] as string[], isStopped: false }));
const limits = vi.hoisted(() => ({ asked: [] as string[], sizes: {} as Record<string, number[]>, refuse: "" }));
vi.mock("@/lib/server/communications", () => ({ isSuppressed: async (_tenant: string, _channel: string, to: string) => blocked.numbers.includes(to) }));
vi.mock("@/lib/server/comm-emergency-stop", () => ({ isCommunicationEmergencyStopActive: async () => blocked.isStopped }));
vi.mock("@/lib/server/rate-limit", () => ({ peekRateLimit: async () => ({ allowed: true, resetSeconds: 30 }), giveBackRateLimit: async () => undefined, checkRateLimit: async ({ key, limit, windowSeconds }: { key: string; limit: number; windowSeconds: number }) => { limits.asked.push(key); limits.sizes[key] = [limit, windowSeconds]; return { allowed: !limits.refuse || !key.startsWith(limits.refuse), remaining: 10, resetSeconds: 30 }; } }));
vi.mock("@/lib/server/sms/code", () => ({ sendSmsCode: async ({ code }: { code: string }) => { sent.codes.push(code); return { ok: sent.ok }; } }));
vi.mock("@/lib/server/portals/codes", () => ({ sendWhatsAppCode: async (_tenant: string, _portal: unknown, _to: string, code: string) => { sent.codes.push(code); return sent.ok; } }));
vi.mock("../src/lib/server/booking/mail", () => ({ sendCodeMail: async (_page: unknown, _id: string, _to: string, code: string) => { sent.codes.push(code); return sent.ok; } }));
vi.mock("@/lib/db/query", () => {
  const find = ([tenantId, pageId, challengeHash]: unknown[]) => database.rows.find((row) => row.tenantId === tenantId && row.pageId === pageId && row.challengeHash === challengeHash);
  return {
    query: async () => [],
    queryOne: async (sql: string, values: unknown[]) => {
      const row = find(values);
      if (sql.startsWith("select")) return row?.usedAt ? row : null;
      if (!row || row.usedAt || row.attempts >= (values[3] as number)) return null;
      row.attempts += 1;
      return { ...row };
    },
    execute: async (sql: string, values: any[]) => {
      if (sql.startsWith("insert")) { const [id, tenantId, pageId, channel, destination, codeHash, challengeHash] = values; database.rows.push({ id, tenantId, pageId, channel, destination, codeHash, challengeHash, attempts: 0, usedAt: null }); return 1; }
      const at = database.rows.findIndex((row) => row.tenantId === values[0] && row.id === values[1] && (!sql.includes(`"usedAt" is not null`) || row.usedAt));
      if (at < 0) return 0;
      if (sql.startsWith("delete")) database.rows.splice(at, 1); else database.rows[at].usedAt = new Date();
      return 1;
    },
  };
});
import { askForCode, checkCode, isToken, manageToken, spendProof } from "../src/lib/server/booking/codes";

const page = { id: "page", tenantId: "workspace", workspace: "Workspace" } as never;
const ask = (more: object = {}) => askForCode(page, { channel: "EMAIL", destination: "a@example.invalid", ip: "192.0.2.1", ...more });
const other = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
beforeEach(() => { process.env.JWT_SECRET ||= randomBytes(32).toString("hex"); database.rows.length = 0; sent.codes.length = 0; sent.ok = true; limits.asked.length = 0; limits.refuse = ""; Object.assign(blocked, { numbers: [], isStopped: false }); });

describe("codes of a booking page", () => {
  it("are stored as a keyed hash and work in the browser that asked, on that page only", async () => {
    const challenge = await ask(), [code] = sent.codes;
    expect(code).toMatch(/^\d{6}$/); expect(isToken(challenge)).toBe(true);
    expect(JSON.stringify(database.rows)).not.toContain(code); expect(JSON.stringify(database.rows)).not.toContain(challenge);
    await expect(checkCode(page, randomBytes(32).toString("base64url"), code)).rejects.toMatchObject({ code: "CODE_ENDED" });
    await expect(checkCode({ tenantId: "workspace", id: "another" }, challenge, code)).rejects.toMatchObject({ code: "CODE_ENDED" });
    await expect(checkCode({ tenantId: "elsewhere", id: "page" }, challenge, code)).rejects.toMatchObject({ code: "CODE_ENDED" });
    await expect(checkCode(page, undefined, code)).rejects.toMatchObject({ code: "CODE_ENDED" });
    expect(await checkCode(page, challenge, `${code.slice(0, 3)} ${code.slice(3)}`)).toMatchObject({ channel: "EMAIL", destination: "a@example.invalid" });
  });
  it("end after five tries, also for the right one", async () => {
    const challenge = await ask(), [code] = sent.codes;
    await expect(checkCode(page, challenge, "12")).rejects.toMatchObject({ code: "CODE_WRONG" });
    for (let turn = 0; turn < 4; turn += 1) await expect(checkCode(page, challenge, other(code))).rejects.toMatchObject({ code: "CODE_WRONG" });
    await expect(checkCode(page, challenge, other(code))).rejects.toMatchObject({ code: "CODE_ENDED" });
    await expect(checkCode(page, challenge, code)).rejects.toMatchObject({ code: "CODE_ENDED" });
  });
  it("are good for one booking", async () => {
    const challenge = await ask(), proof = await checkCode(page, challenge, sent.codes[0]);
    // The time was taken: the same browser goes on without a new code.
    expect((await checkCode(page, challenge, undefined)).id).toBe(proof.id);
    await spendProof({} as never, "workspace", proof);
    await expect(spendProof({} as never, "workspace", proof)).rejects.toMatchObject({ code: "CODE_ENDED" });
    await expect(checkCode(page, challenge, sent.codes[0])).rejects.toMatchObject({ code: "CODE_ENDED" });
  });
  it("are counted per connection, address, pair and workspace, without the address in the key", async () => {
    await ask();
    for (const part of ["ip:", "pair:", "pair-hour:", "pair-day:", "to-hour:", "to-day:", "workspace:"]) expect(limits.asked.some((key) => key.startsWith(`booking-code:${part}`)), part).toBe(true);
    expect(limits.asked.join()).not.toMatch(/example|192\.0\.2/);
    limits.refuse = "booking-code:to-day";
    await expect(ask()).rejects.toMatchObject({ status: 429 }); expect(sent.codes).toHaveLength(1);
  });
  it("have few SMS and WhatsApp messages to give, both together, and a limit for the day for emails", async () => {
    await ask({ channel: "SMS", destination: "+919800000101" }); await ask({ channel: "WHATSAPP", destination: "+919800000101" });
    expect(limits.sizes).toMatchObject({ "booking-code:paid-hour:workspace": [60, 3600], "booking-code:paid-day:workspace": [300, 86400] });
    expect(limits.asked.filter((key) => key === "booking-code:paid-day:workspace")).toHaveLength(2); expect(limits.asked.some((key) => key.includes(":workspace:") || key.includes("workspace-day"))).toBe(false);
    limits.asked.length = 0; await ask();
    expect(limits.sizes["booking-code:workspace-day:workspace"]).toEqual([5000, 86400]); expect(limits.asked.join()).not.toContain("paid");
  });
  it("count a+1@ and a+2@ as one address", async () => {
    await ask({ destination: "a+1@example.invalid" }); const first = limits.asked.filter((key) => key.includes(":to-"));
    limits.asked.length = 0; await ask({ destination: "a+2@example.invalid" }); expect(limits.asked.filter((key) => key.includes(":to-"))).toEqual(first);
  });
  it("say the same for a blocked number, which gets nothing", async () => {
    blocked.numbers = ["+919800000101"];
    for (const channel of ["SMS", "WHATSAPP"]) expect(isToken(await ask({ channel, destination: "+919800000101" }))).toBe(true);
    expect(sent.codes).toHaveLength(0); expect(database.rows).toHaveLength(2);
    // When nothing goes out at all, everybody hears the same.
    blocked.isStopped = true; sent.ok = false;
    await expect(ask({ channel: "SMS", destination: "+919800000101" })).rejects.toMatchObject({ code: "NOT_SENT" });
  });
  it("leave nothing behind when they can't be sent", async () => {
    sent.ok = false;
    for (const channel of ["EMAIL", "SMS", "WHATSAPP"]) await expect(ask({ channel })).rejects.toMatchObject({ code: "NOT_SENT" });
    expect(database.rows).toHaveLength(0);
  });
  it("give a booking one link, that can't be guessed from its number", () => {
    expect(manageToken("one")).toBe(manageToken("one")); expect(manageToken("one")).not.toBe(manageToken("two")); expect(isToken(manageToken("one"))).toBe(true);
  });
});
