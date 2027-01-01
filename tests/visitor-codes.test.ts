import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The code engine behind booking pages, forms and portal enquiries (audit of January 2027, ATK-03). Booking's own rules:
// tests/booking-codes.test.ts. Against a real database: scripts/form-code-smoke.ts.
const database = vi.hoisted(() => ({ statements: [] as string[], rows: [] as Array<Record<string, any>>, countries: [] as string[] }));
const sent = vi.hoisted(() => ({ codes: [] as Array<{ by: string; code: string; template?: unknown }>, blocked: [] as string[] }));
const limits = vi.hoisted(() => ({ asked: {} as Record<string, number[]>, counts: new Map<string, number>() }));
vi.mock("@/lib/server/communications", () => ({ isSuppressed: async (_tenant: string, _channel: string, to: string) => sent.blocked.includes(to) }));
vi.mock("@/lib/server/comm-emergency-stop", () => ({ isCommunicationEmergencyStopActive: async () => false }));
vi.mock("@/lib/server/rate-limit", () => {
  // The wait of half a minute between two codes isn't looked at here.
  const look = (key: string, limit: number, windowSeconds: number, add: number) => { const count = (limits.counts.get(key) ?? 0) + add; if (add) limits.counts.set(key, count); return { allowed: windowSeconds === 30 || (add ? count <= limit : count < limit), remaining: Math.max(0, limit - count), resetSeconds: 30 }; };
  type Limit = { key: string; limit: number; windowSeconds: number };
  return {
    checkRateLimit: async ({ key, limit, windowSeconds }: Limit) => { limits.asked[key] = [limit, windowSeconds]; return look(key, limit, windowSeconds, 1); }, peekRateLimit: async ({ key, limit, windowSeconds }: Limit) => look(key, limit, windowSeconds, 0),
    giveBackRateLimit: async (key: string) => { limits.counts.set(key, Math.max(0, (limits.counts.get(key) ?? 0) - 1)); },
  };
});
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: async () => undefined }));
vi.mock("@/lib/server/sms/code", () => ({ sendSmsCode: async ({ code, templateId }: { code: string; templateId?: string }) => { sent.codes.push({ by: "SMS", code, template: templateId }); return { ok: true }; } }));
vi.mock("@/lib/server/portals/codes", () => ({ sendWhatsAppCode: async (_tenant: string, template: unknown, _to: string, code: string) => { sent.codes.push({ by: "WHATSAPP", code, template }); return true; } }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: async () => "IN" }));
vi.mock("@/lib/db/query", () => {
  const tableOf = (sql: string) => /"(BookingCode|VisitorCode)"/.exec(sql)?.[1], scopeOf = (sql: string) => /scope = '(\w+)'/.exec(sql)?.[1] ?? null;
  const find = (sql: string, [tenantId, placeId, challengeHash]: unknown[]) => database.rows.find((row) => row.table === tableOf(sql) && row.scope === scopeOf(sql) && row.tenantId === tenantId && row.placeId === placeId && row.challengeHash === challengeHash);
  return {
    query: async () => [],
    queryOne: async (sql: string, values: unknown[]) => {
      if (sql.includes('"PublicEntrySettings"')) return { codeCountries: database.countries };
      database.statements.push(sql);
      const row = find(sql, values);
      if (sql.startsWith("select")) return row?.usedAt ? row : null;
      if (!row || row.usedAt || row.attempts >= (values[3] as number)) return null;
      row.attempts += 1; return { ...row };
    },
    execute: async (sql: string, values: any[]) => {
      database.statements.push(sql);
      if (sql.startsWith("insert")) { const [id, tenantId, placeId, channel, destination, codeHash, challengeHash] = values; database.rows.push({ table: tableOf(sql), scope: /'(FORM|PORTAL)'/.exec(sql)?.[1] ?? null, id, tenantId, placeId, channel, destination, codeHash, challengeHash, attempts: 0, usedAt: null }); return 1; }
      const at = database.rows.findIndex((row) => row.table === tableOf(sql) && row.tenantId === values[0] && row.id === values[1]);
      if (at < 0) return 0;
      if (sql.startsWith("delete")) database.rows.splice(at, 1); else database.rows[at].usedAt = new Date();
      return 1;
    },
  };
});
import { codeCheckProblem, codeQuestions, HOURLY_LIMIT, hourlyLimitProblem, offeredWays, readCodeCheck, readHourlyLimit } from "@/lib/forms/code-check";
import { checkVisitorCode, sendVisitorCode, spendVisitorProof, type CodePlace } from "@/lib/server/visitor-codes/engine";
import { codeCountryRefusal } from "@/lib/server/visitor-codes/paid-codes";

const place = (kind: CodePlace["kind"], id = "same-id"): CodePlace => ({ kind, tenantId: "workspace", id });
const ask = (at: CodePlace, channel: "EMAIL" | "SMS" | "WHATSAPP" = "EMAIL", destination = channel === "EMAIL" ? "a@example.invalid" : "+919800000101") =>
  sendVisitorCode(at, { channel, destination, connection: "192.0.2.1" }, { smsTemplateId: "sms-template", whatsappTemplateId: "wa-template", email: async (_id, code) => { sent.codes.push({ by: "EMAIL", code }); return true; } });
beforeEach(() => { process.env.JWT_SECRET ||= randomBytes(32).toString("hex"); Object.assign(database, { statements: [], rows: [], countries: [] }); Object.assign(sent, { codes: [], blocked: [] }); limits.asked = {}; limits.counts.clear(); });

describe("one engine for booking pages, forms and portal enquiries", () => {
  it("keeps the codes of each apart, also under the same id", async () => {
    const challenge = await ask(place("FORM")), { code } = sent.codes[0];
    for (const kind of ["PORTAL", "BOOKING"] as const) await expect(checkVisitorCode(place(kind), challenge, code)).rejects.toMatchObject({ code: "CODE_ENDED" });
    await expect(checkVisitorCode(place("FORM", "another"), challenge, code)).rejects.toMatchObject({ code: "CODE_ENDED" });
    const proof = await checkVisitorCode(place("FORM"), challenge, code);
    expect(proof).toMatchObject({ channel: "EMAIL", destination: "a@example.invalid" });
    await spendVisitorProof({} as never, place("FORM"), proof);
    await expect(spendVisitorProof({} as never, place("FORM"), proof)).rejects.toMatchObject({ code: "CODE_ENDED" });
  });
  it("hashes the same numbers differently for each, and never stores them", async () => {
    await ask(place("FORM")); await ask(place("PORTAL")); await ask(place("BOOKING"));
    expect(database.rows.map(({ table, scope }) => [table, scope])).toEqual([["VisitorCode", "FORM"], ["VisitorCode", "PORTAL"], ["BookingCode", null]]);
    for (const { code } of sent.codes) expect(JSON.stringify(database.rows.map(({ codeHash, ...row }) => [codeHash.length, { ...row, id: "", challengeHash: "" }]))).not.toContain(code);
  });
  it("has one budget of paid codes for the workspace, whatever asked", async () => {
    const paid = async (kind: CodePlace["kind"]) => { limits.asked = {}; await ask(place(kind), "SMS"); return Object.entries(limits.asked).filter(([key]) => key.includes(":paid-")); };
    const booking = await paid("BOOKING");
    expect(booking.map(([, size]) => size)).toEqual([[60, 3600], [300, 86400]]); expect(booking.every(([key]) => key.endsWith(":workspace"))).toBe(true);
    expect(await paid("FORM")).toEqual(booking); expect(await paid("PORTAL")).toEqual(booking);
  });
  it("sends by the templates that were chosen", async () => {
    await ask(place("PORTAL"), "SMS"); await ask(place("PORTAL"), "WHATSAPP");
    expect(sent.codes.map(({ by, template }) => [by, template])).toEqual([["SMS", "sms-template"], ["WHATSAPP", "wa-template"]]);
  });
  it("sends nothing to a blocked number, and says nothing of it", async () => {
    sent.blocked = ["+919800000101"];
    expect(await ask(place("FORM"), "SMS")).toMatch(/^[\w-]{43}$/); expect(sent.codes).toHaveLength(0);
  });
  it("sends paid codes only to the workspace's own country and those an admin added", async () => {
    expect(await codeCountryRefusal("workspace", "+919800000101")).toBeNull();
    expect(await codeCountryRefusal("workspace", "+14155552671")).toBe("We can only send codes to phone numbers in India.");
    database.countries = ["US"];
    expect(await codeCountryRefusal("workspace", "+14155552671")).toBeNull();
    expect(await codeCountryRefusal("workspace", "+447400123456")).toBe("We can only send codes to phone numbers in India and United States.");
  });
});
// One address could be guessed two hundred times a day, with a new code after every five tries (AUTH-19).
describe("wrong codes for one address", () => {
  const other = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0"), from = (connection: string) => sendVisitorCode(place("FORM"), { channel: "EMAIL", destination: "a@example.invalid", connection }, { email: async (_id, code) => { sent.codes.push({ by: "EMAIL", code }); return true; } });
  const STOPPED = { code: "TOO_MANY_WRONG", status: 429, message: "Too many wrong codes were typed for this email address or phone number. Please try again tomorrow." };
  it("stop it for the day after 15, whatever number of codes, and a right one is refused with the same words", async () => {
    const spare = await from("192.0.2.9"), right = sent.codes[0].code;
    let challenge = "";
    for (let turn = 1; turn <= 15; turn += 1) {
      if (turn % 5 === 1) challenge = await from(`192.0.2.${turn}`);
      await expect(checkVisitorCode(place("FORM"), challenge, other(sent.codes.at(-1)!.code))).rejects.toMatchObject(turn === 15 ? STOPPED : turn % 5 === 0 ? { code: "CODE_ENDED" } : { code: "CODE_WRONG" });
    }
    await expect(checkVisitorCode(place("FORM"), spare, right)).rejects.toMatchObject(STOPPED);
    const before = sent.codes.length;
    await expect(from("192.0.2.50")).rejects.toMatchObject(STOPPED); expect(sent.codes).toHaveLength(before);
    // Another form isn't touched, so nobody can shut an address out everywhere.
    const elsewhere = await ask(place("FORM", "another"));
    expect(await checkVisitorCode(place("FORM", "another"), elsewhere, sent.codes.at(-1)!.code)).toMatchObject({ destination: "a@example.invalid" });
  });
  it("aren't used up by right ones", async () => {
    for (let turn = 0; turn < 18; turn += 1) { const challenge = await from(`192.0.2.${turn}`); expect(await checkVisitorCode(place("FORM"), challenge, sent.codes.at(-1)!.code)).toBeTruthy(); }
  });
});
describe("the budget of paid codes", () => {
  it("refuses with a way that still works, where there is one", async () => {
    const sms = (orEmail: boolean, turn: number) => sendVisitorCode(place("FORM"), { channel: "SMS", destination: `+9198000${String(turn).padStart(5, "0")}`, connection: `192.0.2.${turn}` }, { orEmail, email: async () => true });
    for (let turn = 0; turn < 60; turn += 1) await sms(true, turn);
    await expect(sms(true, 61)).rejects.toMatchObject({ status: 429, message: "We can't send any more codes by SMS or WhatsApp at the moment. Use your email address instead." });
    await expect(sms(false, 62)).rejects.toMatchObject({ status: 429, message: "We can't send any more codes by SMS or WhatsApp at the moment. Please try again later." });
  });
});

describe("the setting of a form", () => {
  const EMAIL = { id: "e", label: "Email", type: "EMAIL", mapping: "lead.email" }, PHONE = { id: "p", label: "Phone", type: "PHONE", mapping: "lead.phone" }, ready = { EMAIL: true, SMS: false, WHATSAPP: false }, always = { codeCheck: { mode: "ALWAYS" } };
  const hidden = { logic: { action: "SHOW", fieldId: "x", operator: "equals", value: "1" } } as const;
  it("is Off for anything that isn't understood", () => { for (const value of [undefined, null, "ALWAYS", { mode: "always" }, { mode: 1 }]) expect(readCodeCheck(value)).toEqual({ mode: "OFF", ways: [] }); });
  it("only counts a question that everybody sees and that fills the lead's own email or phone", () => {
    const asks = (layout: object) => { const found = codeQuestions(layout as never); return [found.email?.id ?? null, found.phone?.id ?? null]; };
    expect(asks({ fields: [EMAIL, PHONE] })).toEqual(["e", "p"]);
    expect(asks({ fields: [{ ...EMAIL, ...hidden }, { ...PHONE, type: "HIDDEN" }] })).toEqual([null, null]);
    expect(asks({ fields: [{ ...EMAIL, mapping: "lead.parentEmail" }, { ...PHONE, mapping: undefined, label: "Second number", id: "other" }] })).toEqual([null, null]);
    expect(asks({ tabs: [{ id: "one" }, { id: "two", ...hidden }], fields: [{ ...EMAIL, tabId: "two" }, { ...PHONE, tabId: "one" }] })).toEqual([null, "p"]);
  });
  it("can't be Always without a way that works, and says why", () => {
    expect(codeCheckProblem({ fields: [EMAIL] }, always, ready)).toBeNull();
    expect(codeCheckProblem({ fields: [] }, always, ready)).toMatch(/no email or phone question/);
    expect(codeCheckProblem({ fields: [PHONE] }, always, ready)).toMatch(/SMS or WhatsApp yet/);
    expect(codeCheckProblem({ fields: [EMAIL, PHONE] }, { codeCheck: { mode: "ALWAYS", ways: ["SMS"] } }, ready)).toMatch(/None of the ways/);
    expect(codeCheckProblem({ fields: [] }, { codeCheck: { mode: "OFF" } }, ready)).toBeNull();
  });
  it("offers what was chosen, else email, else what works", () => {
    expect(offeredWays({ mode: "OFF", ways: ["SMS"] }, ["EMAIL", "SMS"])).toEqual(["SMS"]); expect(offeredWays({ mode: "OFF", ways: [] }, ["EMAIL", "SMS"])).toEqual(["EMAIL"]);
    expect(offeredWays({ mode: "ALWAYS", ways: ["WHATSAPP"] }, ["SMS"])).toEqual(["SMS"]); expect(offeredWays({ mode: "OFF", ways: [] }, [])).toEqual([]);
  });
  it("starts with 2,000 entries an hour and ends at 10,000", () => {
    for (const value of [undefined, null, "", 0, -5, "many"]) expect(readHourlyLimit(value)).toBe(HOURLY_LIMIT.start);
    expect(readHourlyLimit(50)).toBe(50); expect(readHourlyLimit(1e9)).toBe(10_000);
    expect(hourlyLimitProblem(null)).toBeNull(); expect(hourlyLimitProblem(1.5)).toMatch(/whole number/); expect(hourlyLimitProblem(10_001)).toMatch(/10,000/);
  });
});
