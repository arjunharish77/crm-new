"use client";

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import { BackLink } from "@/components/layout/back-link";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export type PageHeaderMenuItem = {
    label: string;
    onSelect: () => void;
    icon?: ReactNode;
    destructive?: boolean;
    disabled?: boolean;
    separatorBefore?: boolean;
};

// One row of buttons is at most this tall; taller means the buttons wrapped onto another row.
const ONE_ROW_PX = 56;
const PHONE = "(max-width: 639px)";
const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

// On a phone, buttons that don't fit on one row move behind a "More actions" button (UI review M2).
// They stay mounted there, so a dialog opened from one of them keeps working after the panel closes.
function usePhoneOverflow(enabled: boolean) {
    const rowRef = useRef<HTMLDivElement>(null);
    const [tight, setTight] = useState(false);
    const [open, setOpen] = useState(false);
    const [side, setSide] = useState<"left" | "right">("left");

    useBrowserLayoutEffect(() => {
        const row = rowRef.current;
        if (!row || !enabled || typeof ResizeObserver === "undefined") return;
        const phone = window.matchMedia(PHONE);
        const check = () => {
            if (!phone.matches) { setTight(false); setOpen(false); }
            else if (row.offsetHeight > ONE_ROW_PX) setTight(true);
        };
        check();
        const observer = new ResizeObserver(check);
        observer.observe(row);
        phone.addEventListener("change", check);
        return () => { observer.disconnect(); phone.removeEventListener("change", check); };
    }, [enabled]);

    useEffect(() => {
        if (!open) return;
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Element | null;
            // A menu opened from inside the panel lives outside it in the page.
            if (rowRef.current?.contains(target) || target?.closest?.("[data-radix-popper-content-wrapper],[role=dialog]")) return;
            setOpen(false);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            setOpen(false);
            rowRef.current?.querySelector<HTMLElement>("[data-slot=page-header-more]")?.focus();
        };
        document.addEventListener("pointerdown", onPointerDown);
        document.addEventListener("keydown", onKeyDown);
        return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown); };
    }, [open]);

    const toggle = () => {
        const left = rowRef.current?.getBoundingClientRect().left ?? 0;
        setSide(left + 296 < window.innerWidth ? "left" : "right");
        setOpen((current) => !current);
    };
    return { rowRef, tight: enabled && tight, open, setOpen, side, toggle };
}

// Shared page heading. The header budget (UI/UX plan rule R5): a title, an optional one-line
// description, one primary action, at most two secondary actions, and everything else in the
// "More" menu. `actions` is kept for pages not yet moved to the slots.
export function PageHeader({ title, description, actions, primaryAction, secondaryActions, menuItems, meta, backHref, backLabel = "Back", className }: {
    title: string;
    /** A sentence, or a few small controls that belong beside the title (the view chooser). */
    description?: ReactNode;
    actions?: ReactNode;
    primaryAction?: ReactNode;
    secondaryActions?: ReactNode;
    menuItems?: PageHeaderMenuItem[];
    // A short line under the title for status or counts ("1,201 leads", a status pill).
    meta?: ReactNode;
    backHref?: string;
    backLabel?: string;
    className?: string;
}) {
    const hasMenu = !!menuItems?.length;
    const panelId = useId();
    const { rowRef, tight, open, setOpen, side, toggle } = usePhoneOverflow(!!secondaryActions);
    const hasActions = actions || primaryAction || secondaryActions || hasMenu;
    return (
        <div data-slot="page-header" className={cn("mb-3 flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2", className)}>
            <div className="min-w-0 flex-1 basis-60">
                {backHref ? <BackLink href={backHref} label={backLabel} /> : null}
                {/* A short description sits beside the title; a long one wraps under it. */}
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                    <h1 className="min-w-0 break-words text-xl font-semibold leading-7">{title}</h1>
                    {!description ? null : typeof description === "string"
                        ? <p className="min-w-0 break-words text-sm text-muted-foreground">{description}</p>
                        : <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">{description}</div>}
                    {meta ? <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">{meta}</div> : null}
                </div>
            </div>
            {hasActions && (
                <div ref={rowRef} className="relative flex max-w-full flex-wrap items-center gap-2 max-sm:[&_[data-slot=button]]:h-auto max-sm:[&_[data-slot=button]]:min-h-10 max-sm:[&_[data-slot=button]]:max-w-full max-sm:[&_[data-slot=button]]:whitespace-normal">
                    {actions}
                    {secondaryActions ? (
                        <div
                            id={panelId}
                            className={cn(!tight ? "contents" : open ? "absolute top-full z-30 mt-1 flex w-72 flex-col items-stretch gap-2 rounded-lg border bg-popover p-2 text-popover-foreground shadow-md [&>*]:w-full [&>div:not([role=radiogroup])>button]:w-full" : "hidden", tight && (side === "left" ? "left-0" : "right-0"))}
                            onClick={(event) => {
                                // A plain button or link has done its job; one that opens a menu still needs the panel.
                                const pressed = (event.target as Element).closest?.("button,a");
                                if (tight && pressed && !pressed.hasAttribute("aria-haspopup") && pressed.getAttribute("role") !== "combobox") setOpen(false);
                            }}
                        >
                            {secondaryActions}
                            {tight ? menuItems?.map((item) => (
                                <Button key={item.label} variant="ghost" className={cn("justify-start", item.destructive && "text-destructive")} disabled={item.disabled} onClick={item.onSelect}>
                                    {item.icon}
                                    {item.label}
                                </Button>
                            )) : null}
                        </div>
                    ) : null}
                    {tight ? (
                        <Button data-slot="page-header-more" variant="outline" size="icon" className="order-last" aria-label="More actions" aria-expanded={open} aria-controls={panelId} onClick={toggle}>
                            <MoreHorizontal className="size-4" />
                        </Button>
                    ) : null}
                    {hasMenu && !tight ? (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button variant="outline" size="icon" aria-label="More actions">
                                    <MoreHorizontal className="size-4" />
                                </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                                {menuItems!.map((item) => (
                                    <Fragment key={item.label}>
                                        {item.separatorBefore ? <DropdownMenuSeparator /> : null}
                                        <DropdownMenuItem variant={item.destructive ? "destructive" : "default"} disabled={item.disabled} onSelect={item.onSelect}>
                                            {item.icon}
                                            {item.label}
                                        </DropdownMenuItem>
                                    </Fragment>
                                ))}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    ) : null}
                    {primaryAction}
                </div>
            )}
        </div>
    );
}
