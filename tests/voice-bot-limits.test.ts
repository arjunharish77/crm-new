import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// SVC-05 and SVC-06: who may see and change the bot minutes a day, what "Call my phone" tells a person whose number is refused,
// and the two places on screen. What the limits do to calls: scripts/voice-bot-limits-smoke.ts.
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const minutes = vi.hoisted(() => ({ botMinutesToday: vi.fn(), saveBotMinutesPerDay: vi.fn() }));
const calls = vi.hoisted(() => ({ queueTestPhoneCall: vi.fn(), dispatchVoiceBotCalls: vi.fn(async () => ({ placed: 0 })) }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/voice-bot-minutes", () => minutes);
vi.mock("@/lib/server/voice-bot-calls", () => calls);

import { GET, PUT } from "@/app/api/voice-bots/limits/route";
import { PATCH as patchBot } from "@/app/api/voice-bots/[id]/route";
import { POST as testPhone } from "@/app/api/voice-bots/[id]/test-phone/route";
import { CallingPanel } from "@/components/voice-bots/builder/calling-panel";
import { BotMinutesSection } from "@/components/voice-bots/limits-panel";
import { DEFAULT_VOICE_BOT_CONFIG } from "@/lib/voice-bot-config";

const person = (level: string) => ({ id: "u1", tenantId: "t1", role: { permissions: { modules: { voiceBots: level } } } });
const incoming = { perDay: 600, usedToday: 90, runningToday: 0 };
const send = (method: string, body?: unknown) => new Request("http://localhost/api/voice-bots/limits", { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
const params = { params: Promise.resolve({ id: "bot-1" }) };

beforeEach(() => {
    vi.clearAllMocks();
    minutes.botMinutesToday.mockResolvedValue({ perDay: 600, usedToday: 12.5, runningToday: 0, incoming });
    minutes.saveBotMinutesPerDay.mockResolvedValue({ perDay: 900, usedToday: 12.5, runningToday: 0, incoming });
});

describe("/api/voice-bots/limits", () => {
    it("somebody who manages voice bots sees and changes the minutes", async () => {
        auth.requireCurrentUser.mockResolvedValue(person("full"));
        expect(await (await GET(send("GET"))).json()).toEqual({ perDay: 600, usedToday: 12.5, runningToday: 0, incoming });
        expect((await PUT(send("PUT", { perDay: 900 }))).status).toBe(200);
        expect(minutes.saveBotMinutesPerDay).toHaveBeenCalledWith(expect.objectContaining({ id: "u1" }), { perDay: 900, incomingPerDay: undefined });
    });

    it("the minutes of incoming calls are a limit of their own", async () => {
        auth.requireCurrentUser.mockResolvedValue(person("full"));
        expect((await PUT(send("PUT", { incomingPerDay: 300 }))).status).toBe(200);
        expect(minutes.saveBotMinutesPerDay).toHaveBeenCalledWith(expect.objectContaining({ id: "u1" }), { perDay: undefined, incomingPerDay: 300 });
    });

    it("the Use level, which may start calls, can't change the minutes or a bot's countries", async () => {
        for (const level of ["write", "read", "none"]) {
            auth.requireCurrentUser.mockResolvedValue(person(level));
            expect((await GET(send("GET"))).status).toBe(403);
            expect((await PUT(send("PUT", { perDay: 10_000 }))).status).toBe(403);
            expect((await patchBot(send("PATCH", { config: { callCountries: ["GB"] } }), params)).status).toBe(403);
        }
        expect(minutes.saveBotMinutesPerDay).not.toHaveBeenCalled();
    });

    it("minutes outside 10 to 10,000 get a plain answer", async () => {
        auth.requireCurrentUser.mockResolvedValue(person("full"));
        minutes.saveBotMinutesPerDay.mockRejectedValue(new Error("VOICE_BOT_MINUTES_INVALID"));
        const response = await PUT(send("PUT", { perDay: 5 }));
        expect([response.status, (await response.json()).message]).toEqual([400, "Set the bot minutes a day to a whole number from 10 to 10,000."]);
    });
});

describe("Call my phone", () => {
    it("says in words why a number is refused", async () => {
        auth.requireCurrentUser.mockResolvedValue(person("full"));
        calls.queueTestPhoneCall.mockRejectedValue(Object.assign(new Error("VOICE_BOT_CALL_NUMBER_REFUSED"), { detail: "This number is in Latvia, and this bot only calls India." }));
        const response = await testPhone(send("POST", { phone: "+37120000000" }), params);
        expect([response.status, (await response.json()).message]).toEqual([400, "This number is in Latvia, and this bot only calls India."]);
    });
});

describe("the screens", () => {
    it("the Calling tab has the countries, the own one always on, and points to the minutes of all bots", () => {
        const html = renderToStaticMarkup(createElement(CallingPanel, { config: { ...DEFAULT_VOICE_BOT_CONFIG, callCountries: ["GB", "AE"] }, update: () => undefined, numbers: [], timeError: null }));
        expect(html).toContain('id="calling-countries"');
        expect(html).toContain("always on");
        expect(html).toContain("United Kingdom, United Arab Emirates");
        expect(html).toContain("Premium-rate and special numbers are never called");
        expect(html).toContain('href="/dashboard/voice-bots?tab=limits"');
    });

    it("the Limits tab shows today's minutes", () => {
        const html = renderToStaticMarkup(createElement(BotMinutesSection, { direction: "OUT", minutes: { perDay: 600, usedToday: 150, runningToday: 8 }, draft: "600", error: null, onDraft: () => undefined }));
        expect(html).toContain("150 of 600 minutes (25%)");
        expect(html).toContain("Up to 8 more minutes are held for calls running now.");
        expect(html).toContain('aria-valuenow="25"');
        expect(html).toContain("Waiting calls go out on the next calling day.");
        expect(html).not.toContain("still answered");
    });

    it("and those of the calls bots answer, with what one caller may do", () => {
        const html = renderToStaticMarkup(createElement(BotMinutesSection, { direction: "IN", minutes: incoming, draft: "600", error: null, onDraft: () => undefined }));
        expect(html).toContain('id="bot-minutes-incoming"');
        expect(html).toContain("90 of 600 minutes (15%)");
        expect(html).toContain("go to your people");
        expect(html).toContain("5 calls an hour and 15 a day");
    });

    it("no text promises tomorrow, and only a call that wasn't made has its reason in the error colour", () => {
        for (const file of ["src/components/voice-bots/limits-panel.tsx", "src/lib/server/voice-bot-minutes.ts"]) expect(readFileSync(file, "utf8"), file).not.toMatch(/tomorrow/i);
        expect(readFileSync("src/components/voice-bots/builder/calls-panel.tsx", "utf8")).toContain('call.status === "BLOCKED" ? "text-destructive" : "text-muted-foreground")}>{call.blockedReason}');
    });
});
