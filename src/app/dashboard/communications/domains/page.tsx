"use client";

import { useCallback, useEffect, useState } from "react";
import { Globe, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { Section } from "@/components/common/section";
import { useConfirm } from "@/components/common/dialogs-provider";
import { AddDomainForm } from "@/components/communications/domains/add-domain-form";
import { DomainDetail } from "@/components/communications/domains/domain-detail";
import { DomainStatusBadge } from "@/components/communications/domains/domain-status-badge";
import type { DomainDetailView, DomainListView } from "@/components/communications/domains/types";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { cn } from "@/lib/utils";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";

// Communications › Domains (Communications P2 domain setup; owner decisions Q4-Q6). Moved from Settings ›
// Messaging & AI › Email domains by P3 WP-3O (P3-Q17); the old address redirects. Workspace admins only (the API checks).
// A guided manual wizard: add the From domain, copy the exact DNS records, and let the app keep
// checking. No DNS-provider credentials are asked for. Once verified, the next step is a sender on the domain.
// UI audit 2026-12-16: DO-01 header copy, DO-02 no vendor name, DO-05 a skeleton while another domain loads.
// Shown only when a Super Admin has turned Email domains on for this workspace.
export default function EmailDomainsPage() {
    const confirm = useConfirm();
    const [list, setList] = useState<DomainListView | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [failed, setFailed] = useState(false);
    // Outside Settings' admin-only layout since WP-3O: a person without the right sees "no access".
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
    const loadDetail = useCallback(async (id: string) => {
        setDetailFailedId(null);
        try {
            setDetail(await apiFetch<DomainDetailView>(`/communications/domains/${encodeURIComponent(id)}`));
        } catch (caught: any) {
            setDetailFailedId(id);
            toast.error(caught?.message || "The domain couldn't be loaded");
        }
    }, []);

    useEffect(() => { void loadList(); }, [loadList]);
    useEffect(() => { if (selectedId) void loadDetail(selectedId); else setDetail(null); }, [selectedId, loadDetail]);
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
            setDetail(updated);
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
            setDetail(updated);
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
            setDetail(await apiFetch<DomainDetailView>(`/communications/domains/${encodeURIComponent(detail.id)}/removal-request`, { method: "POST", body: "{}" }));
            await loadList();
            toast.success("Removal requested");
        } catch (caught: any) {
            toast.error(caught?.message || "Removal couldn't be requested");
        }
    };

    const header = <PageHeader title="Email domains" description="Verify the domain your emails come from." />;
    if (disabled) {
        return (
            <div className="min-w-0 space-y-4">
                {header}
                <EmptyState icon={<Globe />} title="Email domains aren't turned on" description="Ask Unnatify support to turn on email domains for this workspace." />
            </div>
        );
    }
    if (forbidden) return <div className="min-w-0 space-y-4">{header}<ErrorState kind="permission" title="Only workspace admins can manage email domains" /></div>;
    if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState title="Email domains couldn't be loaded" onRetry={loadList} /></div>;
    const atLimit = !!list && list.used >= list.domainLimit;
    const hasDomains = !!list && list.domains.length > 0;
    const addSection = (
        <Section title="Add a domain" description={list ? `${list.used} of ${list.domainLimit} domains used.` : undefined} layout="split"
            actions={hasDomains ? <Button type="button" size="sm" variant="ghost" onClick={() => setShowAdd(false)}>Cancel</Button> : undefined}>
            <AddDomainForm onSubmit={add} saving={saving} disabled={!list || atLimit} error={atLimit ? "This workspace has reached its email domain limit." : addError} />
        </Section>
    );

    return (
        <div className="min-w-0 space-y-4">
            {header}
            <EmailSetupStrip next={{ label: "add a sender on a verified domain", href: "/dashboard/communications/senders" }} />
            {/* DO-04 (21 Dec 2026): with no domains the form comes first; once there are domains, the list and
                the DNS details lead and "Add a domain" opens the form below them. */}
            {!hasDomains ? addSection : null}
            <Section title="Your domains" layout="split" description="Pick a domain to see its DNS records and status."
                actions={hasDomains && !showAdd ? <Button type="button" size="sm" variant="outline" disabled={atLimit} onClick={() => setShowAdd(true)}><Plus className="size-4" aria-hidden />Add a domain</Button> : undefined}>
                {list && list.domains.length ? (
                    <ul className="space-y-1" aria-label="Email domains">
                        {list.domains.map((domain) => (
                            <li key={domain.id}>
                                <button
                                    type="button"
                                    onClick={() => setSelectedId(domain.id)}
                                    aria-current={selectedId === domain.id ? "true" : undefined}
                                    className={cn("flex w-full min-w-0 items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", selectedId === domain.id && "bg-selected")}
                                >
                                    <span className="min-w-0 break-all font-medium">{domain.displayDomain}</span>
                                    <DomainStatusBadge state={domain.state} />
                                </button>
                            </li>
                        ))}
                    </ul>
                ) : (
                    <EmptyState variant="inline" icon={<Globe />} title="No domains yet" description="Add the domain your emails come from to get its DNS records." />
                )}
            </Section>
            {selectedId && detailFailedId === selectedId ? (
                <ErrorState variant="inline" title="The domain couldn't be loaded" onRetry={() => void loadDetail(selectedId)} />
            ) : detailLoading ? (
                <Section title="Set up DNS" layout="stacked"><FormSkeleton rows={3} label="Loading the domain" /></Section>
            ) : detail ? (
                <Section title="Set up DNS" layout="stacked">
                    <DomainDetail domain={detail} checking={checking} onCheck={check} onRequestRemoval={requestRemoval} retrying={retrying} onRetrySetup={retrySetup} />
                </Section>
            ) : null}
            {hasDomains && showAdd ? addSection : null}
        </div>
    );
}
