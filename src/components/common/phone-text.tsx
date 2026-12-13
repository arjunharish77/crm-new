"use client";

import { useSyncExternalStore } from "react";
import { getDefaultDisplaySettings, getDisplaySettingsSnapshot, subscribeDisplaySettings } from "@/lib/date-format";
import { displayPhone } from "@/lib/phone-client";
import type { PhoneDisplayFormat } from "@/lib/phone-formats";
import { cn } from "@/lib/utils";

export function usePhoneDisplayFormat(): PhoneDisplayFormat {
    return useSyncExternalStore(
        subscribeDisplaySettings,
        () => getDisplaySettingsSnapshot().phoneDisplayFormat,
        () => getDefaultDisplaySettings().phoneDisplayFormat,
    );
}

// A phone number as the workspace wants it shown. Stored values are E.164; this is display only.
export function PhoneText({ value, className }: { value: unknown; className?: string }) {
    const format = usePhoneDisplayFormat();
    return <span className={cn("tabular-nums", className)} dir="ltr">{displayPhone(value, format)}</span>;
}
