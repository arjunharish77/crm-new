"use client";

import { createElement, useEffect, useSyncExternalStore, type ComponentType } from "react";
import {
    Bot, Briefcase, Calendar, CheckCircle2, ClipboardCheck, Coffee, FileCheck, FileText, Globe, Hourglass, Mail, MessageCircle, MessageSquare,
    Phone, PhoneOutgoing, StickyNote, ArchiveRestore, Merge, Split, Ticket, Trash2, UserPlus, Users, Video, Workflow,
    type LucideIcon, type LucideProps,
} from "lucide-react";

// An icon stored by name (an activity type's icon, a feed row's icon).
//
// `import * as Icons from "lucide-react"` puts every icon of the library (about 675 KB of script) on each
// page that shows a timeline. The names the CRM itself saves are few: the choices in Settings › Activity
// types, the types the CRM creates (lib/repositories/activities-postgres.ts, lib/server/voice-bots.ts,
// migration 0141) and the feed's own rows (lib/server/record-feed.ts). Those are bundled here. Any other
// saved name still works: the whole set is fetched once, when such a name is first shown, and the
// fallback icon stands in for the moment that takes.
const BUNDLED: Record<string, LucideIcon> = {
    Bot, Briefcase, Calendar, CheckCircle2, ClipboardCheck, Coffee, FileCheck, FileText, Globe, Hourglass, Mail, MessageCircle, MessageSquare,
    Phone, PhoneOutgoing, StickyNote, ArchiveRestore, Merge, Split, Ticket, Trash2, UserPlus, Users, Video, Workflow,
};

let everyIcon: Record<string, unknown> | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function loadEveryIcon() {
    loading ??= import("lucide-react").then(
        (library) => {
            everyIcon = library as unknown as Record<string, unknown>;
            for (const listener of listeners) listener();
        },
        // Offline or a new release mid-session: the fallback stays; the next icon shown tries again.
        () => { loading = null; },
    );
}

const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};
const isLoaded = () => everyIcon !== null;
const notLoaded = () => false;

// Icons are components named in PascalCase; the library's helpers ("icons", "createLucideIcon", "Icon") are not.
function fromLibrary(name: string): LucideIcon | null {
    if (!everyIcon || !/^[A-Z]/.test(name) || name === "Icon" || name === "LucideIcon") return null;
    const found = everyIcon[name];
    return found && typeof found === "object" && "$$typeof" in found ? (found as LucideIcon) : null;
}

export function NamedIcon({ name, fallback: Fallback = FileText, ...props }: { name: string | null | undefined; fallback?: ComponentType<LucideProps> } & Omit<LucideProps, "name">) {
    const bundled = name ? BUNDLED[name] : undefined;
    const wanted = !!name && !bundled;
    const loaded = useSyncExternalStore(subscribe, isLoaded, notLoaded);
    useEffect(() => { if (wanted && !loaded) loadEveryIcon(); }, [wanted, loaded]);
    // An existing component is looked up by name here, none is created (createElement, so the lint rule
    // against components made during render doesn't mistake the lookup for one).
    return createElement(bundled ?? (wanted && loaded ? fromLibrary(name) : null) ?? Fallback, props);
}
