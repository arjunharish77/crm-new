"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { useLatest } from "@/hooks/use-latest";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { CANARY_SOURCES, type EmailRoutingState } from "@/lib/communication-routing/sources";
import { ErrorState } from "@/components/common/error-state";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { humanizeEnum } from "@/lib/display/status";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { StatusTone } from "@/lib/display/status";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";

// Communications P2 WP-N: Super Admin control of each workspace's email route (Q14): legacy connector ->
// canary -> Unnatify email (SES), with a 14-day rollback window, after which the legacy email connector is
// retired. Every change needs a reason and the action typed as confirmation; the API answers codes only.

const API = "/platform-admin/communications/email-routing";

type Row = { tenantId: string; tenantName: string; tenantStatus: string | null; state: EmailRoutingState; canaryPercent: number; legacyRollbackUntil: string | null; blockedAt: string | null; version: number };
type Detail = {
    routing: { tenantId: string; state: EmailRoutingState; canaryPercent: number; canaryUserIds: string[]; canarySources: string[]; canaryStartedAt: string | null; sesSince: string | null; legacyRollbackUntil: string | null; blockedAt: string | null; version: number };
    readiness: { ready: boolean; blockers: string[]; warnings: string[] };
    canary: { stats: { total: number; accepted: number; failed: number; bounced: number; complained: number; needsManualDecision: number }; health: { healthy: boolean; code: string } };
};

const STATE: Record<EmailRoutingState, { label: string; tone: StatusTone }> = {
    LEGACY: { label: "Legacy connector", tone: "neutral" },
    SES_CANARY: { label: "Trial", tone: "info" },
    SES: { label: "Unnatify email (rollback open)", tone: "success" },
    BLOCKED: { label: "Unnatify email (legacy retired)", tone: "success" },
};

const TEXT: Record<string, string> = {
    FEATURE_DISABLED_EMAIL: "Email through Unnatify is off for this workspace.",
    FEATURE_DISABLED_WORKFLOW: "Workflow email is off for this workspace.",
    DOMAIN_UNVERIFIED: "No verified sending domain.",
    CONFIGURATION_SET_NOT_READY: "The workspace's configuration sets aren't ready.",
    SENDER_NOT_READY: "No sender usable by automations for transactional mail.",
    SENDER_NOT_READY_BUSINESS_COMMUNICATION: "No automation sender for business email (those messages would be refused).",
    SENDER_NOT_READY_MARKETING: "No automation sender for marketing email (those messages would be refused).",
    CREDIT_ACCOUNT_MISSING: "No credit account.",
    PRICE_NOT_CONFIGURED: "No email price is in force.",
    NO_CREDITS_AVAILABLE: "No credits available.",
    CANARY_NO_ACCEPTED_MESSAGES: "The trial hasn't had an accepted message yet.",
    CANARY_MANUAL_DECISIONS_OPEN: "Trial messages are waiting for a manual decision.",
    CANARY_PROBLEM_RATE_HIGH: "Too many trial messages failed, bounced or were reported.",
    ROUTE_CHANGED: "Someone else changed this route. Reload and try again.",
    ROLLBACK_WINDOW_CLOSED: "The rollback window has ended.",
    TRANSITION_NOT_ALLOWED: "That change isn't possible from the current state.",
    NOT_READY: "The workspace isn't ready.",
    CANARY_UNHEALTHY: "The trial isn't healthy.",
    CANARY_EMPTY: "Choose a percentage, users or sources for the trial.",
    CANARY_USER_NOT_FOUND: "A trial user isn't in this workspace.",
    CONFIRMATION_MISMATCH: "The confirmation text didn't match.",
    INVALID_INPUT: "Check the values and try again (a reason needs at least 5 characters).",
};

function errorText(caught: unknown) {
    const body = (caught as { body?: { code?: string; blockers?: string[]; health?: string } })?.body;
    const extra = body?.blockers?.length ? ` ${body.blockers.map((code) => TEXT[code] ?? `${humanizeEnum(code)}.`).join(" ")}` : body?.health ? ` ${TEXT[body.health] ?? ""}` : "";
    return `${(body?.code && TEXT[body.code]) || "Something went wrong. Try again."}${extra}`;
}

const reasonRule = (value: string) => (value.length < 5 ? "At least 5 characters." : value.length > 1000 ? "At most 1000 characters." : null);

export function PlatformEmailRoutingConsole() {
    const [rows, setRows] = useState<Row[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [selected, setSelected] = useState<string | null>(null);
    const [loaded, setDetail] = useState<Detail | null>(null);
    // The heading and the buttons below are always about the same workspace.
    const detail = loaded?.routing.tenantId === selected ? loaded : null;
    const latestSelected = useLatest(selected);
    const [percent, setPercent] = useState("10");
    const [sources, setSources] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const [reasonDialog, askReason] = useReasonDialog();

    const load = useCallback(async () => {
        try {
            setFailed(false);
            setRows(((await apiFetch(API)) as { tenants: Row[] }).tenants);
        } catch {
            setFailed(true);
        }
    }, []);
    // The buttons act on the workspace shown, so another one's late answer must never replace it.
    const nextDetailSignal = useAbortableRequest();
    const loadDetail = useCallback(async (tenantId: string) => {
        const signal = nextDetailSignal();
        setDetail(null);
        try {
            setDetail((await apiFetch(`${API}?tenantId=${encodeURIComponent(tenantId)}`, { signal })) as Detail);
        } catch (caught) {
            if (!signal.aborted) toast.error(errorText(caught));
        }
    }, [nextDetailSignal]);
    useEffect(() => { void load(); }, [load]);
    useEffect(() => { if (selected) void loadDetail(selected); }, [selected, loadDetail]);

    const act = async (action: "START_CANARY" | "UPDATE_CANARY" | "MOVE_TO_SES" | "ROLLBACK") => {
        if (!detail) return;
        const name = rows?.find((row) => row.tenantId === detail.routing.tenantId)?.tenantName ?? "this workspace";
        const reason = await askReason({
            title: action === "ROLLBACK" ? `Roll ${name} back to its legacy email connector?` : action === "MOVE_TO_SES" ? `Move all of ${name}'s email to Unnatify email?` : `Send part of ${name}'s email through Unnatify email?`,
            description: action === "MOVE_TO_SES"
                ? "Every new email goes through Unnatify email. The legacy email connector stays available as a rollback for 14 days, then it is retired for new email. WhatsApp and SMS are not affected."
                : action === "ROLLBACK" ? "New email goes back through the workspace's own connector. Messages already queued on Unnatify email are not re-sent." : "Only the chosen share of recipients, users or sources goes through Unnatify email.",
            label: "Reason (recorded in the platform audit log)",
            confirmLabel: "Confirm",
            required: true,
            destructive: action === "ROLLBACK",
            validate: reasonRule,
            typedConfirmation: action,
        });
        if (reason === null) return;
        setBusy(true);
        try {
            const canary = action === "START_CANARY" || action === "UPDATE_CANARY" ? { percent: Math.max(0, Math.min(100, Number(percent) || 0)), userIds: [], sources } : undefined;
            await apiFetch(API, { method: "PUT", body: JSON.stringify({ tenantId: detail.routing.tenantId, action, reason, confirmation: action, expectedVersion: detail.routing.version, ...(canary ? { canary } : {}) }) });
            toast.success("Email route changed");
        } catch (caught) {
            toast.error(errorText(caught));
        } finally {
            setBusy(false);
            await load();
            if (latestSelected.current === detail.routing.tenantId) await loadDetail(detail.routing.tenantId);
        }
    };

    if (failed) return <ErrorState title="Couldn't load email routes" onRetry={load} />;
    if (!rows) return <FormSkeleton rows={3} />;
    const state = detail?.routing.state;
    const selectedName = rows.find((row) => row.tenantId === selected)?.tenantName;
    const problems = detail ? [...detail.readiness.blockers, ...detail.readiness.warnings] : [];
    return (
        <div className="min-w-0">
            {reasonDialog}
            {/* The list and the chosen workspace's route side by side on a wide screen, stacked below it. */}
            <div className="grid min-w-0 gap-x-8 lg:grid-cols-2 lg:items-start">
            <Section title="Workspaces" description="Choose a workspace to see whether it is ready and to change its email route." className="lg:border-b-0">
                <div className="overflow-x-auto">
                    <Table exportName="Email routes" data-phone-cards>
                        <TableHeader><TableRow><TableHead>Workspace</TableHead><TableHead>Route</TableHead><TableHead>Rollback until</TableHead></TableRow></TableHeader>
                        <TableBody>
                            {rows.map((row) => (
                                <TableRow key={row.tenantId} className="cursor-pointer" data-selected={row.tenantId === selected} data-state={row.tenantId === selected ? "selected" : undefined} onClick={() => setSelected(row.tenantId)}>
                                    <TableCell className="break-words">
                                        <button type="button" aria-pressed={row.tenantId === selected} className="rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={(event) => { event.stopPropagation(); setSelected(row.tenantId); }}>{row.tenantName}</button>
                                    </TableCell>
                                    <TableCell><StatusBadge tone={STATE[row.state].tone} label={row.state === "SES_CANARY" ? `Trial ${row.canaryPercent}%` : STATE[row.state].label} /></TableCell>
                                    <TableCell>{row.legacyRollbackUntil ? formatWorkspaceDateTime(row.legacyRollbackUntil) : "—"}</TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
                {!rows.length ? <p className="text-sm text-muted-foreground">No workspaces yet.</p> : null}
            </Section>
            <Section title={selectedName ? `Route for ${selectedName}` : "Route"} description="Moving forward needs the workspace to be ready; moving all email needs a healthy trial." className="lg:pt-0">
                {!selected ? <p className="text-sm text-muted-foreground">Choose a workspace from the list.</p> : !detail ? <FormSkeleton rows={3} /> : (
                    <div className="min-w-0 space-y-3 text-sm">
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">Now</span><StatusBadge tone={STATE[detail.routing.state].tone} label={STATE[detail.routing.state].label} />
                            <StatusBadge tone={detail.readiness.ready ? "success" : "warning"} label={detail.readiness.ready ? "Ready to move" : "Not ready to move"} />
                        </div>
                        {detail.routing.legacyRollbackUntil ? <p>Legacy connector kept as a rollback until {formatWorkspaceDateTime(detail.routing.legacyRollbackUntil)}.</p> : null}
                        {problems.length ? (
                            <div>
                                <p className="font-medium">{detail.readiness.ready ? "To check" : "What is missing"}</p>
                                <ul className="list-disc pl-5">{problems.map((code) => <li key={code} title={code}>{TEXT[code] ?? `${humanizeEnum(code)}.`}</li>)}</ul>
                            </div>
                        ) : null}
                        {state === "SES_CANARY" ? (
                            <p>Trial: {detail.canary.stats.accepted} accepted of {detail.canary.stats.total}; {detail.canary.health.healthy ? "healthy" : TEXT[detail.canary.health.code] ?? `${humanizeEnum(detail.canary.health.code)}.`}</p>
                        ) : null}
                        {state === "LEGACY" || state === "SES_CANARY" ? (
                            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                                <div className="space-y-1"><Label htmlFor="canary-percent">Trial share of recipients (%)</Label><Input id="canary-percent" inputMode="numeric" value={percent} onChange={(event) => setPercent(event.target.value)} /></div>
                                <fieldset className="space-y-1"><legend className="text-sm font-medium">Sources that send all their email through the trial</legend>
                                    <div className="flex flex-wrap gap-x-3 gap-y-1.5">{CANARY_SOURCES.map((source) => (
                                        <div key={source} className="flex items-center gap-1.5 text-xs">
                                            <Checkbox id={`canary-source-${source}`} checked={sources.includes(source)} onCheckedChange={(checked) => setSources((current) => checked === true ? [...current.filter((item) => item !== source), source] : current.filter((item) => item !== source))} />
                                            <Label htmlFor={`canary-source-${source}`} className="text-xs font-normal" title={source}>{humanizeEnum(source)}</Label>
                                        </div>
                                    ))}</div>
                                </fieldset>
                            </div>
                        ) : null}
                        <div className="flex flex-wrap gap-2">
                            {state === "SES_CANARY" || state === "SES" ? <Button type="button" variant="outline" className="border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive" disabled={busy} onClick={() => act("ROLLBACK")}>Roll back to legacy</Button> : null}
                            {state === "SES_CANARY" ? <Button type="button" variant="outline" disabled={busy} onClick={() => act("UPDATE_CANARY")}>Update trial</Button> : null}
                            {state === "LEGACY" ? <Button type="button" disabled={busy} onClick={() => act("START_CANARY")}>Start trial</Button> : null}
                            {state === "SES_CANARY" ? <Button type="button" disabled={busy} onClick={() => act("MOVE_TO_SES")}>Move all email</Button> : null}
                        </div>
                    </div>
                )}
            </Section>
            </div>
        </div>
    );
}
