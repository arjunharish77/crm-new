import { describe, expect, it } from "vitest";
import { getCountries, getExampleNumber } from "libphonenumber-js/max";
import examples from "libphonenumber-js/examples.mobile.json";
import { botDialRefusal, botMayDial } from "@/lib/server/voice-bot-dial-rule";
import { DEFAULT_VOICE_BOT_CONFIG, voiceBotConfigSchema } from "@/lib/voice-bot-config";

// SVC-05 (January 2027 audit): where a voice bot may call. Its own country, the countries an admin added,
// never a premium-rate or special number. The calling paths are checked in scripts/voice-bot-limits-smoke.ts.

const OK = "ok", FAR = "OTHER_COUNTRY", SPECIAL = "SPECIAL_NUMBER", NONE = "NOT_A_NUMBER";
const answer = (number: string, own: string, extra: string[] = []) => {
    const result = botMayDial(number, own as never, extra);
    return result.allowed ? OK : result.reason;
};

describe("where a voice bot may call", () => {
    // number, what it is, for a workspace in India, for one in the UK
    it.each([
        ["+919876543210", "Indian mobile", OK, FAR],
        ["+911123456789", "Indian landline", OK, FAR],
        ["+911800123456", "Indian toll-free (1800)", OK, FAR],
        ["+911900123456", "Indian 1900 number", NONE, NONE],
        ["+9118601234567", "Indian 1860 (shared cost)", SPECIAL, SPECIAL],
        ["+911861234567890", "Indian 186 (premium)", SPECIAL, SPECIAL],
        ["+12125551234", "US", FAR, FAR],
        ["+14165551234", "Canada", FAR, FAR],
        ["+18765551234", "Jamaica, which shares +1", FAR, FAR],
        ["+447400123456", "UK mobile", FAR, OK],
        ["+442079460958", "UK landline", FAR, OK],
        ["+447781123456", "Guernsey mobile, which shares +44", FAR, FAR],
        ["+449098790123", "UK 09 premium", SPECIAL, SPECIAL],
        ["+448431234567", "UK 084", SPECIAL, SPECIAL],
        ["+447012345678", "UK 070 personal number", SPECIAL, SPECIAL],
        ["+443001234567", "UK 03 company number", SPECIAL, SPECIAL],
        ["+19002345678", "US 900 premium", SPECIAL, SPECIAL],
        ["+881631012345", "satellite +881", SPECIAL, SPECIAL],
        ["+88216612345", "international network +882", SPECIAL, SPECIAL],
        ["+883510012345", "international network +883", SPECIAL, SPECIAL],
        ["+8707731112345", "satellite +870, which the library can't read", SPECIAL, SPECIAL],
        ["+80012345678", "international toll-free +800", SPECIAL, SPECIAL],
        ["+9607712345", "Maldives", FAR, FAR],
        ["+37120000000", "Latvia", FAR, FAR],
        ["+79161234567", "Russia", FAR, FAR],
        ["+77012345678", "Kazakhstan, which shares +7", FAR, FAR],
        ["+91", "a calling code alone", NONE, NONE],
        ["", "nothing", NONE, NONE],
        ["hello", "words", NONE, NONE],
    ])("%s (%s): India %s, UK %s", (number, _what, india, uk) => {
        expect(answer(number, "IN")).toBe(india);
        expect(answer(number, "GB")).toBe(uk);
    });

    it("an added country is called, by country and not by its calling code", () => {
        expect(answer("+12125551234", "IN", ["US"])).toBe(OK);
        expect(answer("+14165551234", "IN", ["US"])).toBe(FAR);
        expect(answer("+18765551234", "IN", ["US", "CA"])).toBe(FAR);
        expect(answer("+18765551234", "IN", ["JM"])).toBe(OK);
        expect(answer("+77012345678", "IN", ["RU"])).toBe(FAR);
        expect(answer("+447781123456", "IN", ["GB"])).toBe(FAR);
        expect(answer("+37120000000", "GB", ["LV", "MV"])).toBe(OK);
        expect(answer("+9607712345", "GB", ["LV", "MV"])).toBe(OK);
        // The own country stays on, whatever was added.
        expect(answer("+919876543210", "IN", ["US"])).toBe(OK);
    });

    it("premium and special numbers are refused in an added country too", () => {
        expect(answer("+449098790123", "IN", ["GB"])).toBe(SPECIAL);
        expect(answer("+19002345678", "IN", ["US"])).toBe(SPECIAL);
        expect(answer("+37190000000", "IN", ["LV"])).toBe(SPECIAL);
    });

    it("a toll-free number shared by several countries goes with any of them", () => {
        expect(answer("+18002345678", "CA")).toBe(OK);
        expect(answer("+18002345678", "IN", ["JM"])).toBe(OK);
        expect(answer("+18002345678", "IN")).toBe(FAR);
    });

    it("a range shared with a neighbour goes with either of them", () => {
        // The library reads these as the bigger country; they are just as valid in the territory.
        const shared: Array<[string, string, string]> = [["+447924123456", "IM", "GB"], ["+590690001234", "MF", "GP"], ["+590690001234", "BL", "GP"], ["+358412345678", "AX", "FI"], ["+61412345678", "CX", "AU"], ["+212650123456", "EH", "MA"], ["+4741234567", "SJ", "NO"], ["+393123456789", "VA", "IT"]];
        for (const [number, territory, neighbour] of shared) {
            expect(answer(number, "IN", [territory]), `${number} with ${territory}`).toBe(OK);
            expect(answer(number, "IN", [neighbour]), `${number} with ${neighbour}`).toBe(OK);
            expect(answer(number, territory), `${number} at home in ${territory}`).toBe(OK);
            expect(answer(number, "IN"), number).toBe(FAR);
        }
        // Only the shared ranges: a number of Guernsey alone stays Guernsey's, and premium stays refused.
        expect(answer("+447781123456", "IN", ["GB", "IM"])).toBe(FAR);
        expect(answer("+449098790123", "IN", ["IM", "GG"])).toBe(SPECIAL);
    });

    it("every country's own mobile numbers can be called from that country", () => {
        const refused = getCountries().filter((code) => { const example = getExampleNumber(code, examples); return example && answer(example.number, code) !== OK; });
        expect(refused).toEqual([]);
    });

    it("a number without its country code is read as the workspace's own", () => {
        expect(answer("9876543210", "IN")).toBe(OK);
        expect(answer("07400 123456", "GB")).toBe(OK);
    });

    it("the reason is a sentence an admin can read", () => {
        expect(botDialRefusal("+447400123456", "IN", [])).toEqual({ reason: FAR, message: "This number is in the United Kingdom, and this bot only calls India." });
        expect(botDialRefusal("+37120000000", "IN", ["GB"])?.message).toBe("This number is in Latvia, and this bot only calls India and the United Kingdom.");
        expect(botDialRefusal("+37120000000", "IN", ["GB", "US", "AE", "SG"])?.message).toBe("This number is in Latvia, and this bot only calls India and 4 other countries.");
        expect(botDialRefusal("+449098790123", "GB", [])?.message).toBe("This is a premium-rate or special number. Bots never call those.");
        expect(botDialRefusal("12", "IN", [])?.message).toBe("This isn't a phone number a bot can call.");
        expect(botDialRefusal("+919876543210", "IN", [])).toBeNull();
    });

    it("the bot's settings hold the added countries; an old bot has none", () => {
        expect(DEFAULT_VOICE_BOT_CONFIG.callCountries).toEqual([]);
        expect(voiceBotConfigSchema.parse({ persona: "An older bot", dailyLimit: 20 }).callCountries).toEqual([]);
        expect(voiceBotConfigSchema.parse({ callCountries: ["AE", "GB", "AE"] }).callCountries).toEqual(["AE", "GB"]);
        for (const wrong of [["XX"], ["in"], ["India"], "IN", [44]]) expect(voiceBotConfigSchema.safeParse({ callCountries: wrong }).success).toBe(false);
    });
});
