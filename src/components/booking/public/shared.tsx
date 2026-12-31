"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { TenantBrand } from "@/components/brand/tenant-brand";
import { Card } from "@/components/ui/card";
import { DEFAULT_SERVER_TIME_ZONE } from "@/lib/timezone";
import type { PublicTenantBranding } from "@/lib/tenant-branding";
import { isZone, zoneName } from "@/lib/booking/times";

export class Refusal extends Error { constructor(message: string, readonly status: number, readonly code: string, readonly fields: Record<string, string>) { super(message); } }
/** Talks to this page's own addresses only; nothing of the CRM's sign-in is used. */
export async function call<T>(path: string, body?: unknown): Promise<T> {
    let response: Response;
    try { response = await fetch(path, { method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) }); } catch { throw new Refusal("There is no connection. Check your internet and try again.", 0, "", {}); }
    const answer = await response.json().catch(() => null);
    if (!response.ok) throw new Refusal(answer?.message || "Something went wrong. Try again in a few minutes.", response.status, answer?.code ?? "", answer?.fields ?? {});
    return answer as T;
}
export const refusal = (error: unknown) => (error instanceof Refusal ? error : new Refusal("Something went wrong. Try again in a few minutes.", 0, "", {}));

export function Frame({ branding, workspace, children }: { branding?: PublicTenantBranding | null; workspace?: string; children: ReactNode }) {
    return (
        <main className="flex min-h-dvh min-w-0 items-start justify-center bg-background px-4 py-6 sm:items-center sm:px-6 sm:py-10">
            <Card className="w-full min-w-0 max-w-xl gap-4 break-words p-4 sm:p-6">
                {workspace ? <div className="flex min-w-0 justify-center">{branding ? <TenantBrand branding={branding} /> : <p className="truncate text-base font-semibold">{workspace}</p>}</div> : null}
                {children}
                {workspace ? <p className="border-t pt-3 text-center text-xs text-muted-foreground">{workspace}</p> : null}
            </Card>
        </main>
    );
}
export const Said = ({ children }: { children: ReactNode }) => <p role="alert" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{children}</p>;

/** The visitor's own time zone; until the browser has said it, the one the CRM starts with. */
export function useZone(): [string, (zone: string) => void] {
    const [zone, setZone] = useState(DEFAULT_SERVER_TIME_ZONE);
    useEffect(() => { const own = Intl.DateTimeFormat().resolvedOptions().timeZone; if (isZone(own)) setZone(own); }, []);
    return [zone, setZone];
}
export function ZonePicker({ zone, onChange }: { zone: string; onChange: (zone: string) => void }) {
    const zones = useMemo(() => { const all = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []; return [...new Set([zone, ...all])].sort(); }, [zone]);
    return (
        <div className="space-y-1">
            <label htmlFor="booking-zone" className="text-sm font-medium">Time zone</label>
            {/* The browser's own list: with 400 zones, typing finds one, also on a phone. */}
            <select id="booking-zone" value={zone} onChange={(event) => onChange(event.target.value)} className="h-10 w-full min-w-0 rounded-md border border-border-strong bg-card px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8" aria-describedby="booking-zone-help">
                {zones.map((entry) => <option key={entry} value={entry}>{entry.replaceAll("_", " ")}</option>)}
            </select>
            <p id="booking-zone-help" className="text-xs text-muted-foreground">Times are in {zoneName(zone)}.</p>
        </div>
    );
}
