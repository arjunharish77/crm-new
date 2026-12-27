"use client";

import { Fragment, useEffect, useSyncExternalStore } from "react";
import { getDefaultDisplaySettings, getDisplaySettingsSnapshot, subscribeDisplaySettings } from "@/lib/date-format";
import { displayPhone, loadPhoneParser, splitE164 } from "@/lib/phone-client";
import type { PhoneDisplayFormat } from "@/lib/phone-formats";
import { cn } from "@/lib/utils";

export function usePhoneDisplayFormat(): PhoneDisplayFormat {
    return useSyncExternalStore(
        subscribeDisplaySettings,
        () => getDisplaySettingsSnapshot().phoneDisplayFormat,
        () => getDefaultDisplaySettings().phoneDisplayFormat,
    );
}

type PhoneParser = Awaited<ReturnType<typeof loadPhoneParser>>;

// The parser is a separate chunk, fetched only when a number needs it (see phoneGroups), and shared by
// every number on the page.
let parser: PhoneParser | null = null;
const parserListeners = new Set<() => void>();
const subscribeParser = (listener: () => void) => { parserListeners.add(listener); return () => { parserListeners.delete(listener); }; };
function requestParser() {
    loadPhoneParser().then((loaded) => {
        if (parser) return;
        parser = loaded;
        parserListeners.forEach((listener) => listener());
    }).catch(() => undefined); // Without it the number simply shows ungrouped.
}

/**
 * The groups a number is read in: ["+91", "74938", "00864"]. Indian mobiles and +1 numbers are grouped
 * here; any other country is grouped by the phone parser, and until that has loaded it stays in one
 * piece after its country code (`final: false`). Null when the value isn't a complete number.
 */
export function phoneGroups(value: unknown, lib: PhoneParser | null = null): { groups: string[]; final: boolean } | null {
    const split = splitE164(value);
    if (!split) return null;
    const { countryCallingCode: code, nationalNumber: national } = split;
    if (code === "91" && /^[6-9]\d{9}$/.test(national)) return { groups: ["+91", national.slice(0, 5), national.slice(5)], final: true };
    if (code === "1" && national.length === 10) return { groups: ["+1", national.slice(0, 3), national.slice(3, 6), national.slice(6)], final: true };
    if (lib) {
        try {
            const groups = lib.parsePhoneNumberWithError(`+${code}${national}`).formatInternational().split(/[\s-]+/).filter(Boolean);
            // Grouping may only add gaps, never change a digit.
            if (groups[0] === `+${code}` && groups.join("") === `+${code}${national}`) return { groups, final: true };
        } catch { /* shown ungrouped */ }
    }
    return { groups: [`+${code}`, national], final: !!lib };
}

// A phone number as the workspace wants it shown. Stored values are E.164; this is display only: the
// gaps are spacing, not characters, so selecting and copying the number still gives "+917493800864".
// A workspace that chose the E.164 or digits-only format keeps exactly that.
// `wraps` lets a number too wide for a narrow card (large text) continue on the next line, between its groups.
export function PhoneText({ value, className, wraps = false }: { value: unknown; className?: string; wraps?: boolean }) {
    const format = usePhoneDisplayFormat();
    const lib = useSyncExternalStore(subscribeParser, () => parser, () => null);
    const shown = format === "DASHED" ? phoneGroups(value, lib) : null;
    const needsParser = !!shown && !shown.final;
    useEffect(() => { if (needsParser) requestParser(); }, [needsParser]);
    return (
        <span className={cn(wraps ? "[overflow-wrap:anywhere]" : "whitespace-nowrap", "tabular-nums", className)} dir="ltr">
            {shown ? shown.groups.map((group, index) => <Fragment key={index}>{wraps && index ? <wbr /> : null}<span className={index ? "ml-1" : undefined}>{group}</span></Fragment>) : displayPhone(value, format)}
        </span>
    );
}
