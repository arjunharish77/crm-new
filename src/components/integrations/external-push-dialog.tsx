"use client";

import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Share2, Send, CheckCircle2, XCircle, Loader2 } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { apiFetch } from "@/lib/api";
import { isWorkspaceAdmin } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";

const LEAD_ONLY_VALUE = "__lead_only__";
const SETTINGS_HREF = "/dashboard/settings/integrations?section=external-push";
const SETTINGS_PATH = "Settings › Integrations › External push";

interface ExternalPushDialogProps {
    open: boolean;
    onClose: () => void;
    leadId?: string | null;
    opportunityId?: string | null;
    /** Other Opportunities linked to this Lead (Lead-page trigger only) -- shown as a picker when there's more than one. */
    linkedOpportunities?: Array<{ id: string; title?: string; name?: string }>;
    onPushed?: () => void;
}

interface PreviewState {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: unknown;
    unresolvedTokens: string[];
    authType: string;
}

/**
 * On an opportunity's own page: its lead can be one this person can't open (a colleague's lead, a role
 * without Leads). The server checks each record and says the lead isn't there; the opportunity is then
 * sent alone. On a lead's own page the lead is what is being pushed, so nothing changes there.
 */
export function leadIsClosed(error: unknown, ids: { leadId?: string | null; opportunityId?: string | null }): boolean {
    return !!ids.leadId && !!ids.opportunityId && (error as { body?: { code?: string } } | null)?.body?.code === "LEAD_NOT_FOUND";
}

function ExternalPushDialogContent({ open, onClose, leadId, opportunityId, linkedOpportunities, onPushed }: ExternalPushDialogProps) {
    const { user } = useAuth();
    // Settings is for admins; anyone else is told whom to ask.
    const isAdmin = isWorkspaceAdmin(user as any);
    // null = still loading. With nothing to choose, the window says where to set one up (UI review 23 Dec 2026, W8).
    const [integrations, setIntegrations] = useState<any[] | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [integrationId, setIntegrationId] = useState("");
    const [selectedOpportunityId, setSelectedOpportunityId] = useState<string>("");
    const [preview, setPreview] = useState<PreviewState | null>(null);
    const [loadingPreview, setLoadingPreview] = useState(false);
    const [sending, setSending] = useState(false);
    const [result, setResult] = useState<any>(null);
    // The opportunity's lead turned out to be closed to this person: only the opportunity is sent.
    const [leadClosed, setLeadClosed] = useState(false);
    const sentLeadId = leadClosed ? null : leadId;

    const showOpportunityPicker = Boolean(leadId) && !opportunityId && (linkedOpportunities?.length ?? 0) > 1;
    const effectiveOpportunityId = opportunityId || (showOpportunityPicker
        ? (selectedOpportunityId === LEAD_ONLY_VALUE ? null : selectedOpportunityId || null)
        : linkedOpportunities?.[0]?.id ?? null);

    const loadIntegrations = useCallback(() => {
        setIntegrations(null);
        setLoadFailed(false);
        apiFetch("/settings/integrations/external")
            .then((data) => {
                const active = Array.isArray(data) ? data.filter((item: any) => item.isActive) : [];
                setIntegrations(active);
                setIntegrationId((current) => (active.some((item: any) => item.id === current) ? current : active[0]?.id || ""));
            })
            .catch(() => { setIntegrations([]); setLoadFailed(true); });
    }, []);
    useEffect(() => {
        if (open) loadIntegrations();
    }, [open, loadIntegrations]);

    useEffect(() => {
        if (!open) {
            setResult(null);
            setPreview(null);
            setSelectedOpportunityId("");
            setLeadClosed(false);
        }
    }, [open]);

    useEffect(() => {
        if (!open || !integrationId || result) return;
        if (showOpportunityPicker && !selectedOpportunityId) {
            setPreview(null);
            return;
        }
        setLoadingPreview(true);
        apiFetch(`/external-integrations/${integrationId}/push`, {
            method: "POST",
            body: JSON.stringify({ leadId: sentLeadId, opportunityId: effectiveOpportunityId, dryRun: true }),
        })
            .then((data) => setPreview(data))
            .catch((error) => {
                setPreview(null);
                if (leadIsClosed(error, { leadId: sentLeadId, opportunityId })) setLeadClosed(true);
            })
            .finally(() => setLoadingPreview(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, integrationId, effectiveOpportunityId, showOpportunityPicker, selectedOpportunityId, result, leadClosed]);

    const handleSend = async () => {
        if (!integrationId) return;
        setSending(true);
        try {
            const data = await apiFetch(`/external-integrations/${integrationId}/push`, {
                method: "POST",
                body: JSON.stringify({ leadId: sentLeadId, opportunityId: effectiveOpportunityId }),
            });
            setResult(data);
            onPushed?.();
        } catch (error: any) {
            setResult({ status: "FAILED", errorMessage: error?.message || "Failed to push" });
        } finally {
            setSending(false);
        }
    };

    const handleClose = () => {
        onClose();
        setResult(null);
    };

    const opportunityOptions = useMemo(() => linkedOpportunities ?? [], [linkedOpportunities]);
    const canSend = Boolean(integrationId) && !(showOpportunityPicker && !selectedOpportunityId);

    return (
        <StandardDialog
            open={open}
            onClose={handleClose}
            title="Push to external system"
            icon={<Share2 className="size-4" />}
            maxWidth="sm"
            actions={integrations && integrations.length === 0 && !loadFailed ? (
                <>
                    <Button variant="outline" onClick={handleClose}>Close</Button>
                    {isAdmin ? <Button asChild><Link href={SETTINGS_HREF} onClick={handleClose}>Open External push settings</Link></Button> : null}
                </>
            ) : undefined}
        >
            {!integrations ? (
                <p role="status" className="py-3 text-sm text-muted-foreground">Loading…</p>
            ) : loadFailed ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <span>The external systems couldn&apos;t be loaded.</span>
                    <Button variant="outline" size="sm" onClick={loadIntegrations}>Try again</Button>
                </div>
            ) : integrations.length === 0 ? (
                <EmptyState
                    variant="inline"
                    icon={<Share2 />}
                    title="No external system is set up yet"
                    description={isAdmin
                        ? `This sends the record to another system, such as a university's own software. Add one in ${SETTINGS_PATH}, switch it on, then come back here.`
                        : `This sends the record to another system. Ask a workspace admin to add one in ${SETTINGS_PATH}.`}
                />
            ) : (
                <div className="space-y-4">
                    <div className="space-y-1.5">
                        <Label>Integration</Label>
                        <Select value={integrationId} onValueChange={(value) => { setIntegrationId(value); setResult(null); }}>
                            <SelectTrigger className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {integrations.map((integration) => (
                                    <SelectItem key={integration.id} value={integration.id}>{integration.name}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>

                    {showOpportunityPicker && (
                        <div className="space-y-1.5">
                            <Label>Opportunity</Label>
                            <Select value={selectedOpportunityId || undefined} onValueChange={(value) => { setSelectedOpportunityId(value); setResult(null); }}>
                                <SelectTrigger className="w-full">
                                    <SelectValue placeholder="Choose which Opportunity to include" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value={LEAD_ONLY_VALUE}>Lead only (no Opportunity)</SelectItem>
                                    {opportunityOptions.map((opportunity) => (
                                        <SelectItem key={opportunity.id} value={opportunity.id}>
                                            {opportunity.title || opportunity.name || "Untitled opportunity"}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    )}

                    {!result && (
                        <div className="space-y-1.5">
                            <Label>Request Preview</Label>
                            {leadClosed ? <p className="text-xs text-muted-foreground">Only the opportunity is sent. Its lead is one you can&apos;t open.</p> : null}
                            {loadingPreview ? (
                                <div className="flex items-center gap-2 rounded-md border p-3 text-sm text-muted-foreground">
                                    <Loader2 className="size-4 animate-spin" />
                                    Building preview…
                                </div>
                            ) : preview ? (
                                <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs">
                                    <div className="break-all font-mono">
                                        <span className="font-bold">{preview.method}</span> {preview.url}
                                    </div>
                                    <div className="font-mono text-muted-foreground">
                                        Auth: {preview.authType}
                                    </div>
                                    {Object.keys(preview.headers ?? {}).length > 0 && (
                                        <pre className="max-h-24 overflow-auto whitespace-pre-wrap font-mono">{JSON.stringify(preview.headers, null, 2)}</pre>
                                    )}
                                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono">{JSON.stringify(preview.body, null, 2)}</pre>
                                    {preview.unresolvedTokens?.length > 0 && (
                                        <p className="text-status-warning-foreground">
                                            Unresolved tokens (will send empty): {preview.unresolvedTokens.join(", ")}
                                        </p>
                                    )}
                                </div>
                            ) : (
                                <p className="text-xs text-muted-foreground">Select an integration to preview the request.</p>
                            )}
                        </div>
                    )}

                    {result && (
                        <Alert variant={result.status === "SUCCESS" ? "default" : "destructive"}>
                            {result.status === "SUCCESS" ? <CheckCircle2 className="size-4" /> : <XCircle className="size-4" />}
                            <AlertTitle>{result.status === "SUCCESS" ? "Pushed successfully" : "Push failed"}</AlertTitle>
                            <AlertDescription>
                                {result.status === "SUCCESS"
                                    ? result.externalRecordId
                                        ? `External record ID: ${result.externalRecordId}`
                                        : "The external system accepted the request."
                                    : result.errorMessage || `Request failed with status ${result.responseStatusCode ?? "unknown"}`}
                            </AlertDescription>
                        </Alert>
                    )}

                    <div className="flex justify-end gap-2">
                        {result ? (
                            <Button variant="outline" onClick={() => setResult(null)}>Push again</Button>
                        ) : (
                            <Button onClick={handleSend} disabled={!canSend || sending}>
                                {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                                {sending ? "Sending…" : "Send"}
                            </Button>
                        )}
                    </div>
                </div>
            )}
        </StandardDialog>
    );
}

// Hidden while the tenant's Data Platform module is off (external pushes are refused server-side).
export function ExternalPushDialog(props: ExternalPushDialogProps) {
    const dataPlatformEnabled = useModuleEnabled("DATA_PLATFORM");
    if (!dataPlatformEnabled) return null;
    return <ExternalPushDialogContent {...props} />;
}
