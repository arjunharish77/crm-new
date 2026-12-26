"use client";

import { useCallback, useEffect, useState } from "react";
import { Globe, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { useLatest } from "@/hooks/use-latest";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { AddDomainForm } from "@/components/communications/domains/add-domain-form";
import { DomainDetail } from "@/components/communications/domains/domain-detail";
import { DomainStatusBadge } from "@/components/communications/domains/domain-status-badge";
import type { DomainDetailView, DomainListView } from "@/components/communications/domains/types";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { cn } from "@/lib/utils";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";
import { emailSettingsHref } from "@/components/communications/email-settings-links";

// Settings › Messaging & AI › Email, Domains tab (Communications P2 domain setup; owner decisions Q4-Q6;
// a page under Communications until 24 Dec 2026, whose address redirects here). Workspace admins only
// (the API checks). A guided manual wizard: add the From domain, copy the exact DNS records, and let the
// app keep checking. No DNS-provider credentials are asked for. Once verified, the next step is a sender.
// The tab is shown only when a Super Admin has turned Email domains on for this workspace.
// Layout (settings standard, 24 Dec 2026): the domains are plain rows, the chosen one's DNS records sit
// right under them, and "Add a domain" opens a window instead of a form at the end of the page.
// `activation` counts how often the tab that holds this panel has been opened (the Email page keeps an
// opened tab mounted). From the second time on the panel reads again, so it never shows what was true
// before another tab changed it (a domain verified, a sender added). Nothing is asked while it is hidden.
export function EmailDomainsPanel({ activation = 0 }: { activation?: number } = {}) {
    const confirm = useConfirm();
    const [list, setList] = useState<DomainListView | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [failed, setFailed] = useState(false);
    const [forbidden, setForbidden] = useState(false);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [detail, setDetail] = useState<DomainDetailView | null>(null);
    const [saving, setSaving] = useState(false);
    const [checking, setChecking] = useState(false);
    const [retrying, setRetrying] = useState(false);
    const [addError, setAddError] = useState<string | null>(null);
    const [showAdd, setShowAdd] = useState(false);

    const loadList = useCallback(async () => {
        setFailed(false);
        try {
            const data = await apiFetch<DomainListView>("/communications/domains");
            setList(data);
            setSelectedId((current) => current ?? data.domains[0]?.id ?? null);
        } catch (caught: any) {
            if (caught?.body?.errorCode === "FEATURE_DISABLED") setDisabled(true);
            else if (caught?.status === 403) setForbidden(true);
            else setFailed(true);
        }
    }, []);

    const [detailFailedId, setDetailFailedId] = useState<string | null>(null);
    const nextDetailSignal = useAbortableRequest();
    // An answer about a domain is shown only while that domain is still the chosen one.
    const latestSelectedId = useLatest(selectedId);
    const showAnswer = (answer: DomainDetailView) => { if (latestSelectedId.current === answer.id) setDetail(answer); };
    const loadDetail = useCallback(async (id: string) => {
        const signal = nextDetailSignal();
        setDetailFailedId(null);
        try {
            setDetail(await apiFetch<DomainDetailView>(`/communications/domains/${encodeURIComponent(id)}`, { signal }));
        } catch (caught: any) {
            if (signal.aborted) return;
            setDetailFailedId(id);
            toast.error(caught?.message || "The domain couldn't be loaded");
        }
    }, [nextDetailSignal]);

    useEffect(() => { void loadList(); }, [loadList]);
    useEffect(() => { if (selectedId) void loadDetail(selectedId); else setDetail(null); }, [selectedId, loadDetail]);
    // Opened again: the list and the chosen domain's records and status, as they are now.
    useEffect(() => {
        if (activation <= 1) return;
        void loadList();
        if (selectedId) void loadDetail(selectedId);
        // Only when the tab is opened again; choosing another domain already loads it above.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activation]);
    // DO-05: never show the previous domain's records under the newly picked one.
    const detailLoading = !!selectedId && detailFailedId !== selectedId && (!detail || detail.id !== selectedId);

    const add = async (input: { domain: string; mailFromPrefix: string }) => {
        setSaving(true);
        setAddError(null);
        try {
            const created = await apiFetch<DomainDetailView>("/communications/domains", { method: "POST", body: JSON.stringify(input) });
            toast.success("Domain added. The DNS records appear in a few minutes.");
            setSelectedId(created.id);
            setDetail(created);
            await loadList();
            setShowAdd(false);
        } catch (caught: any) {
            setAddError(caught?.message || "The domain couldn't be added");
        } finally {
            setSaving(false);
        }
    };

    const check = async () => {
        if (!detail) return;
        setChecking(true);
        try {
            const updated = await apiFetch<DomainDetailView>(`/communications/domains/${encodeURIComponent(detail.id)}/check`, { method: "POST" });
            showAnswer(updated);
            toast.success("Checked. We'll look again in a moment.");
        } catch (caught: any) {
            toast.error(caught?.message || "The check couldn't run");
        } finally {
            setChecking(false);
        }
    };

    const retrySetup = async () => {
        if (!detail) return;
        setRetrying(true);
        try {
            const updated = await apiFetch<DomainDetailView>(`/communications/domains/${encodeURIComponent(detail.id)}/retry`, { method: "POST", body: "{}" });
            showAnswer(updated);
            await loadList();
            toast.success("Setup restarted. The DNS records appear here in a few minutes.");
        } catch (caught: any) {
            toast.error(caught?.message || "Setup couldn't be restarted");
        } finally {
            setRetrying(false);
        }
    };

    const requestRemoval = async () => {
        if (!detail) return;
        const ok = await confirm({
            title: `Request removal of ${detail.displayDomain}?`,
            description: "Checks stop now. An administrator then removes the domain from our email service. Your DNS records can be deleted after that.",
            confirmLabel: "Request removal",
            destructive: true,
        });
        if (!ok) return;
        try {
            showAnswer(await apiFetch<DomainDetailView>(`/communications/domains/${encodeURIComponent(detail.id)}/removal-request`, { method: "POST", body: "{}" }));
            await loadList();
            toast.success("Removal requested");
        } catch (caught: any) {
            toast.error(caught?.message || "Removal couldn't be requested");
        }
    };

    if (disabled) return <EmptyState icon={<Globe />} title="Email domains aren't turned on" description="Ask Unnatify support to turn on email domains for this workspace." />;
    if (forbidden) return <ErrorState kind="permission" title="Only workspace admins can manage email domains" />;
    if (failed) return <ErrorState title="Email domains couldn't be loaded" onRetry={loadList} />;
    if (!list) return <FormSkeleton rows={3} label="Loading the domains" />;

    const atLimit = list.used >= list.domainLimit;
    const openAdd = () => { setAddError(null); setShowAdd(true); };
    const addButton = (
        <Button type="button" size="sm" disabled={atLimit} title={atLimit ? "This workspace has reached its email domain limit." : undefined} onClick={openAdd}>
            <Plus className="size-4" aria-hidden />Add a domain
        </Button>
    );

    return (
        <div className="min-w-0 space-y-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                    <p className="text-sm text-muted-foreground">The domain your emails come from. {list.used} of {list.domainLimit} used.</p>
                    <EmailSetupStrip next={{ label: "add a sender on a verified domain", href: emailSettingsHref("senders") }} />
                </div>
                {list.domains.length ? addButton : null}
            </div>
            {list.domains.length ? (
                <ul className="divide-y border-y" aria-label="Email domains">
                    {list.domains.map((domain) => (
                        <li key={domain.id}>
                            <button
                                type="button"
                                onClick={() => setSelectedId(domain.id)}
                                aria-current={selectedId === domain.id ? "true" : undefined}
                                className={cn("flex min-h-9 w-full min-w-0 items-center justify-between gap-3 px-2 py-1 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", selectedId === domain.id && "bg-selected")}
                            >
                                <span className="min-w-0 break-all font-medium">{domain.displayDomain}</span>
                                <DomainStatusBadge state={domain.state} />
                            </button>
                        </li>
                    ))}
                </ul>
            ) : (
                <EmptyState variant="inline" icon={<Globe />} title="No domains yet" description="Add the domain your emails come from to get its DNS records." action={addButton} />
            )}
            {selectedId && detailFailedId === selectedId ? (
                <ErrorState variant="inline" title="The domain couldn't be loaded" onRetry={() => void loadDetail(selectedId)} />
            ) : detailLoading ? (
                <FormSkeleton rows={3} label="Loading the domain" />
            ) : detail ? (
                <DomainDetail domain={detail} checking={checking} onCheck={check} onRequestRemoval={requestRemoval} retrying={retrying} onRetrySetup={retrySetup} />
            ) : null}

            <StandardDialog open={showAdd} onClose={() => { if (!saving) setShowAdd(false); }} title="Add a domain" maxWidth="xs">
                <AddDomainForm onSubmit={add} saving={saving} error={addError} onCancel={() => setShowAdd(false)} />
            </StandardDialog>
        </div>
    );
}
