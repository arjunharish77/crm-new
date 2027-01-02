import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The codes of a portal (audit of January 2027, AUTH-19 and ATK-06): wrong ones are counted for the address they are for,
// and paid ones go to the workspace's own countries out of one budget. Real database and Redis: scripts/portal-codes-smoke.ts.
const database = vi.hoisted(() => ({ rows: [] as Array<Record<string, any>>, countries: [] as string[], testers: true }));
const sent = vi.hoisted(() => ({ codes: [] as string[], by: [] as string[], told: [] as Array<Record<string, any>> }));
const counts = vi.hoisted(() => ({ keys: new Map<string, number>() }));
vi.mock("@/lib/server/rate-limit", () => {
  const look = (key: string, limit: number, add: number) => { const count = (counts.keys.get(key) ?? 0) + add; if (add) counts.keys.set(key, count); return { allowed: add ? count <= limit : count < limit, remaining: Math.max(0, limit - count), resetSeconds: 30 }; };
  return {
    checkRateLimit: async ({ key, limit }: { key: string; limit: number }) => look(key, limit, 1), peekRateLimit: async ({ key, limit }: { key: string; limit: number }) => look(key, limit, 0),
    giveBackRateLimit: async (key: string) => { counts.keys.set(key, Math.max(0, (counts.keys.get(key) ?? 0) - 1)); },
  };
});
vi.mock("@/lib/server/communications", () => ({ isSuppressed: async () => false }));
vi.mock("@/lib/server/comm-emergency-stop", () => ({ isCommunicationEmergencyStopActive: async () => false }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: async (input: Record<string, any>) => { sent.told.push(input); } }));
vi.mock("@/lib/server/sms/code", () => ({ sendSmsCode: async ({ code }: { code: string }) => { sent.codes.push(code); sent.by.push("SMS"); return { ok: true }; } }));
vi.mock("@/lib/server/whatsapp/access", () => ({ whatsAppState: async () => "OFF" }));
vi.mock("@/lib/server/whatsapp/connections", () => ({})); vi.mock("@/lib/server/whatsapp/meta-client", () => ({})); vi.mock("@/lib/server/whatsapp/templates", () => ({}));
vi.mock("@/lib/server/usage-limits", () => ({ UsageLimitError: class extends Error {}, reserveMonthlyMessage: async () => true }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: async () => "IN" }));
vi.mock("@/lib/server/portals/mail", () => ({ sendPortalMail: async ({ text }: { text: string }) => { sent.codes.push(/code is (\d{6})/.exec(text)![1]); sent.by.push("EMAIL"); return true; } }));
vi.mock("@/lib/server/portals/site", async () => { const { createHash } = await import("node:crypto"); return { hashToken: (value: string) => createHash("sha256").update(value).digest("hex"), isTester: async () => database.testers }; });
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_who: unknown, work: (tx: unknown) => unknown) => work({}) }));
vi.mock("@/lib/db/query", () => ({
  query: async () => [{ id: "admin-1" }],
  queryOne: async (sql: string, values: any[]) => {
    if (sql.includes('"PublicEntrySettings"')) return { codeCountries: database.countries };
    const row = database.rows.find((entry) => entry.challengeHash === values[3] && values[4].includes(entry.purpose));
    if (!row || row.usedAt || row.attempts >= values[5]) return null;
    row.attempts += 1; return { ...row };
  },
  execute: async (sql: string, values: any[]) => {
    if (sql.startsWith("insert")) { const [id, , , , purpose, channel, destination, accountId, codeHash, challengeHash] = values; database.rows.push({ id, purpose, channel, destination, accountId, codeHash, challengeHash, context: {}, attempts: 0, usedAt: null }); return 1; }
    const at = database.rows.findIndex((row) => row.id === values[1]);
    if (at < 0) return 0;
    if (sql.startsWith("delete")) database.rows.splice(at, 1); else database.rows[at].usedAt = new Date();
    return 1;
  },
}));
import { askForCode, knownBrowser, takeCode } from "@/lib/server/portals/codes";

const site = { tenantId: "workspace", portalId: "portal-1", isTest: false, portal: { id: "portal-1", name: "Apply" }, document: { site: { title: "Apply" } }, settings: { messages: {}, signIn: { mode: "EITHER", phoneChannel: "SMS" } } } as any;
let visits = 0;
const somewhere = () => `198.51.${Math.floor((visits += 1) / 250)}.${visits % 250}`;
const ask = async (destination: string, more: object = {}) => { const { challenge } = await askForCode(site, { channel: destination.includes("@") ? "EMAIL" : "SMS", destination, purpose: "SIGN_IN", ip: somewhere(), ...more }); return { challenge, code: sent.codes.at(-1)! }; };
const other = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
const refusal = async (work: Promise<unknown>) => { try { await work; } catch (error) { const { code, message, status } = error as { code: string; message: string; status: number }; return { code, message, status }; } return null; };
const type = (challenge: string, code: string, from?: { ip: string; browser: string | null }) => takeCode(site, challenge, code, ["SIGN_IN"], from ?? { ip: somewhere(), browser: null });
/** So many wrong codes for this address, each code in a browser of its own, four tries each. */
async function guess(address: string, wrong: number) {
  const answers: Array<Awaited<ReturnType<typeof refusal>>> = [];
  while (answers.length < wrong) { const { challenge, code } = await ask(address); for (let turn = 0; turn < 4 && answers.length < wrong; turn += 1) answers.push(await refusal(type(challenge, other(code)))); }
  return answers;
}
beforeEach(() => { process.env.JWT_SECRET ||= randomBytes(32).toString("hex"); Object.assign(database, { rows: [], countries: [], testers: true }); Object.assign(sent, { codes: [], by: [], told: [] }); counts.keys.clear(); });

describe("wrong codes for one address", () => {
  const STOPPED = { code: "TOO_MANY_WRONG", status: 429, message: "Too many wrong codes were typed for this email address or phone number. Please try again tomorrow." };
  it("end at fifteen a day, whatever number of codes and browsers was used", async () => {
    const spare = await ask("asha@example.com"), answers = await guess("asha@example.com", 15);
    expect(answers.slice(0, 14).every((answer) => answer?.code === "CODE_WRONG")).toBe(true); expect(answers[14]).toEqual(STOPPED);
    // The right code hears exactly what a wrong one does, and no new code goes out.
    expect(await refusal(type(spare.challenge, spare.code))).toEqual(STOPPED); expect(await refusal(type(spare.challenge, other(spare.code)))).toEqual(STOPPED);
    const before = sent.codes.length; expect(await refusal(ask("asha@example.com"))).toEqual(STOPPED); expect(sent.codes).toHaveLength(before);
    // Nobody else is held up.
    const mina = await ask("mina@example.com"); expect((await type(mina.challenge, mina.code)).destination).toBe("mina@example.com");
  });
  it("don't count right ones", async () => {
    for (let turn = 0; turn < 20; turn += 1) { counts.keys.forEach((_count, key) => { if (!key.startsWith("code-wrong")) counts.keys.delete(key); }); const { challenge, code } = await ask("asha@example.com"); await type(challenge, code); }
    expect([...counts.keys].filter(([key, count]) => key.startsWith("code-wrong") && count > 0)).toEqual([]);
  });
  it("don't keep the person out of a browser that proved the address before", async () => {
    const browser = knownBrowser(site, "asha@example.com");
    await guess("asha@example.com", 15);
    const mine = await ask("asha@example.com", { browser }), from = { ip: somewhere(), browser };
    expect((await refusal(type(mine.challenge, other(mine.code), from)))?.code).toBe("CODE_WRONG"); expect((await type(mine.challenge, mine.code, from)).destination).toBe("asha@example.com");
    // It is good for that address on that portal only, and nobody can make one up.
    for (const wrong of [knownBrowser(site, "mina@example.com"), knownBrowser({ ...site, portalId: "portal-2" }, "asha@example.com"), `${browser.slice(0, -10)}${"x".repeat(10)}`, "x".repeat(65)]) expect(await refusal(ask("asha@example.com", { browser: wrong }))).toEqual(STOPPED);
  });
  it("end for a known browser as well, in a count of its own", async () => {
    const browser = knownBrowser(site, "asha@example.com"), from = { ip: "192.0.2.9", browser };
    let last: Awaited<ReturnType<typeof refusal>> = null;
    for (let code = 0; code < 4; code += 1) { const mine = await ask("asha@example.com", { browser }); for (let turn = 0; turn < 4; turn += 1) last = await refusal(type(mine.challenge, other(mine.code), from)); }
    expect(last).toEqual(STOPPED); expect((await ask("asha@example.com")).challenge).toBeTruthy();
  });
  it("end for a connection that types them for many addresses, for an hour", async () => {
    let last: Awaited<ReturnType<typeof refusal>> = null;
    for (let person = 0; person < 13; person += 1) { const { challenge, code } = await ask(`p${person}@example.com`); for (let turn = 0; turn < 4; turn += 1) last = await refusal(type(challenge, other(code), { ip: "192.0.2.77", browser: null })); }
    expect(last).toMatchObject({ code: "TOO_MANY_WRONG", message: "Too many wrong codes were typed from this connection. Please try again in an hour." });
    const mine = await ask("asha@example.com"); expect(await type(mine.challenge, mine.code)).toBeTruthy();
  });
});

describe("codes by phone", () => {
  it("go to the workspace's own country and those an admin added, and the refusal names email", async () => {
    expect(await refusal(ask("+14155552671"))).toMatchObject({ status: 400, code: "OTHER_COUNTRY", message: "We can only send codes to phone numbers in India. Use your email address instead." });
    expect(sent.codes).toHaveLength(0); expect(counts.keys.size).toBe(0);
    // Somebody who adds a phone number to their account needs a number and not another email address.
    expect(await refusal(ask("+14155552671", { purpose: "ADD_CONTACT" }))).toMatchObject({ message: "We can only send codes to phone numbers in India." });
    database.countries = ["US"]; await ask("+14155552671"); await ask("+919800000101"); expect(sent.by).toEqual(["SMS", "SMS"]);
  });
  it("come out of the workspace's one budget, and the admins hear once when it is used up", async () => {
    for (let number = 0; number < 60; number += 1) await ask(`+9198000001${String(number).padStart(2, "0")}`);
    for (let turn = 0; turn < 3; turn += 1) expect(await refusal(ask("+919800000999"))).toMatchObject({ status: 429, message: "We can't send any more codes by SMS or WhatsApp at the moment. Use your email address instead." });
    expect(sent.codes).toHaveLength(60); expect(counts.keys.get("booking-code:paid-hour:workspace")).toBeGreaterThanOrEqual(60);
    expect(sent.told).toHaveLength(1); expect(sent.told[0]).toMatchObject({ userId: "admin-1", category: "SECURITY" }); expect(JSON.stringify(sent.told)).not.toMatch(/98000|example/);
    await ask("asha@example.com"); expect(sent.by.at(-1)).toBe("EMAIL");
  });
  it("don't use up the budget when nobody gets one", async () => {
    database.testers = false;
    expect(await refusal(askForCode({ ...site, isTest: true }, { channel: "SMS", destination: "+919800000101", purpose: "SIGN_IN", ip: somewhere() }))).toMatchObject({ code: "TESTERS_ONLY" });
    expect([...counts.keys.keys()].filter((key) => key.includes("paid"))).toEqual([]);
  });
});
