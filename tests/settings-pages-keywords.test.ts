import { describe, expect, it } from "vitest";
import { SETTINGS_PAGES } from "@/lib/settings-pages";

describe("settings search keywords", () => {
    const phone = SETTINGS_PAGES.find((page) => page.title === "Phone system");

    it("Phone system does not promise providers that have no connector", () => {
        expect(phone).toBeDefined();
        const words = (phone?.keywords ?? []).map((word) => word.toLowerCase());
        expect(words).not.toContain("exotel");
        expect(words).not.toContain("twilio");
    });

    it("Phone system is found by the custom connector words", () => {
        const words = phone?.keywords ?? [];
        for (const word of ["plivo", "custom connector", "dialler", "click to call", "call updates", "agent panel"]) expect(words).toContain(word);
    });

    it("no settings page lists exotel or twilio anywhere", () => {
        const offenders = SETTINGS_PAGES.filter((page) => (page.keywords ?? []).some((word) => /exotel|twilio/i.test(word))).map((page) => page.title);
        expect(offenders).toEqual([]);
    });
});
