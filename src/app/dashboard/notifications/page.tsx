"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { PageHeader } from "@/components/layout/page-header";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { NotificationRow, resolveNotificationLink } from "@/components/layout/notification-bell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { openChatFromNotification } from "@/lib/whatsapp/open-chat";

type Item = { id: string; title: string; message: string; data: any; isRead: boolean; createdAt: string };

const TABS = [
    { value: "unread", label: "Unread" },
    { value: "all", label: "All" },
] as const;
// The server hands over 50 at a time; the page shows 25 of what has arrived, so it is never a long scroll.
const PAGE = 50;
const SHOWN = 25;

// "View all" for notifications (UI/UX plan §11.6 M): every notification, read and unread, a page
// at a time, going back in time. The bell shows only the latest unread ones.
export default function NotificationsPage() {
    const router = useRouter();
    const [tab, setTab] = usePageTab(TABS, "unread");
    const [items, setItems] = useState<Item[]>([]);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [hasMore, setHasMore] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);

    const fetchPage = useCallback(async (before?: string) => {
        const params = new URLSearchParams({ status: "all", limit: String(PAGE) });
        if (before) params.set("before", before);
        const rows = await apiFetch<Item[]>(`/notifications?${params.toString()}`);
        return Array.isArray(rows) ? rows : [];
    }, []);

    const load = useCallback(() => {
        setLoading(true);
        setFailed(false);
        fetchPage()
            .then((rows) => { setItems(rows); setHasMore(rows.length === PAGE); })
            .catch(() => setFailed(true))
            .finally(() => setLoading(false));
    }, [fetchPage]);

    useEffect(() => { load(); }, [load]);

    const unread = items.filter((item) => !item.isRead);
    const shown = tab === "unread" ? unread : items;
    const pages = usePagedList(shown, SHOWN, tab);

    // Next on the last page: fetches the 50 before the oldest one here, then moves on to them.
    const loadMore = async () => {
        const last = items[items.length - 1];
        if (!last) return;
        const lastPageFull = pages.last - pages.start === SHOWN;
        setLoadingMore(true);
        try {
            const rows = await fetchPage(last.createdAt);
            const added = rows.filter((row) => !items.some((item) => item.id === row.id) && (tab === "all" || !row.isRead)).length;
            setItems((current) => [...current, ...rows.filter((row) => !current.some((item) => item.id === row.id))]);
            setHasMore(rows.length === PAGE);
            if (!added) toast.info(tab === "unread" ? "No older unread notifications found" : "No older notifications");
            else if (lastPageFull) pages.setPage((page) => page + 1);
        } catch {
            toast.error("Couldn't load older notifications");
        } finally {
            setLoadingMore(false);
        }
    };

    const setRead = async (ids: string[], read: boolean) => {
        setItems((current) => current.map((item) => (ids.includes(item.id) ? { ...item, isRead: read } : item)));
        await apiFetch("/notifications", { method: "PATCH", body: JSON.stringify({ ids, read }) });
    };

    const open = (item: Item) => {
        if (!item.isRead) setRead([item.id], true).catch(() => undefined);
        const link = resolveNotificationLink(item.data);
        if (!openChatFromNotification(item.data) && link) router.push(link);
    };

    const markAll = async () => {
        const ids = unread.map((item) => item.id);
        if (!ids.length) return;
        try {
            await setRead(ids, true);
            toast.success(`${ids.length} notification${ids.length === 1 ? "" : "s"} marked as read`, {
                duration: 6000,
                action: { label: "Undo", onClick: () => { setRead(ids, false).catch(() => toast.error("Couldn't undo")); } },
            });
        } catch {
            setItems((current) => current.map((item) => (ids.includes(item.id) ? { ...item, isRead: false } : item)));
            toast.error("Couldn't mark notifications as read");
        }
    };

    return (
        <div className="min-w-0 max-w-[1080px]">
            <PageHeader
                title="Notifications"
                description="Updates about your records, tasks and approvals."
                secondaryActions={unread.length ? <Button variant="outline" onClick={markAll}>Mark all as read</Button> : null}
            />
            <Card className="gap-0 overflow-hidden py-0">
                <PageTabs
                    label="Notification filter"
                    tabs={TABS.map((item) => ({ ...item, count: item.value === "unread" ? unread.length : undefined }))}
                    value={tab}
                    onChange={setTab}
                    className="px-2"
                />
                {loading ? (
                    <div className="space-y-3 p-4" aria-busy="true">
                        {Array.from({ length: 5 }).map((_, index) => <Skeleton key={index} className="h-12" />)}
                    </div>
                ) : failed ? (
                    <ErrorState description="Notifications couldn't be loaded." onRetry={load} />
                ) : shown.length === 0 ? (
                    <EmptyState title={tab === "unread" ? "You're all caught up" : "No notifications yet"} description={tab === "unread" ? "New updates will appear here." : undefined} />
                ) : (
                    <ul>
                        {pages.items.map((item) => (
                            <li key={item.id} className="border-b last:border-b-0">
                                <NotificationRow notification={{ ...item, timestamp: item.createdAt, read: item.isRead }} onSelect={() => open(item)} />
                            </li>
                        ))}
                    </ul>
                )}
                {!loading && !failed ? (
                    <ListPager
                        paging={pages}
                        label="Notifications"
                        more={hasMore ? { label: "Load older notifications", loading: loadingMore, onLoad: loadMore } : null}
                        className="border-t px-3 py-2"
                    />
                ) : null}
            </Card>
        </div>
    );
}
