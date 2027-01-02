"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useRecordTitle } from "@/components/app-states/page-title";
import { useBookFor } from "@/components/booking/use-book-for";
import { useEmailComposer } from "@/components/communications/composer/use-email-composer";
import { useLinkedApplications, useLinkedCases } from "@/components/detail-shell/linked-records";
import { recordLoadError, type RecordLoadError } from "@/components/detail-shell/record-load-error";
import type { ComposerMode } from "@/components/detail-shell/record-composer";
import { useRecordTickets } from "@/components/internal-tickets/record-tickets-tab";
import { useTicketAccess } from "@/components/internal-tickets/ticket-summary-provider";
import { useMergeFromRecord } from "@/components/records/merge-from-record";
import { useRecordLayout } from "@/components/records/record-details";
import type { NextTaskRow } from "@/components/tasks/next-task-section";
import { useVoiceBotCalling } from "@/components/voice-bots/call-with-voice-bot";
import { useBackToList } from "@/hooks/use-back-to-list";
import { useCanShareRecord } from "@/hooks/use-can-share-record";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { useCanCreateAnyType, useRecordAccess } from "@/hooks/use-record-access";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { canUseApplications } from "@/lib/application-access";
import { keep, keptUnchanged, readUntouched } from "@/lib/own-changes";
import { isFavoriteRecord, recordRecentView, toggleFavoriteRecord } from "@/lib/recent-records";
import { recordPagePaths, recordPath, type RecordPageType } from "@/lib/record-page-paths";
import { useRecordsChanged } from "@/lib/records-events";
import { useAuth } from "@/providers/auth-provider";
import { useOpenRecord } from "./open-record";

// What the page of a lead and the page of an opportunity have in common (CQ-07, audit of January 2027): reading the
// record and what hangs on it, its tabs, its windows and what this person may do. What differs is in the two pages
// (app/dashboard/leads/[id], app/dashboard/opportunities/[id]); how it looks is in record-page-frame.tsx.

export type RecordTab = "activity" | "details" | "opportunities" | "tasks" | "stages" | "applications" | "cases" | "tickets" | "communications" | "scoring" | "history";
export type RecordWindow = "edit" | "activity" | "opportunity" | "case" | "application" | "push" | "outcome" | "playbook" | "share" | "invite" | "voice-bot" | "assistant" | "note" | "task";
type AnyRecord = { id: string; email?: string | null; ownerId?: string | null; leadId?: string | null; opportunityTypeId?: string | null; customFields?: Record<string, unknown> | null };

type Shown<Row, Beside> = { record: Row; beside: Beside | null; tasks: NextTaskRow[] };
type Listed = { id?: unknown };
/** Every row in it: one that was changed here is never shown as it was. */
const rowsIn = (shown: Shown<Listed, unknown>): Listed[] => {
    const beside = shown.beside as Listed[] | { data?: Listed[] } | null;
    return [shown.record, ...(Array.isArray(beside) ? beside : Array.isArray(beside?.data) ? beside.data : []), ...shown.tasks];
};

const WORDS = {
    LEAD: { noun: "lead", nouns: "leads", Noun: "Lead", href: "/dashboard/leads", ownTab: "opportunities" },
    OPPORTUNITY: { noun: "opportunity", nouns: "opportunities", Noun: "Opportunity", href: "/dashboard/opportunities", ownTab: "stages" },
} as const;

export function useRecordPage<Row extends AnyRecord, Beside>({ type, id, nameOf }: {
    type: RecordPageType;
    id: string;
    nameOf: (record: Row) => string | null | undefined;
}) {
    useOpenRecord(type, id);
    const words = WORDS[type];
    const isLead = type === "LEAD";
    const { user } = useAuth();
    const goBack = useBackToList(words.href);
    // Buttons the person can't use are hidden (role module level + permission template actions).
    const { can, canChangeOwner, canWriteNotes } = useRecordAccess();
    const canLogActivity = useCanCreateAnyType("activities");
    const canAddNote = canWriteNotes(words.nouns);
    const serviceDeskEnabled = useModuleEnabled("SERVICE_DESK");
    const catalogEnabled = useModuleEnabled("PRODUCT_CATALOG");
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const dataPlatformEnabled = useModuleEnabled("DATA_PLATFORM");
    // The Scoring tab only exists while model scoring is switched on.
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const voiceBotCalling = useVoiceBotCalling();
    const { layout: recordLayout } = useRecordLayout();

    // Opened before: as it was at once, and read again behind it (FE-06).
    const [start] = useState(() => keptUnchanged<Shown<Row, Beside>>("record", `${type}:${id}`, rowsIn));
    const [record, setRecord] = useState<Row | null>(start?.record ?? null);
    // A lead's opportunities; an opportunity's stage history.
    const [beside, setBeside] = useState<Beside | null>(start?.beside ?? null);
    const [tasks, setTasks] = useState<NextTaskRow[]>(start?.tasks ?? []);
    const [loading, setLoading] = useState(!start);
    const [loadError, setLoadError] = useState<RecordLoadError | null>(null);
    const [isFavorite, setIsFavorite] = useState(() => !!start && isFavoriteRecord(words.noun, id));
    const [feedKey, setFeedKey] = useState(0);
    const [tasksRefreshKey, setTasksRefreshKey] = useState(0);
    const [pushRefreshKey, setPushRefreshKey] = useState(0);
    // One window at a time. Closing names the window, so a late close never takes another one away.
    const [openWindow, setOpenWindow] = useState<RecordWindow | null>(null);
    const closeWindow = useCallback((name: RecordWindow) => setOpenWindow((current) => (current === name ? null : current)), []);

    const name = (record && nameOf(record)) || words.Noun;
    const canShare = useCanShareRecord(words.nouns, record);
    useRecordTitle(record ? name : undefined);

    const applicationsOn = catalogEnabled && canUseApplications(user, "read");
    const { open: ticketsOpen } = useTicketAccess();
    const allowed: RecordTab[] = [
        "activity", "details", words.ownTab, "tasks", ...(applicationsOn ? ["applications" as const] : []), ...(serviceDeskEnabled ? ["cases" as const] : []),
        ...(ticketsOpen ? ["tickets" as const] : []), "communications", ...(modelScoringOn ? ["scoring" as const] : []), "history",
    ];
    const [tab, setTab] = useUrlState<RecordTab>("tab", "activity", { allowed });

    // These wait for the record, so what they read is read once. One composer for the header button, the phone bar and the address.
    const emailComposer = useEmailComposer(type, record ? id : null, record?.email ?? null);
    const applications = useLinkedApplications({ entityType: type, entityId: id }, applicationsOn);
    const cases = useLinkedCases({ entityType: type, entityId: id }, serviceDeskEnabled && !!record);
    const tickets = useRecordTickets({ type, id, label: record && nameOf(record) ? name : `This ${words.noun}` }, !!record);
    const refreshFeed = useCallback(() => setFeedKey((key) => key + 1), []);
    const booking = useBookFor(record ? (isLead ? id : record.leadId) : null, isLead ? null : id, refreshFeed);
    const { call } = useClickToCall();

    const latestReload = useRef<() => Promise<void>>(async () => undefined);
    const shown = useRef(!!start);
    const latest = useRef(nameOf);
    useEffect(() => { latest.current = nameOf; });
    const reload = useCallback(async () => {
        const paths = recordPagePaths(type, id);
        setLoadError(null);
        try {
            const { askedAt, answer } = await readUntouched(async () => {
                const [record, beside, tasks] = await Promise.all([
                    apiFetch<Row>(paths.record),
                    apiFetch<Beside>((paths.opportunities ?? paths.history)!).catch(() => null),
                    apiFetch<NextTaskRow[]>(paths.tasks).catch(() => []),
                ]);
                return { record, beside, tasks: Array.isArray(tasks) ? tasks : [] };
            }, rowsIn);
            const fresh = answer.record;
            shown.current = true;
            setRecord(fresh);
            recordRecentView(words.noun, id, latest.current(fresh) || words.Noun);
            setIsFavorite(isFavoriteRecord(words.noun, id));
            setBeside(answer.beside);
            setTasks(answer.tasks);
            keep<Shown<Row, Beside>>("record", `${type}:${id}`, answer, askedAt);
        } catch (error) {
            const why = recordLoadError(error);
            // The page that is there stays, with its windows and what is typed in them, unless the record may not be seen any more.
            if (why === "failed" && shown.current) toast.error(`The ${words.noun} couldn't be refreshed. What you see may be out of date.`, { id: `refresh:${id}`, action: { label: "Try again", onClick: () => void latestReload.current() } });
            else setLoadError(why);
        } finally {
            setLoading(false);
        }
    }, [type, id, words]);
    useEffect(() => { latestReload.current = reload; }, [reload]);
    // Once per record, also when React runs effects twice in development.
    const loadedFor = useRef<string | null>(null);
    useEffect(() => {
        if (!id || loadedFor.current === id) return;
        loadedFor.current = id;
        void reload();
    }, [id, reload]);
    const reloadAll = useCallback(() => { void reload(); refreshFeed(); }, [reload, refreshFeed]);
    // Refetch when the header's Create menu adds something here (no full reload).
    useRecordsChanged(["activity", "opportunity", "task"], reloadAll);
    const merge = useMergeFromRecord({ entityType: type, recordId: id, onMerged: reloadAll });

    // Clicking the email address opens Send email (the composer re-checks Do not Email etc.).
    const openEmailComposer = async () => {
        const reason = await emailComposer.openComposer();
        if (reason) toast.error(reason);
    };
    // One custom field changed on the Details tab.
    // `also`: dependent choices cleared in the same save (they no longer belong to the new value).
    const saveCustomField = async (key: string, value: unknown, also: Record<string, null> = {}) => {
        const saved = await apiFetch<Row>(recordPath(type, id), { method: "PATCH", body: JSON.stringify({ customFields: { ...also, [key]: value } }) });
        setRecord((current) => (current ? { ...current, customFields: saved?.customFields ?? { ...current.customFields, ...also, [key]: value } } : current));
    };
    const toggleFavorite = () => {
        toggleFavoriteRecord(words.noun, id, name);
        setIsFavorite((current) => !current);
    };

    return {
        type, id, isLead, words, user, name, goBack,
        record, setRecord, beside, tasks, setTasks, loading, loadError, reload, reloadAll,
        tab, setTab, feedKey, refreshFeed, tasksRefreshKey, refreshTasks: () => setTasksRefreshKey((key) => key + 1), pushRefreshKey, refreshPushes: () => setPushRefreshKey((key) => key + 1),
        openWindow, open: setOpenWindow, closeWindow, addMode: (openWindow === "note" || openWindow === "task" ? openWindow : null) as ComposerMode | null,
        can, canChangeOwner, canLogActivity, canAddNote, canShare,
        serviceDeskEnabled, catalogEnabled, telephonyEnabled, dataPlatformEnabled, modelScoringOn, applicationsOn, voiceBotCalling, recordLayout,
        emailComposer, openEmailComposer, applications, cases, tickets, booking, merge, call, saveCustomField, isFavorite, toggleFavorite,
    };
}

export type RecordPageState<Row extends AnyRecord = AnyRecord, Beside = unknown> = ReturnType<typeof useRecordPage<Row, Beside>>;
