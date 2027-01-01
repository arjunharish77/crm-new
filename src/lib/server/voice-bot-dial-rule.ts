import { getCountryCallingCode, parsePhoneNumberWithError } from "libphonenumber-js/max";
import { PHONE_COUNTRIES, isPhoneCountry, type CountryCode } from "@/lib/phone-client";

// Where a voice bot may call (owner, 1 Jan 2027): numbers of the workspace's own country, and of the countries
// an admin added to the bot. Premium-rate and special-service numbers are never called, in any country.
// Only the library's "max" data knows what kind of number it is ("min" doesn't), so this stays on the server.

export type BotDialRefusalReason = "OTHER_COUNTRY" | "SPECIAL_NUMBER" | "NOT_A_NUMBER";
export type BotDialAnswer = { allowed: true } | { allowed: false; reason: BotDialRefusalReason; country: CountryCode | null };

// Numbers that cost the caller more, or aren't somebody's phone. Personal numbers (UK 070, US 500) forward
// at a high rate and are a known way to earn from calls.
const SPECIAL_TYPES = new Set(["PREMIUM_RATE", "SHARED_COST", "UAN", "PAGER", "VOICEMAIL", "PERSONAL_NUMBER"]);
// Calling codes that belong to no country: international toll-free, shared cost, satellite, networks, premium rate.
const NO_COUNTRY = /^\+(800|808|870|878|881|882|883|888|979)/;

export function botMayDial(number: string, ownCountry: CountryCode, extraCountries: readonly string[] = []): BotDialAnswer {
    const typed = String(number ?? "").trim().replace(/^00/, "+");
    const refused = (reason: BotDialRefusalReason, country: CountryCode | null = null): BotDialAnswer => ({ allowed: false, reason, country });
    if (NO_COUNTRY.test(typed.replace(/[\s().-]/g, ""))) return refused("SPECIAL_NUMBER");
    let phone: ReturnType<typeof parsePhoneNumberWithError>;
    try {
        phone = parsePhoneNumberWithError(typed, { defaultCountry: ownCountry, extract: false });
    } catch {
        return refused("NOT_A_NUMBER");
    }
    if (phone.isNonGeographic()) return refused("SPECIAL_NUMBER");
    if (!phone.isValid()) return refused("NOT_A_NUMBER");
    const type = phone.getType();
    const country = phone.country ?? null;
    if (type && SPECIAL_TYPES.has(type)) return refused("SPECIAL_NUMBER", country);
    // By country, not by calling code: +1 is also the Caribbean, +7 also Kazakhstan, +44 also the Channel Islands.
    const allowed = [ownCountry, ...extraCountries.filter(isPhoneCountry)];
    if (country && allowed.includes(country)) return { allowed: true };
    // Some ranges belong to several countries (Isle of Man and UK mobiles, toll-free numbers of +1); the library names
    // only the biggest. The number is as good as an allowed country's own when it is valid there too.
    if (allowed.some((code) => isOrdinaryIn(code, phone))) return { allowed: true };
    return refused("OTHER_COUNTRY", country);
}

function isOrdinaryIn(code: CountryCode, phone: ReturnType<typeof parsePhoneNumberWithError>) {
    if (getCountryCallingCode(code) !== phone.countryCallingCode) return false;
    // The library checks a number against the country it carries, so this one is read again and given the other.
    const there = parsePhoneNumberWithError(phone.number);
    there.country = code;
    return there.isValid() && !SPECIAL_TYPES.has(there.getType() ?? "");
}

// For numbers the country rule isn't for: a bot handing a call over rings colleagues abroad too, but never these.
export const isSpecialNumber = (number: string) => {
    const answer = botMayDial(number, "IN");
    return !answer.allowed && answer.reason === "SPECIAL_NUMBER";
};

const WITH_THE = new Set(["AE", "BS", "CF", "CK", "DO", "FK", "FO", "GB", "GM", "IM", "KM", "KY", "MH", "MP", "MV", "NL", "PH", "SB", "SC", "TC", "US", "VA", "VG", "VI"]);
const countryName = (code: string) => `${WITH_THE.has(code) ? "the " : ""}${PHONE_COUNTRIES.find((item) => item.code === code)?.name ?? code}`;

function callsOnly(own: CountryCode, extra: readonly string[]) {
    const others = [...new Set(extra)].filter((code) => isPhoneCountry(code) && code !== own);
    if (!others.length) return countryName(own);
    if (others.length > 3) return `${countryName(own)} and ${others.length} other countries`;
    const names = [own, ...others].map(countryName);
    return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// Why the bot may not call this number, in words for its call list; null when it may.
export function botDialRefusal(number: string, ownCountry: CountryCode, extraCountries: readonly string[] = []): { reason: BotDialRefusalReason; message: string } | null {
    const answer = botMayDial(number, ownCountry, extraCountries);
    if (answer.allowed) return null;
    const message = answer.reason === "SPECIAL_NUMBER" ? "This is a premium-rate or special number. Bots never call those."
        : answer.reason === "NOT_A_NUMBER" ? "This isn't a phone number a bot can call."
        : `This number is in ${answer.country ? countryName(answer.country) : "another country"}, and this bot only calls ${callsOnly(ownCountry, extraCountries)}.`;
    return { reason: answer.reason, message };
}
