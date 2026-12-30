import { StatusBadge } from "@/components/common/status-badge";
import type { PortalStatus, PortalVersionRef } from "../portal-api";

/** What visitors get, in one pill: live, closed or not published. */
export function PortalState({ status, live }: { status: PortalStatus; live: number | null | undefined }) {
    if (!live) return <StatusBadge tone="neutral">Not live yet</StatusBadge>;
    return status === "PAUSED" ? <StatusBadge tone="warning">Closed</StatusBadge> : <StatusBadge tone="success">Live, version {live}</StatusBadge>;
}
export const versionWords = (version: PortalVersionRef | null) => version ? `Version ${version.number}` : "Nothing yet";
export const plainAddress = (address: string) => address.replace(/^https?:\/\//, "");
export const CLOSE_WORDS = { title: "Close this portal?", description: "Visitors see the text for a closed portal instead of its pages. Nobody can sign in or send anything until you open it again.", confirmLabel: "Close the portal" };
export const DELETE_WORDS = (name: string) => ({ title: `Delete ${name}?`, description: "Its web addresses stop working at once and everybody is signed out. What people sent in stays in the CRM with their leads. This can't be undone.", confirmLabel: "Delete portal", destructive: true });
