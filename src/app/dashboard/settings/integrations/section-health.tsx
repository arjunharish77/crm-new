"use client";

import { HoverLink } from "@/components/common/hover-link";
import { CheckCircle2, Ban, Info, AlertTriangle, Loader2, RefreshCw, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { StatusBadge } from "@/components/common/status-badge";
import { ErrorState } from "@/components/common/error-state";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { formatWorkspaceTime } from "@/lib/date-format";
import { connectorFixSection, connectorHealthStatus, type ConnectorHealthCheck, type IntegrationSectionId } from "./integrations-shared";
import type { IntegrationsSettings } from "./use-integrations-settings";
import { channelProviderHref } from "../messaging/channel-pages";

const FIX_LABEL: Partial<Record<IntegrationSectionId, string>> = {
    messaging: "Set up its provider",
    "phone-system": "Set up in Phone system",
    webhooks: "Set up in Webhooks",
};

// The "Set up" link for a connector that isn't working: only to a tab this workspace can open.
export function connectorFixLink(check: Pick<ConnectorHealthCheck, "key" | "status">, visible: { dataPlatformEnabled: boolean; telephonyEnabled: boolean }) {
    if (check.status === "ok") return null;
    const section = connectorFixSection(check.key);
    if (!section) return null;
    if (section === "webhooks" && !visible.dataPlatformEnabled) return null;
    if (section === "phone-system" && !visible.telephonyEnabled) return null;
    // Each channel's provider has its own page in Settings › Messaging & AI (the one screen for three
    // channels, ?section=messaging, only lists them now).
    if (section === "messaging") return { href: channelProviderHref(check.key), label: FIX_LABEL.messaging ?? "Set up" };
    return { href: `/dashboard/settings/integrations?section=${section}`, label: FIX_LABEL[section] ?? "Set up" };
}

// The "health" section of Settings › Integrations, moved here from page.tsx.
// UI audit 2026-12-16: IN-11 sentence-case heading, StatusBadge with words ("Not set up", not
// "not configured"), and a link to the tab that sets up each connector; IN-13 skeleton and inline error.
export function ConnectionHealthSection({ s }: { s: IntegrationsSettings }) {
    const { sectionState, connectorHealth, connectorHealthCheckedAt, loadingHealth, fetchConnectorHealth, dataPlatformEnabled, telephonyEnabled } = s;
    return (
        <div className="min-w-0">{sectionState.health === 'loading' ? <FormSkeleton rows={3} label="Loading connection health" /> : sectionState.health === 'error' ? <ErrorState variant="inline" title="Connection health couldn't be loaded" description="Check your connection and try again." onRetry={fetchConnectorHealth} /> : <>
                    <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
                        {/* The tab is the visible heading; this one is kept for screen readers. */}
                        <h2 className="sr-only">Connection health</h2>
                        <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">
                            Live status of the systems this CRM depends on.{connectorHealthCheckedAt ? ` Last checked ${formatWorkspaceTime(connectorHealthCheckedAt)}.` : ''}
                        </p>
                        <Button variant="outline" size="sm" onClick={fetchConnectorHealth} disabled={loadingHealth} aria-busy={loadingHealth || undefined}>
                            <RefreshCw aria-hidden className={loadingHealth ? 'size-4 animate-spin' : 'size-4'} />
                            Refresh
                        </Button>
                    </div>

                    {loadingHealth && connectorHealth.length === 0 ? (
                        <div className="flex justify-center py-5" role="status">
                            <Loader2 aria-hidden className="size-6 animate-spin text-primary" />
                            <span className="sr-only">Checking connections</span>
                        </div>
                    ) : connectorHealth.length === 0 ? (
                        <Alert variant="info">
                            <Info />
                            <AlertDescription>Click Refresh to check connection health.</AlertDescription>
                        </Alert>
                    ) : (
                        <div className="overflow-hidden rounded-lg border bg-card">
                            <div className="divide-y">
                                {connectorHealth.map((check) => {
                                    const fix = connectorFixLink(check, { dataPlatformEnabled, telephonyEnabled });
                                    return (
                                    <div key={check.key} className="flex min-h-9 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5 text-sm">
                                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                                            {check.status === 'ok' && <CheckCircle2 aria-hidden className="size-4 shrink-0 text-status-success-foreground" />}
                                            {check.status === 'degraded' && <AlertTriangle aria-hidden className="size-4 shrink-0 text-status-warning-foreground" />}
                                            {check.status === 'error' && <XCircle aria-hidden className="size-4 shrink-0 text-destructive" />}
                                            {check.status === 'not_configured' && <Ban aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
                                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                                                <span className="font-medium">{check.label}</span>
                                                {check.detail && <span className="break-words text-xs text-muted-foreground">{check.detail}</span>}
                                            </div>
                                        </div>
                                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                                            {typeof check.latencyMs === 'number' && (
                                                <span className="text-xs text-muted-foreground">{check.latencyMs} ms</span>
                                            )}
                                            <StatusBadge {...connectorHealthStatus(check.status)} />
                                            {fix ? (
                                                <Button asChild variant="outline" size="sm">
                                                    <HoverLink href={fix.href} aria-label={`${fix.label} (${check.label})`}>{fix.label}</HoverLink>
                                                </Button>
                                            ) : null}
                                        </div>
                                    </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </>}</div>
    );
}
