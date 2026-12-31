import type { SourceKind } from "@/lib/capture/sources";
import type { ConnectionShown } from "@/lib/server/capture/connections";
import type { SourceOptions, SourceShown } from "@/lib/server/capture/sources";

export type { ConnectionShown, SourceOptions, SourceShown };
export const SOURCES_PAGE = "/dashboard/settings/integrations/lead-sources";
export const sourcePage = (id: string) => `${SOURCES_PAGE}/${id}`;
export const API = "/settings/lead-sources";

/** What the person reads when they choose the kind. */
export const KIND_HELP: Record<SourceKind, string> = {
    META: "Instant forms of your ads. You need your own Meta app.",
    GOOGLE_ADS: "Lead forms of your Google ads. Google sends them by itself.",
    AGENCY: "Their system sends leads, or they upload files on a page of their own.",
};
export const words = (error: unknown, otherwise: string) => (error as { message?: string } | null)?.message || otherwise;
export const send = (method: "POST" | "PUT", body: unknown = {}): RequestInit => ({ method, body: JSON.stringify(body) });
