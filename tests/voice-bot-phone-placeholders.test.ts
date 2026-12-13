import { describe, expect, it } from "vitest";
import { STANDARD_CALLER_DETAILS, voiceBotConfigSchema } from "@/lib/voice-bot-config";
import { findMalformedPlaceholders, findPlaceholders, placeholdersOutsideDetails, renderPlaceholders } from "@/lib/voice-bot-placeholders";

describe("voice-bot phone placeholders", () => {
    const text = "I'll text {{lead.phone.national|your number}}; your counsellor is on {{owner.phone}}.";
    it("accepts phone variants", () => {
        expect(findMalformedPlaceholders(text)).toEqual([]);
        expect(findMalformedPlaceholders("{{lead.phone.fax}}")).toEqual(["{{lead.phone.fax}}"]);
    });
    it("reports the full key and the base field", () => {
        expect(findPlaceholders("{{lead.phone.national|x}} {{lead.phone}}")).toEqual([
            { token: "{{lead.phone.national|x}}", key: "lead.phone.national", field: "lead.phone", fallback: "x" },
            { token: "{{lead.phone}}", key: "lead.phone", field: "lead.phone", fallback: null },
        ]);
    });
    it("a variant is allowed when its phone field is a caller detail", () => {
        expect(placeholdersOutsideDetails(text, ["lead.phone"])).toEqual(["owner.phone"]);
        expect(placeholdersOutsideDetails(text, ["lead.phone", "owner.phone"])).toEqual([]);
    });
    it("renders variant values", () => {
        expect(renderPlaceholders(text, { "lead.phone.national": "9876543210", "owner.phone": "+91-9000000001" }))
            .toBe("I'll text 9876543210; your counsellor is on +91-9000000001.");
    });
    it("offers the owner phone as an opt-in caller detail", () => {
        expect(STANDARD_CALLER_DETAILS).toContainEqual({ key: "owner.phone", label: "Owner phone", group: "Owner" });
        expect(voiceBotConfigSchema.parse({}).callerDetails).toEqual(["lead.name", "owner.name"]);
    });
});
