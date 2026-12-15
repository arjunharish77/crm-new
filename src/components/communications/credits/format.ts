// Communications P2 WP-I: display helpers for credit screens. Amounts arrive as integer minor units
// in strings (never floats) and are shown with the currency's own number of decimals.

export function formatCredits(value: number | null | undefined) {
    return typeof value === "number" ? new Intl.NumberFormat("en-IN").format(value) : "-";
}

export function minorDigits(currency: string) {
    try {
        return new Intl.NumberFormat("en-IN", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
        return 2;
    }
}

export function formatMinor(amountMinor: string | number | null | undefined, currency: string | null | undefined) {
    if (amountMinor === null || amountMinor === undefined || !currency) return "-";
    const text = String(amountMinor);
    if (!/^-?\d+$/.test(text)) return "-";
    const digits = minorDigits(currency);
    const negative = text.startsWith("-");
    const raw = (negative ? text.slice(1) : text).padStart(digits + 1, "0");
    const whole = raw.slice(0, raw.length - digits) || "0";
    const fraction = digits ? `.${raw.slice(raw.length - digits)}` : "";
    return `${negative ? "-" : ""}${currency} ${new Intl.NumberFormat("en-IN").format(BigInt(whole))}${fraction}`;
}

/** "12.50" in the currency's units -> "1250" minor units, or null when not a valid amount. */
export function parseMajorToMinor(value: string, currency: string): string | null {
    const digits = minorDigits(currency);
    const trimmed = value.trim();
    const pattern = digits ? new RegExp(`^\\d+(\\.\\d{1,${digits}})?$`) : /^\d+$/;
    if (!pattern.test(trimmed)) return null;
    const [whole, fraction = ""] = trimmed.split(".");
    const minor = `${whole}${fraction.padEnd(digits, "0")}`.replace(/^0+(?=\d)/, "");
    return minor;
}

export function priceText(unitPriceMinor: string | number, unitCredits: number, currency: string) {
    return `${formatMinor(unitPriceMinor, currency)} per ${formatCredits(unitCredits)} credit${unitCredits === 1 ? "" : "s"}`;
}

export const BUCKET_LABEL: Record<string, string> = { INCLUDED: "Included this month", PREPAID: "Prepaid pack", POSTPAID: "Postpaid (capped)" };
export const ENTRY_LABEL: Record<string, string> = {
    GRANT: "Added", RESERVE: "Reserved", CAPTURE: "Used", RELEASE: "Returned", HOLD: "On hold", ADJUST: "Adjusted", EXPIRE: "Expired", SETTLE: "Payment recorded",
};

export function newRequestKey() {
    return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
