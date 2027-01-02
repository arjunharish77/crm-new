
"use client";

import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from './auth-provider';
import { toast } from "sonner";
import { isChatNotification, isChatOnScreen, openChatFromNotification } from "@/lib/whatsapp/open-chat";
import { isAboutSeveralTickets, isTicketMessageOnScreen, ticketAlertLink } from "@/components/internal-tickets/ticket-alert";
import { isFirstCallOffer } from "@/lib/first-call/offer";
import { openLiveStream } from "@/lib/live-stream";
import { REALTIME_RESYNC_EVENT, RECORD_INVALIDATED_EVENT } from "@/lib/realtime-events";

interface Notification {
    id?: string;
    type: string;
    title: string;
    message: string;
    data: any;
    timestamp: string;
    read?: boolean;
}

type NotificationSnapshotItem = {
    id?: string;
    title: string;
    message: string;
    data: any;
    createdAt?: string;
};

interface NotificationContextType {
    notifications: Notification[];
    unreadCount: number;
    clearNotifications: () => void;
    markAsRead: (id: string | undefined) => void;
    markAllAsRead: () => void;
}

function patchRead(ids: string[], read: boolean) {
    return fetch(`/api/notifications`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, read }),
    }).then((response) => { if (!response.ok) throw new Error("Couldn't update notifications"); });
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined);

// Reading a notification in one tab marks it as read in this person's other tabs too (and closes the
// incoming-call popup there). Only ids are sent; a tab ignores the ones it doesn't have.
const READ_CHANNEL = "crm-notifications-read";
type ReadMessage = { ids: string[]; read: boolean };

// One alert about many records grows while they are being changed (sendRunAlert, lib/server/bulk-actions.ts): the newer
// one takes the place of the earlier one, in the list and as a pop-up.
const runOf = (item: Notification): string | null => (typeof item.data?.bulkKey === "string" ? item.data.bulkKey : null);
const withoutEarlier = (items: Notification[], newer: Notification[]) => {
    const runs = new Set(newer.map(runOf).filter(Boolean));
    return runs.size ? items.filter((item) => item.read || !runs.has(runOf(item))) : items;
};

const API_URL = '/api';
const SLOW_FIRST_CONNECT_MS = 3000;

export function NotificationProvider({ children }: { children: React.ReactNode }) {
    const { isAuthenticated } = useAuth();
    const router = useRouter();
    const [notifications, setNotifications] = useState<Notification[]>([]);
    // Read items stay in the list, dimmed, until the next load (UI/UX plan §11.6 M), so the
    // count comes from the list rather than a separate counter that could drift.
    const unreadCount = notifications.filter((item) => !item.read).length;

    // The live connection stays open while the functions below change with every render.
    const readRef = useRef<(id: string | undefined) => void>(() => undefined);

    useEffect(() => {
        if (!isAuthenticated) return;

        // F06 fix (WP05): no more raw session token in the SSE URL (query strings end up in
        // server/proxy logs and browser history) -- EventSource sends the HttpOnly session
        // cookie automatically for this same-origin request, the same way a normal fetch does.
        const openedAt = Date.now();
        let connectedBefore = false;

        // It comes back by itself, also after a restart of the CRM; no polling fallback is used.
        return openLiveStream(`${API_URL}/notifications/sse`, (event) => {
            let payload: any;
            try {
                payload = JSON.parse(event.data);
            } catch {
                return;
            }

            if (payload?.type === 'heartbeat') return;

            // Communications P2 WP-L: record-scoped invalidations (opaque refs only, no content).
            // Open timelines listen for these window events and refetch through the normal API.
            if (payload?.type === "record_invalidated" || payload?.type === "record_resync") {
                const refs = Array.isArray(payload.refs) ? payload.refs.filter((ref: unknown) => typeof ref === "string") : [];
                window.dispatchEvent(new CustomEvent(payload.type === "record_resync" ? REALTIME_RESYNC_EVENT : RECORD_INVALIDATED_EVENT, { detail: { refs } }));
                return;
            }

            if (payload?.type === "snapshot") {
                // Sent on every (re)connect: anything missed while disconnected is refetched. The first
                // connect of a page needs none, unless it took so long that something could have changed.
                if (connectedBefore || Date.now() - openedAt > SLOW_FIRST_CONNECT_MS) window.dispatchEvent(new CustomEvent(REALTIME_RESYNC_EVENT));
                connectedBefore = true;
                const items = Array.isArray(payload.notifications) ? payload.notifications : [];
                const normalized: Notification[] = items.map((item: NotificationSnapshotItem) => ({
                    id: item.id,
                    type: item.data?.type || "notification",
                    title: item.title,
                    message: item.message,
                    data: item.data,
                    timestamp: item.createdAt || new Date().toISOString(),
                }));

                setNotifications((prev) => {
                    const seen = new Set(prev.map((item) => item.id).filter(Boolean));
                    const fresh = normalized.filter((item) => !item.id || !seen.has(item.id));
                    return [...fresh, ...withoutEarlier(prev, fresh)];
                });
                return;
            }

            // Reading the open ticket's chat reads its alert too (the server does the same).
            const ticketOnScreen = isTicketMessageOnScreen(payload?.data);
            const newNotification: Notification = {
                id: payload.id,
                ...payload,
                ...(ticketOnScreen ? { read: true } : {}),
                timestamp: new Date().toISOString()
            };

            setNotifications(prev => {
                if (newNotification.id && prev.some((item) => item.id === newNotification.id)) return prev;
                return [newNotification, ...withoutEarlier(prev, [newNotification])];
            });

            // Inbound calls get their own rich popup (InboundCallPopupProvider), driven off
            // this same `notifications` array -- the default toast is redundant for that type.
            // So does a first call that is offered (components/first-call/offer-window.tsx).
            if (newNotification.data?.type !== "INBOUND_CALL" && !isFirstCallOffer(newNotification) && !isChatOnScreen(newNotification.data) && !ticketOnScreen) {
                const ticket = ticketAlertLink(newNotification.data);
                const run = runOf(newNotification);
                toast(newNotification.title, {
                    ...(run ? { id: run } : {}),
                    description: newNotification.message,
                    ...(isChatNotification(newNotification.data) ? { action: { label: "Open chat", onClick: () => { openChatFromNotification(newNotification.data); } } } : {}),
                    ...(ticket ? { action: { label: isAboutSeveralTickets(newNotification.data) ? "Open tickets" : "Open ticket", onClick: () => { readRef.current(newNotification.id); router.push(ticket); } } } : {}),
                });
            }
        });
    }, [isAuthenticated, router]);

    const otherTabs = useRef<BroadcastChannel | null>(null);
    useEffect(() => {
        if (typeof BroadcastChannel === "undefined") return;
        const channel = new BroadcastChannel(READ_CHANNEL);
        otherTabs.current = channel;
        channel.onmessage = ({ data }: MessageEvent<ReadMessage>) => {
            const ids = new Set(Array.isArray(data?.ids) ? data.ids : []);
            setNotifications((prev) => (prev.some((item) => item.id && ids.has(item.id)) ? prev.map((item) => (item.id && ids.has(item.id) ? { ...item, read: data.read } : item)) : prev));
        };
        return () => { otherTabs.current = null; channel.close(); };
    }, []);

    // One object until the list itself changes, so that only then everything that shows notifications is drawn again.
    const value = useMemo(() => {
        const unreadIds = () => notifications.filter((item) => !item.read && item.id).map((item) => item.id as string);
        const setRead = (ids: string[], read: boolean) => {
            const target = new Set(ids);
            setNotifications((prev) => prev.map((item) => (item.id && target.has(item.id) ? { ...item, read } : item)));
            otherTabs.current?.postMessage({ ids, read } satisfies ReadMessage);
        };

        // "Mark all as read", with Undo (§11.6 D: a reversible change is done, then undoable).
        const markAllAsRead = () => {
            const ids = unreadIds();
            if (!ids.length) return;
            setRead(ids, true);
            patchRead(ids, true).catch(() => {
                setRead(ids, false);
                toast.error("Couldn't mark notifications as read");
            });
            toast.success(`${ids.length} notification${ids.length === 1 ? "" : "s"} marked as read`, {
                duration: 6000,
                action: {
                    label: "Undo",
                    onClick: () => {
                        setRead(ids, false);
                        patchRead(ids, false).catch(() => toast.error("Couldn't undo"));
                    },
                },
            });
        };

        // Kept for existing callers: marks everything read and empties the list.
        const clearNotifications = () => {
            const ids = unreadIds();
            setRead(ids, true);
            setNotifications([]);
            if (ids.length) patchRead(ids, true).catch(() => undefined);
        };

        // Opening one notification marks only that one read.
        const markAsRead = (id: string | undefined) => {
            if (!id) return;
            setRead([id], true);
            patchRead([id], true).catch(() => undefined);
        };

        return { notifications, unreadCount, clearNotifications, markAsRead, markAllAsRead };
    }, [notifications, unreadCount]);

    useEffect(() => { readRef.current = value.markAsRead; }, [value]);

    return (
        <NotificationContext.Provider value={value}>
            {children}
        </NotificationContext.Provider>
    );
}

export const useNotifications = () => {
    const context = useContext(NotificationContext);
    if (context === undefined) {
        throw new Error('useNotifications must be used within a NotificationProvider');
    }
    return context;
};
