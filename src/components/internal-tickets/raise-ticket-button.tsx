"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { TicketCheck } from "lucide-react";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import type { RaiseTicketDialogProps, RaiseTicketLink } from "@/components/internal-tickets/raise-ticket-dialog";
import { useTicketAccess } from "@/components/internal-tickets/ticket-summary-provider";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { recordContextPath, type ContextRecordKind, type ContextualRecord } from "@/lib/contextual-defaults";
import { LINK_TYPE_LABELS, type TicketLinkType } from "@/lib/internal-tickets/types";

/** The window, downloaded when it is first opened: mount it with useOpenedOnce. */
export const RaiseTicketWindow = lazyWindow<RaiseTicketDialogProps>(() => import("@/components/internal-tickets/raise-ticket-dialog").then((loaded) => loaded.RaiseTicketDialog));

/** "Raise ticket", for people who may. */
export function RaiseTicketButton({ link, onRaised, label = "Raise ticket", ...button }: Pick<RaiseTicketDialogProps, "link" | "onRaised"> & { label?: string } & Pick<ComponentProps<typeof Button>, "variant" | "size" | "className">) {
    const { canRaise } = useTicketAccess();
    const [open, setOpen] = useState(false);
    const opened = useOpenedOnce(open);
    if (!canRaise) return null;
    return (
        <>
            <Button type="button" {...button} onClick={() => setOpen(true)}><TicketCheck className="size-4" />{label}</Button>
            {opened ? <RaiseTicketWindow open={open} onOpenChange={setOpen} link={link} onRaised={onRaised} /> : null}
        </>
    );
}

const LINK_TYPES: Record<ContextRecordKind, TicketLinkType> = { lead: "LEAD", opportunity: "OPPORTUNITY", application: "APPLICATION", case: "CASE" };
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
/** The record's name for the chip. A name this person's role hides comes back empty: "This lead". */
export function recordLabel(type: TicketLinkType, loaded: unknown): string {
    const row = (loaded && typeof loaded === "object" ? loaded : {}) as Record<string, unknown>;
    const name = type === "LEAD" ? text(row.name) ?? text(row.email)
        : type === "OPPORTUNITY" ? text(row.title)
            : type === "APPLICATION" ? text(row.applicationNumber)
                : [row.caseNumber ? `#${row.caseNumber}` : null, text(row.subject)].filter(Boolean).join(" ") || null;
    return name ?? `This ${LINK_TYPE_LABELS[type].toLowerCase()}`;
}

/** The header's "+ Internal ticket": about the record on screen, when there is one this person can open. */
export function RaiseTicketForPage({ record, open, onOpenChange }: { record: ContextualRecord | null; open: boolean; onOpenChange: (open: boolean) => void }) {
    const key = record ? `${record.kind}:${record.id}` : null;
    const [found, setFound] = useState<{ key: string; link: RaiseTicketLink | null } | null>(null);
    useEffect(() => {
        if (!open || !record || !key) return;
        let active = true;
        const type = LINK_TYPES[record.kind];
        apiFetch(recordContextPath(record)).then(
            (loaded) => { if (active) setFound({ key, link: { type, id: record.id, label: recordLabel(type, loaded) } }); },
            (error: { status?: number }) => { if (active) setFound({ key, link: error?.status === 403 || error?.status === 404 ? null : { type, id: record.id, label: recordLabel(type, null) } }); },
        );
        return () => { active = false; };
        // `key` says which record it is; the object is new on every page render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, key]);
    return <RaiseTicketWindow open={open} onOpenChange={onOpenChange} link={found && found.key === key ? found.link : null} />;
}
