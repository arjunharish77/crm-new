"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { PageSkeleton } from "@/components/common/skeletons";
import { PageHeader, type PageHeaderMenuItem } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { packOf } from "@/lib/portals/packs";
import { LinkWindow } from "../builder/windows";
import { portalApi, saidBy, type PortalAnswer, type PortalApiError } from "../portal-api";
import { DesignTab } from "./design-tab";
import { CLOSE_WORDS, DELETE_WORDS, PortalState } from "./portal-words";

const Loading = { loading: () => <PageSkeleton hasHeader={false} cardCount={1} /> };
const PortalSubmissions = lazyWindow<{ portalId: string }>(() => import("../submissions/portal-submissions").then((loaded) => loaded.PortalSubmissions), Loading);
const PortalPayments = lazyWindow<{ portalId: string }>(() => import("../payments/portal-payments").then((loaded) => loaded.PortalPayments), Loading);
const PortalResultsTab = lazyWindow<{ portalId: string }>(() => import("../results/portal-results").then((loaded) => loaded.PortalResultsTab), Loading);
const PortalInterviews = lazyWindow<{ portalId: string }>(() => import("../interviews/portal-interviews").then((loaded) => loaded.PortalInterviews), Loading);
const VersionsTab = lazyWindow<{ answer: PortalAnswer; onChanged: () => void }>(() => import("./versions-tab").then((loaded) => loaded.VersionsTab), Loading);
const AddressesTab = lazyWindow<{ portalId: string; can: PortalAnswer["can"] }>(() => import("./addresses-tab").then((loaded) => loaded.AddressesTab), Loading);
const SettingsTab = lazyWindow<{ answer: PortalAnswer; onChanged: (answer: PortalAnswer) => void }>(() => import("./settings-tab").then((loaded) => loaded.SettingsTab), Loading);
const TestersTab = lazyWindow<{ portalId: string; canChange: boolean }>(() => import("./testers-tab").then((loaded) => loaded.TestersTab), Loading);

const TABS = [
    { value: "design", label: "Design" }, { value: "submissions", label: "Submissions" }, { value: "results", label: "Results" }, { value: "payments", label: "Payments" }, { value: "interviews", label: "Interviews" }, { value: "versions", label: "Versions" },
    { value: "addresses", label: "Web addresses" }, { value: "settings", label: "Settings" }, { value: "testers", label: "Testers" },
] as const;
type Tab = (typeof TABS)[number]["value"];

export function PortalPage({ portalId }: { portalId: string }) {
    const router = useRouter(), confirm = useConfirm(), askText = useAskText(), [tab, setTab] = usePageTab<Tab>(TABS, "design");
    const [answer, setAnswer] = useState<PortalAnswer | null>(null), [error, setError] = useState<PortalApiError | null>(null), [round, setRound] = useState(0), [preview, setPreview] = useState(false), settingsOpened = useOpenedOnce(tab === "settings");
    useEffect(() => {
        let left = false;
        portalApi.get(portalId).then((loaded) => { if (!left) { setAnswer(loaded); setError(null); } }).catch((problem) => { if (!left) setError(problem); });
        return () => { left = true; };
    }, [portalId, round]);
    const reload = useCallback(() => setRound((now) => now + 1), []);
    if (error && !answer) return <><PageHeader title="Portal" backHref="/dashboard/portals" backLabel="Portals" /><ErrorState kind={error.status === 403 ? "permission" : "error"} title={error.status === 404 ? "This portal isn't there" : undefined} description={saidBy(error)} onRetry={error.status === 403 || error.status === 404 ? undefined : reload} /></>;
    if (!answer) return <PageSkeleton />;
    const { portal, can } = answer, closed = portal.status === "PAUSED";
    const setStatus = async (status: "ACTIVE" | "PAUSED") => {
        if (status === "PAUSED" && !(await confirm(CLOSE_WORDS))) return;
        try { setAnswer(await portalApi.change(portal.id, { status })); toast.success(status === "PAUSED" ? "Portal closed" : "Portal opened again"); } catch (problem) { toast.error(saidBy(problem)); }
    };
    const remove = async () => {
        if (!(await confirm(DELETE_WORDS(portal.name)))) return;
        try { await portalApi.remove(portal.id); toast.success("Portal deleted"); router.push("/dashboard/portals"); } catch (problem) { toast.error(saidBy(problem)); }
    };
    const saveTemplate = async () => {
        const name = await askText({ title: "Save as a template", description: "New portals in this workspace can start from it. It keeps the pages, forms, theme and translations of the draft, without the pictures and settings.", label: "Name", confirmLabel: "Save template", defaultValue: portal.name.slice(0, 80), required: true, singleLine: true });
        if (!name?.trim()) return;
        try { await portalApi.addTemplate({ kind: "PORTAL", name: name.trim().slice(0, 80), content: portal.draft, packKey: portal.packKey }); toast.success("Template saved"); } catch (problem) { toast.error(saidBy(problem)); }
    };
    // Only an admin's menu can close, open or delete; for the others the words say so.
    const admins = can.publishLive ? "" : " (admins only)";
    const menu: PageHeaderMenuItem[] = [
        ...(can.build ? [{ label: "Preview link", onSelect: () => setPreview(true) }, { label: "Save as a template", onSelect: () => void saveTemplate() }] : []),
        ...(can.manage ? [{ label: (closed ? "Open the portal again" : "Close the portal") + admins, disabled: !can.publishLive, separatorBefore: true, onSelect: () => void setStatus(closed ? "ACTIVE" : "PAUSED") }, { label: `Delete portal${admins}`, disabled: !can.publishLive, destructive: true, separatorBefore: true, onSelect: () => void remove() }] : []),
    ];
    return (
        <div className={PAGE_WIDE}>
            <PageHeader title={portal.name} description={packOf(portal.packKey).label} meta={<PortalState status={portal.status} live={portal.live?.number} />} backHref="/dashboard/portals" backLabel="Portals" menuItems={menu} />
            <PageTabs tabs={TABS} value={tab} onChange={setTab} label="Portal" className="mb-3" />
            <div role="tabpanel" aria-labelledby={`tab-${tab}`}>
                {tab === "design" ? <DesignTab answer={answer} onPreview={() => setPreview(true)} /> : null}
                {tab === "submissions" ? <PortalSubmissions portalId={portal.id} /> : null}
                {tab === "results" ? <PortalResultsTab portalId={portal.id} /> : null}
                {tab === "payments" ? <PortalPayments portalId={portal.id} /> : null}
                {tab === "interviews" ? <PortalInterviews portalId={portal.id} /> : null}
                {tab === "versions" ? <VersionsTab answer={answer} onChanged={reload} /> : null}
                {tab === "addresses" ? <AddressesTab portalId={portal.id} can={can} /> : null}
                {/* Stays while another tab is looked at, so settings that aren't saved yet aren't lost. */}
                {settingsOpened ? <div hidden={tab !== "settings"}><SettingsTab answer={answer} onChanged={setAnswer} /></div> : null}
                {tab === "testers" ? <TestersTab portalId={portal.id} canChange={can.build} /> : null}
            </div>
            {preview ? <LinkWindow portalId={portal.id} kind="PREVIEW" onClose={() => setPreview(false)} /> : null}
        </div>
    );
}
