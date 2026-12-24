import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_VOICE_BOT_CONFIG, VOICE_BOT_STT_OPTIONS, voiceBotConfigSchema } from "@/lib/voice-bot-config";
import { callStartLanguage, detectLanguage } from "@/lib/voice-bot-language";
import { meterName, silentWav, usageMeter, VOICE_PROVIDERS } from "@/lib/server/voice-providers";
import { cannedLines } from "@/lib/server/voice-bot-sessions";

// Voice bot review, 22 Dec 2026 (decision 36): the per-bot speech-to-text choice (Groq Whisper or
// Sarvam), Sarvam as a provider, the "please repeat" line, and starting a call in the language its
// opening line is written in (the 28 Oct test call greeted in English with the Hindi voice).
describe("speech-to-text choice", () => {
    it("defaults to Groq Whisper, so existing bots keep working unchanged", () => {
        expect(DEFAULT_VOICE_BOT_CONFIG.stt).toBe("groq-whisper");
        expect(voiceBotConfigSchema.parse({}).stt).toBe("groq-whisper");
    });

    it("accepts Sarvam and refuses anything else", () => {
        expect(voiceBotConfigSchema.parse({ stt: "sarvam" }).stt).toBe("sarvam");
        expect(voiceBotConfigSchema.safeParse({ stt: "deepgram" }).success).toBe(false);
        expect(VOICE_BOT_STT_OPTIONS.map((option) => option.value)).toEqual(["groq-whisper", "sarvam"]);
    });
});

describe("Sarvam as a provider", () => {
    it("is a provider whose usage has its own meter, with no free limit", () => {
        expect(VOICE_PROVIDERS).toContain("sarvam");
        expect(usageMeter("sarvam", { kind: "stt", audioSeconds: 4 })).toBe("sarvam-stt");
        expect(meterName("sarvam-stt")).toBe("Sarvam (hearing callers)");
        expect(usageMeter("groq", { kind: "stt", audioSeconds: 4 })).toBe("groq-whisper");
    });

    it("checks a key with a valid, silent WAV", () => {
        const wav = silentWav(0.25);
        expect(wav.subarray(0, 4).toString()).toBe("RIFF");
        expect(wav.subarray(8, 12).toString()).toBe("WAVE");
        expect(wav.readUInt32LE(24)).toBe(16000);
        expect(wav.length).toBe(44 + 4000 * 2);
        expect(wav.subarray(44).every((byte) => byte === 0)).toBe(true);
    });
});

describe("the please-repeat line", () => {
    it("exists in both languages, with the voice's grammatical gender in Hindi", () => {
        expect(cannedLines("hi", "female").repeat).toContain("पाई");
        expect(cannedLines("hi", "male").repeat).toContain("पाया");
        expect(cannedLines("en", "female").repeat).toBe("Sorry, I didn't catch that. Could you say it again?");
    });
});

describe("the language a line is written in", () => {
    // The same examples as voice-bot/tests/test_units.py::test_detects_hindi_hinglish_and_english,
    // so the CRM and the service judge text the same way.
    it("matches the voice bot service", () => {
        expect(detectLanguage("मुझे MBA के बारे में जानना है")).toBe("hi");
        expect(detectLanguage("haan ji mujhe fees batana")).toBe("hi");
        expect(detectLanguage("I want to know about the MBA fees")).toBe("en");
        expect(detectLanguage("main")).toBe("en");
        expect(detectLanguage("theek hai")).toBe("hi");
    });

    it("starts the call in the opening line's language when the bot speaks it", () => {
        const opening = "Hello, am I speaking with Asha? This is the admissions assistant calling about your enquiry. Do you have a minute to talk?";
        expect(callStartLanguage(opening, ["hi", "en"], "hi")).toBe("en"); // the 28 Oct call
        expect(callStartLanguage("Namaste, kya aapke paas do minute hain?", ["hi", "en"], "en")).toBe("hi");
        expect(callStartLanguage("नमस्ते, क्या आपके पास दो मिनट हैं?", ["hi", "en"], "en")).toBe("hi");
    });

    it("keeps the configured language when there's no choice to make", () => {
        expect(callStartLanguage("Hello there, thank you for your enquiry.", ["hi"], "hi")).toBe("hi");
        expect(callStartLanguage("", ["hi", "en"], "en")).toBe("en");
        expect(callStartLanguage("Hello there, thank you for your enquiry.", ["hi", "en"], "fr" as never)).toBe("en");
    });
});

describe("the four wave-F choices (decisions 37–40)", () => {
    const read = (path: string) => readFileSync(path, "utf8");

    it("37: a bot-dialled campaign shows the bot's retry rules instead of its own retry fields", () => {
        const page = read("src/app/dashboard/settings/calling/campaigns/page.tsx");
        const botBranch = page.indexOf('data-testid="campaign-bot-retries"');
        const retryFields = page.indexOf("<Label>Max attempts</Label>");
        expect(botBranch).toBeGreaterThan(-1);
        expect(page).toContain("{botDialled ? (");
        expect(page).toContain("retry rules.");
        expect(page).toContain("?tab=calling");
        expect(retryFields).toBeGreaterThan(botBranch); // the campaign's own fields are the people-dialled branch
    });

    it("38: a source belongs to one live bot (checked on going live and on saving a live bot)", () => {
        const bots = read("src/lib/server/voice-bots.ts");
        expect(bots).toContain("export async function enquirySourceConflict");
        expect(bots.match(/throw sourceTakenError\(conflict\)/g)?.length).toBe(2);
        expect(read("src/lib/server/voice-bot-route.ts")).toContain('code === "VOICE_BOT_SOURCE_TAKEN"');
    });

    it("39 and 40 stay as built: wait 1–14 days (default 3), campaigns feed 20 at a time", () => {
        expect(read("src/lib/repositories/automations-postgres.ts")).toContain("Math.min(14, Math.max(1, Number(nodeData.maxWaitDays) || 3))");
        expect(read("src/lib/server/voice-bot-calls.ts")).toContain("const CAMPAIGN_BATCH = 20;");
    });
});
