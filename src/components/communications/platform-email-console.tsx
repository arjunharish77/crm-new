"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ErrorState } from "@/components/common/error-state";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { emailRouteLabel, outboxStatusLabel } from "@/lib/communication-copy/codes";

// Communications P1-4.7: Super Admin console for platform (sign-in and security) email. The API
// answers with error codes only; the texts live here. Addresses are shown masked (first character +
// domain); a single suppressed address can be revealed with a reason, which is audited.

type Route = "SMTP" | "SES_CANARY" | "SES";
const ROUTES: Route[] = ["SMTP", "SES_CANARY", "SES"];
// UI audit 2026-12-16 (PA-02): route buttons and filter options in words, from the shared code helper.
const ROUTE_LABEL: Record<Route, string> = { SMTP: emailRouteLabel("SMTP", "platform"), SES_CANARY: emailRouteLabel("SES_CANARY", "platform"), SES: emailRouteLabel("SES", "platform") };
const PERIOD_LABEL: Record<string, string> = { "24h": "Last 24 hours", "7d": "Last 7 days" };
const SUPPRESSION_STATE_LABEL: Record<string, string> = { ACTIVE: "Active", REVOKED: "Lifted", ALL: "All" };
/** Filter options shown in words; the stored values stay the API's codes. */
function filterOptionLabel(option: string) {
    return PERIOD_LABEL[option] ?? SUPPRESSION_STATE_LABEL[option] ?? (option === "SMTP" || option === "SES" ? emailRouteLabel(option, "platform") : outboxStatusLabel(option));
}
const API = "/platform-admin/communications";
const ANY = "__any";

const ERROR_TEXT: Record<string, string> = {
    INVALID_INPUT: "Check the values and try again (a reason needs at least 3 characters).",
    CONFIRMATION_MISMATCH: "The confirmation text didn't match.",
    ROUTE_UNCHANGED: "That route is already active.",
    SETTINGS_CHANGED: "Someone else changed the settings. Reload and try again.",
    USER_NOT_FOUND: "No active user has that email address.",
    USER_AMBIGUOUS: "More than one user matches. Use the user id instead.",
    CANARY_ALREADY_INCLUDED: "That user is already included (listed, or a platform admin).",
    CANARY_NOT_LISTED: "That user isn't on the canary list.",
    CANARY_LIMIT_REACHED: "The canary list is full (200 users).",
    SUPPRESSION_NOT_FOUND: "That suppression no longer exists.",
    ALREADY_SUPPRESSED: "That address is already suppressed.",
    ALREADY_REVOKED: "That suppression was already revoked.",
    INTENT_NOT_FOUND: "That email no longer exists.",
    INTENT_CHANGED: "This email changed since you loaded the list (new evidence or another decision). Review it again.",
    NOT_FLAGGED: "This email no longer needs a manual decision.",
    STATUS_NOT_RESOLVABLE: "That decision isn't possible for this email's current status.",
    ATTEMPT_IN_PROGRESS: "A send attempt may still be in progress. Try again in a few minutes.",
    ACCEPTANCE_EVIDENCE_EXISTS: "The service recorded that the provider accepted this email, so it can't be marked failed.",
    TENANT_SCOPE_NOT_SUPPORTED: "Workspace emails can't be resolved here yet.",
    RATE_LIMITED: "Too many changes in a short time. Wait a few minutes.",
    FORBIDDEN: "Only active platform admins can do this.",
    INTERNAL_ERROR: "Something went wrong. Try again.",
};

function errorText(caught: unknown) {
    const code = (caught as { body?: { code?: string } })?.body?.code;
    return (code && ERROR_TEXT[code]) || "Something went wrong. Try again.";
}

const reasonRule = (value: string) => (value.length < 3 ? "At least 3 characters." : value.length > 500 ? "At most 500 characters." : null);

function Loading() {
    return <FormSkeleton rows={3} />;
}

function Counts({ title, values }: { title: string; values: Record<string, number> }) {
    const entries = Object.entries(values).sort((a, b) => b[1] - a[1]);
    return (
        <Card className="min-w-0 gap-2 p-4">
            <p className="text-xs font-medium text-muted-foreground">{title}</p>
            {entries.length === 0 ? <p className="text-sm text-muted-foreground">None</p> : (
                <ul className="space-y-1 text-sm">
                    {entries.map(([key, n]) => <li key={key} className="flex justify-between gap-3"><span className="truncate">{key}</span><span className="tabular-nums">{n}</span></li>)}
                </ul>
            )}
        </Card>
    );
}

// ---------------------------------------------------------------------------------------------
// Route and canary
// ---------------------------------------------------------------------------------------------
type CanaryUser = { userId: string; name: string | null; emailMasked: string; tenantName: string | null; deleted: boolean; isPlatformAdmin: boolean; pendingSesIntents: number };
type RouteStatus = {
    route: Route; updatedAt: string | null; canaryLimit: number; canaryUsers: CanaryUser[];
    platformAdmins: Array<{ userId: string; name: string | null; emailMasked: string }>;
    queuedSesIntents: number; cancelPreview: Record<Route, number>;
};

function consequence(target: Route, status: RouteStatus) {
    const n = status.cancelPreview[target] ?? 0;
    if (target === "SMTP") {
        return `New sign-in and security emails will use SMTP. ${n} queued SES email(s) will be CANCELLED, not moved to SMTP: those people must ask again (for example, request a new reset link). Emails already being sent, or waiting for a provider answer, are not touched.`;
    }
    if (target === "SES_CANARY") {
        return `Only platform admins and the ${status.canaryUsers.length} listed canary user(s) will get SES; everyone else uses SMTP. ${n} queued SES email(s) for people outside the canary will be CANCELLED; they must ask again. Emails already being sent are not touched.`;
    }
    return "Every new sign-in and security email will go through SES. Nothing is cancelled.";
}

function RouteAndCanary() {
    const [status, setStatus] = useState<RouteStatus | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [email, setEmail] = useState("");
    const [reasonDialog, askReason] = useReasonDialog();

    const load = useCallback(async () => {
        setFailed(false);
        try { setStatus(await apiFetch<RouteStatus>(API)); } catch { setFailed(true); }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const run = async (work: () => Promise<unknown>, done: string) => {
        setBusy(true);
        try {
            await work();
            toast.success(done);
            await load();
        } catch (caught) {
            toast.error(errorText(caught));
            await load();
        } finally {
            setBusy(false);
        }
    };

    const switchTo = async (target: Route) => {
        if (!status) return;
        const reason = await askReason({
            title: `Switch platform email to ${ROUTE_LABEL[target]}?`,
            description: consequence(target, status),
            label: "Reason (recorded in the platform audit log)",
            confirmLabel: `Switch to ${target}`,
            required: true,
            destructive: target === "SMTP" || (status.cancelPreview[target] ?? 0) > 0,
            validate: reasonRule,
            typedConfirmation: target,
        });
        if (reason === null) return;
        await run(() => apiFetch(API, { method: "PATCH", body: JSON.stringify({ route: target, expectedRoute: status.route, confirmation: target, reason }) }), `Platform email now uses ${target}`);
    };

    const addCanary = async () => {
        const value = email.trim();
        if (!value) return;
        const reason = await askReason({ title: "Add canary user?", description: "While the route is SES canary, this user's new sign-in and security emails go through SES.", label: "Reason", confirmLabel: "Add", required: true, validate: reasonRule });
        if (reason === null) return;
        await run(async () => {
            await apiFetch(`${API}/canary`, { method: "POST", body: JSON.stringify({ email: value, reason }) });
            setEmail("");
        }, "Canary user added");
    };

    const removeCanary = async (user: CanaryUser) => {
        if (!status) return;
        const pending = user.pendingSesIntents;
        const reason = await askReason({
            title: `Remove ${user.name ?? user.emailMasked} from the canary?`,
            description: status.route === "SES_CANARY"
                ? `${pending} queued SES email(s) for this user will be CANCELLED, not moved to SMTP; they must ask again. Their new emails will use SMTP.`
                : "The route isn't SES canary right now, so nothing is cancelled.",
            label: "Reason (recorded in the platform audit log)",
            confirmLabel: "Remove",
            required: true,
            destructive: pending > 0,
            validate: reasonRule,
        });
        if (reason === null) return;
        await run(() => apiFetch(`${API}/canary`, { method: "DELETE", body: JSON.stringify({ userId: user.userId, reason }) }), "Canary user removed");
    };

    if (failed) return <ErrorState title="Route settings couldn't be loaded" onRetry={load} />;
    if (!status) return <Loading />;
    return (
        <div className="space-y-4">
            {reasonDialog}
            <Card className="min-w-0 gap-3 p-4">
                <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium">Current route</p>
                    <Badge tone={status.route === "SMTP" ? "neutral" : status.route === "SES" ? "success" : "info"}>{ROUTE_LABEL[status.route]}</Badge>
                    {status.updatedAt ? <span className="text-xs text-muted-foreground">changed {formatWorkspaceDateTime(status.updatedAt)}</span> : null}
                </div>
                <p className="text-sm text-muted-foreground">
                    The route is chosen once when each email is created, so an email is never sent by both paths. {status.queuedSesIntents} SES email(s) are queued now.
                </p>
                <div className="flex flex-wrap gap-2">
                    {ROUTES.filter((route) => route !== status.route).map((route) => (
                        <Button key={route} variant={route === "SMTP" ? "outline" : "default"} disabled={busy} onClick={() => void switchTo(route)}>
                            Switch to {ROUTE_LABEL[route]}{status.cancelPreview[route] ? ` (cancels ${status.cancelPreview[route]})` : ""}
                        </Button>
                    ))}
                </div>
            </Card>

            <Card className="min-w-0 gap-3 p-4">
                <div>
                    <p className="text-sm font-medium">Canary users ({status.canaryUsers.length} of {status.canaryLimit})</p>
                    <p className="text-xs text-muted-foreground">Used only while the route is SES canary. Platform admins are always included.</p>
                </div>
                <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void addCanary(); }}>
                    <div className="min-w-0 flex-1 basis-64 space-y-1.5">
                        <Label htmlFor="canary-email">User email</Label>
                        <Input id="canary-email" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} />
                    </div>
                    <Button type="submit" disabled={busy || !email.trim()}>Add</Button>
                </form>
                {status.canaryUsers.length === 0 ? <p className="text-sm text-muted-foreground">No users listed.</p> : (
                    <div className="overflow-x-auto">
                        <Table>
                            <TableHeader><TableRow><TableHead>User</TableHead><TableHead>Email</TableHead><TableHead>Workspace</TableHead><TableHead>Queued SES</TableHead><TableHead /></TableRow></TableHeader>
                            <TableBody>
                                {status.canaryUsers.map((user) => (
                                    <TableRow key={user.userId}>
                                        <TableCell>{user.deleted ? <span className="text-muted-foreground">Deleted user</span> : user.name}</TableCell>
                                        <TableCell className="font-mono text-xs">{user.emailMasked}</TableCell>
                                        <TableCell>{user.tenantName ?? "Platform"}</TableCell>
                                        <TableCell className="tabular-nums">{user.pendingSesIntents}</TableCell>
                                        <TableCell className="text-right"><Button size="sm" variant="outline" disabled={busy} onClick={() => void removeCanary(user)}>Remove</Button></TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                )}
                <div>
                    <p className="mb-1 text-xs font-medium text-muted-foreground">Always included: platform admins ({status.platformAdmins.length})</p>
                    <ul className="flex flex-wrap gap-2 text-xs">
                        {status.platformAdmins.map((admin) => <li key={admin.userId}><Badge variant="outline">{admin.name} · {admin.emailMasked}</Badge></li>)}
                    </ul>
                </div>
            </Card>
        </div>
    );
}

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------
type Overview = { window: "24h" | "7d"; total: number; byStatus: Record<string, number>; byRoute: Record<string, number>; byCategory: Record<string, number>; needsManualDecision: number };
type DecisionAction = "TREAT_AS_SENT" | "TREAT_AS_FAILED" | "CLEAR_FLAG";
type ManualDecision = {
    version: string; attempts: number; openAttempts: number;
    results: Record<"ACCEPTED" | "REJECTED" | "TRANSIENT" | "UNKNOWN_ACCEPTANCE", number>;
    latestAttemptAt: string | null; latestResult: { outcome: string; errorCode: string | null; finishedAt: string } | null;
    latestEvent: { type: string; at: string } | null; deliveryState: string; hasProviderMessageId: boolean;
    attemptInLiveLease: boolean; allowedActions: DecisionAction[];
};
type IntentRow = {
    id: string; purpose: string; category: string; route: string; status: string; attempts: number; recipientMasked: string;
    errorCode: string | null; deliveryState: string; latestEventType: string | null; needsManualDecision: boolean; createdAt: string; expiresAt: string;
    manualDecision: ManualDecision | null;
};

const DECISION: Record<DecisionAction, { label: string; done: string; destructive: boolean; text: (row: IntentRow) => string }> = {
    TREAT_AS_SENT: {
        label: "Treat as sent",
        done: "Marked as sent",
        destructive: false,
        text: (row) => `The provider probably accepted this ${row.purpose} email. It becomes SENT and is never sent again.`,
    },
    TREAT_AS_FAILED: {
        label: "Treat as failed",
        done: "Marked as failed",
        destructive: true,
        text: (row) => `This ${row.purpose} email becomes FAILED. It is NOT resent automatically: the person has to ask again (for example, request a new reset link). If the provider did accept it, they may still receive it.`,
    },
    CLEAR_FLAG: {
        label: "Clear flag",
        done: "Flag cleared",
        destructive: false,
        text: (row) => `The email stays ${row.status}. Only the "manual decision" flag is removed.`,
    },
};

function EvidenceSummary({ evidence }: { evidence: ManualDecision }) {
    const results = Object.entries(evidence.results).filter(([, n]) => n > 0).map(([outcome, n]) => `${outcome} ${n}`);
    return (
        <ul className="space-y-0.5 text-xs text-muted-foreground">
            <li>
                {evidence.attempts} attempt(s){evidence.openAttempts ? `, ${evidence.openAttempts} with no recorded result` : ""}
                {evidence.latestAttemptAt ? ` · last started ${formatWorkspaceDateTime(evidence.latestAttemptAt)}` : ""}
            </li>
            <li>Results: {results.length ? results.join(", ") : "none recorded"}
                {evidence.latestResult ? ` · latest ${evidence.latestResult.outcome}${evidence.latestResult.errorCode ? ` (${evidence.latestResult.errorCode})` : ""} at ${formatWorkspaceDateTime(evidence.latestResult.finishedAt)}` : ""}
            </li>
            <li>
                Provider events: {evidence.latestEvent ? `${evidence.latestEvent.type} at ${formatWorkspaceDateTime(evidence.latestEvent.at)}, delivery ${evidence.deliveryState}` : "none"}
                {evidence.hasProviderMessageId ? " · provider message id recorded" : ""}
            </li>
        </ul>
    );
}
const STATUSES = ["QUEUED", "SENDING", "SENT", "FAILED", "SUPPRESSED", "EXPIRED", "UNKNOWN_ACCEPTANCE", "CANCELLED"];

function FilterSelect({ id, label, value, options, onChange, allowAny = true }: { id: string; label: string; value: string; options: string[]; onChange: (value: string) => void; allowAny?: boolean }) {
    return (
        <div className="space-y-1.5">
            <Label htmlFor={id}>{label}</Label>
            <Select value={value || ANY} onValueChange={(next) => onChange(next === ANY ? "" : next)}>
                <SelectTrigger id={id} className="w-44"><SelectValue /></SelectTrigger>
                <SelectContent>
                    {allowAny ? <SelectItem value={ANY}>Any</SelectItem> : null}
                    {options.map((option) => <SelectItem key={option} value={option}>{filterOptionLabel(option)}</SelectItem>)}
                </SelectContent>
            </Select>
        </div>
    );
}

function Messages() {
    const [period, setPeriod] = useState<"24h" | "7d">("24h");
    const [status, setStatus] = useState("");
    const [route, setRoute] = useState("");
    const [category, setCategory] = useState("");
    const [manual, setManual] = useState(false);
    const [overview, setOverview] = useState<Overview | null>(null);
    const [rows, setRows] = useState<IntentRow[] | null>(null);
    const [cursor, setCursor] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [reasonDialog, askReason] = useReasonDialog();
    const version = useRef(0);

    const query = useCallback((after?: string | null) => {
        const params = new URLSearchParams({ window: period });
        if (status) params.set("status", status);
        if (route) params.set("route", route);
        if (category) params.set("category", category);
        if (manual) params.set("manual", "true");
        if (after) params.set("cursor", after);
        return `${API}/messages?${params}`;
    }, [period, status, route, category, manual]);

    const load = useCallback(async () => {
        const mine = ++version.current;
        setFailed(false);
        setRows(null);
        try {
            const data = await apiFetch<{ overview: Overview; rows: IntentRow[]; nextCursor: string | null }>(query());
            if (mine !== version.current) return;
            setOverview(data.overview);
            setRows(data.rows);
            setCursor(data.nextCursor);
        } catch {
            if (mine === version.current) setFailed(true);
        }
    }, [query]);
    useEffect(() => { void load(); }, [load]);

    const more = async () => {
        if (!cursor) return;
        try {
            const data = await apiFetch<{ rows: IntentRow[]; nextCursor: string | null }>(query(cursor));
            setRows((current) => [...(current ?? []), ...data.rows]);
            setCursor(data.nextCursor);
        } catch (caught) {
            toast.error(errorText(caught));
        }
    };

    const decide = async (row: IntentRow, action: DecisionAction) => {
        const evidence = row.manualDecision;
        if (!evidence) return;
        const spec = DECISION[action];
        const reason = await askReason({
            title: `${spec.label}: ${row.purpose} to ${row.recipientMasked}?`,
            description: spec.text(row),
            label: "Reason (recorded in the platform audit log)",
            confirmLabel: spec.label,
            required: true,
            destructive: spec.destructive,
            validate: reasonRule,
            typedConfirmation: action,
        });
        if (reason === null) return;
        setBusy(true);
        try {
            await apiFetch(`${API}/messages/resolve`, {
                method: "POST",
                body: JSON.stringify({ intentId: row.id, action, expectedStatus: row.status, expectedVersion: evidence.version, confirmation: action, reason }),
            });
            toast.success(spec.done);
        } catch (caught) {
            toast.error(errorText(caught));
        } finally {
            setBusy(false);
            await load();
        }
    };

    return (
        <div className="space-y-4">
            {reasonDialog}
            <div className="flex flex-wrap items-end gap-3">
                <FilterSelect id="msg-window" label="Period" value={period} options={["24h", "7d"]} onChange={(value) => setPeriod(value === "7d" ? "7d" : "24h")} allowAny={false} />
                <FilterSelect id="msg-status" label="Status" value={status} options={STATUSES} onChange={setStatus} />
                <FilterSelect id="msg-route" label="Route" value={route} options={["SMTP", "SES"]} onChange={setRoute} />
                <FilterSelect id="msg-category" label="Category" value={category} options={["AUTHENTICATION", "SYSTEM"]} onChange={setCategory} />
                <div className="flex items-center gap-2 pb-2">
                    <Checkbox id="msg-manual" checked={manual} onCheckedChange={(checked) => setManual(checked === true)} />
                    <Label htmlFor="msg-manual">Needs a manual decision only</Label>
                </div>
            </div>
            {failed ? <ErrorState title="Messages couldn't be loaded" onRetry={load} /> : !overview || !rows ? <Loading /> : (
                <>
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        <Card className="min-w-0 gap-1 p-4">
                            <p className="text-xs font-medium text-muted-foreground">Created in the last {overview.window}</p>
                            <p className="text-2xl font-semibold tabular-nums">{overview.total}</p>
                            <p className={overview.needsManualDecision ? "text-xs text-status-warning-foreground" : "text-xs text-muted-foreground"}>
                                {overview.needsManualDecision} waiting for a manual decision (all time)
                            </p>
                        </Card>
                        <Counts title="By status" values={overview.byStatus} />
                        <Counts title="By route" values={overview.byRoute} />
                        <Counts title="By category" values={overview.byCategory} />
                    </div>
                    {rows.length === 0 ? <p className="text-sm text-muted-foreground">No platform emails match.</p> : (
                        <Card className="min-w-0 overflow-hidden py-0">
                            <div className="overflow-x-auto">
                                <Table>
                                    <TableHeader><TableRow><TableHead>Created</TableHead><TableHead>Purpose</TableHead><TableHead>Recipient</TableHead><TableHead>Route</TableHead><TableHead>Status</TableHead><TableHead>Delivery</TableHead><TableHead>Code</TableHead></TableRow></TableHeader>
                                    <TableBody>
                                        {rows.map((row) => (
                                            <Fragment key={row.id}>
                                            <TableRow className={row.manualDecision ? "border-b-0" : undefined}>
                                                <TableCell className="whitespace-nowrap text-xs">{formatWorkspaceDateTime(row.createdAt)}</TableCell>
                                                <TableCell className="text-xs">{row.purpose}</TableCell>
                                                <TableCell className="font-mono text-xs">{row.recipientMasked}</TableCell>
                                                <TableCell className="text-xs" title={row.route}>{emailRouteLabel(row.route, "platform")}</TableCell>
                                                <TableCell>
                                                    <div className="flex flex-wrap items-center gap-1">
                                                        <Badge variant="outline" title={row.status}>{outboxStatusLabel(row.status)}</Badge>
                                                        {row.needsManualDecision ? <Badge tone="warning">Manual decision</Badge> : null}
                                                    </div>
                                                </TableCell>
                                                <TableCell className="text-xs">{row.deliveryState}{row.latestEventType ? ` (${row.latestEventType})` : ""}</TableCell>
                                                <TableCell className="font-mono text-xs">{row.errorCode ?? ""}</TableCell>
                                            </TableRow>
                                            {row.manualDecision ? (
                                                <TableRow className="bg-muted/30 hover:bg-muted/30">
                                                    <TableCell colSpan={7} className="whitespace-normal">
                                                        <div className="flex flex-wrap items-start justify-between gap-3">
                                                            <EvidenceSummary evidence={row.manualDecision} />
                                                            <div className="flex flex-wrap gap-2">
                                                                {row.manualDecision.attemptInLiveLease ? (
                                                                    <p className="text-xs text-muted-foreground">A send attempt may still be in progress; decide in a few minutes.</p>
                                                                ) : row.manualDecision.allowedActions.length === 0 ? (
                                                                    <p className="text-xs text-muted-foreground">No decision is possible for this status.</p>
                                                                ) : row.manualDecision.allowedActions.map((action) => (
                                                                    <Button key={action} size="sm" variant={DECISION[action].destructive ? "outline" : "default"} disabled={busy} onClick={() => void decide(row, action)}>
                                                                        {DECISION[action].label}
                                                                    </Button>
                                                                ))}
                                                            </div>
                                                        </div>
                                                    </TableCell>
                                                </TableRow>
                                            ) : null}
                                            </Fragment>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                        </Card>
                    )}
                    {cursor ? <Button variant="outline" onClick={() => void more()}>Load more</Button> : null}
                </>
            )}
        </div>
    );
}

// ---------------------------------------------------------------------------------------------
// Quarantined provider events
// ---------------------------------------------------------------------------------------------
type QuarantineRow = {
    inboxId: string; status: string; reason: string | null; retrying: boolean; attempts: number; eventType: string; bounceType: string | null;
    occurredAt: string; receivedAt: string; configurationSet: string | null; recipientDomain: string; isSimulator: boolean; matchedScope: string | null;
};

function Quarantine() {
    const [includeRetrying, setIncludeRetrying] = useState(false);
    const [rows, setRows] = useState<QuarantineRow[] | null>(null);
    const [cursor, setCursor] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    const url = useCallback((after?: string | null) => {
        const params = new URLSearchParams();
        if (includeRetrying) params.set("includeRetrying", "true");
        if (after) params.set("cursor", after);
        return `${API}/quarantine?${params}`;
    }, [includeRetrying]);

    const load = useCallback(async () => {
        setFailed(false);
        setRows(null);
        try {
            const data = await apiFetch<{ rows: QuarantineRow[]; nextCursor: string | null }>(url());
            setRows(data.rows);
            setCursor(data.nextCursor);
        } catch {
            setFailed(true);
        }
    }, [url]);
    useEffect(() => { void load(); }, [load]);

    const more = async () => {
        if (!cursor) return;
        try {
            const data = await apiFetch<{ rows: QuarantineRow[]; nextCursor: string | null }>(url(cursor));
            setRows((current) => [...(current ?? []), ...data.rows]);
            setCursor(data.nextCursor);
        } catch (caught) {
            toast.error(errorText(caught));
        }
    };

    return (
        <div className="space-y-4">
            <p className="text-sm text-muted-foreground">Provider events that could not be applied to a message. Read only; codes, times and the recipient domain only.</p>
            <div className="flex items-center gap-2">
                <Checkbox id="q-retrying" checked={includeRetrying} onCheckedChange={(checked) => setIncludeRetrying(checked === true)} />
                <Label htmlFor="q-retrying">Include events still being retried</Label>
            </div>
            {failed ? <ErrorState title="Quarantined events couldn't be loaded" onRetry={load} /> : !rows ? <Loading /> : rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nothing is waiting for review.</p>
            ) : (
                <Card className="min-w-0 overflow-hidden py-0">
                    <div className="overflow-x-auto">
                        <Table>
                            <TableHeader><TableRow><TableHead>Received</TableHead><TableHead>Event</TableHead><TableHead>Reason</TableHead><TableHead>Domain</TableHead><TableHead>Configuration set</TableHead><TableHead>Attempts</TableHead></TableRow></TableHeader>
                            <TableBody>
                                {rows.map((row) => (
                                    <TableRow key={row.inboxId}>
                                        <TableCell className="whitespace-nowrap text-xs">{formatWorkspaceDateTime(row.receivedAt)}</TableCell>
                                        <TableCell className="text-xs">{row.eventType}{row.bounceType ? ` (${row.bounceType})` : ""}{row.isSimulator ? " · simulator" : ""}</TableCell>
                                        <TableCell>
                                            <div className="flex flex-wrap items-center gap-1">
                                                <Badge tone={row.status === "FAILED" ? "danger" : "warning"}>{row.reason ?? row.status}</Badge>
                                                {row.retrying ? <Badge variant="outline">Retrying</Badge> : null}
                                            </div>
                                        </TableCell>
                                        <TableCell className="font-mono text-xs">{row.recipientDomain}</TableCell>
                                        <TableCell className="text-xs">{row.configurationSet ?? ""}</TableCell>
                                        <TableCell className="tabular-nums">{row.attempts}</TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                </Card>
            )}
            {cursor ? <Button variant="outline" onClick={() => void more()}>Load more</Button> : null}
        </div>
    );
}

// ---------------------------------------------------------------------------------------------
// Suppressions
// ---------------------------------------------------------------------------------------------
type SuppressionRow = {
    id: string; addressMasked: string; reason: "HARD_BOUNCE" | "COMPLAINT" | "MANUAL"; createdAt: string;
    revokedAt: string | null; revokeReason: string | null; source: { eventType: string; bounceType: string | null } | null;
};

function Suppressions() {
    const [state, setState] = useState("ACTIVE");
    const [reasonFilter, setReasonFilter] = useState("");
    const [search, setSearch] = useState("");
    const [applied, setApplied] = useState("");
    const [rows, setRows] = useState<SuppressionRow[] | null>(null);
    const [cursor, setCursor] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    const [revealed, setRevealed] = useState<Record<string, string>>({});
    const [newAddress, setNewAddress] = useState("");
    const [busy, setBusy] = useState(false);
    const [reasonDialog, askReason] = useReasonDialog();

    const url = useCallback((after?: string | null) => {
        const params = new URLSearchParams({ state });
        if (reasonFilter) params.set("reason", reasonFilter);
        if (applied) params.set("address", applied);
        if (after) params.set("cursor", after);
        return `${API}/suppressions?${params}`;
    }, [state, reasonFilter, applied]);

    const load = useCallback(async () => {
        setFailed(false);
        setRows(null);
        try {
            const data = await apiFetch<{ rows: SuppressionRow[]; nextCursor: string | null }>(url());
            setRows(data.rows);
            setCursor(data.nextCursor);
        } catch {
            setFailed(true);
        }
    }, [url]);
    useEffect(() => { void load(); }, [load]);

    const more = async () => {
        if (!cursor) return;
        try {
            const data = await apiFetch<{ rows: SuppressionRow[]; nextCursor: string | null }>(url(cursor));
            setRows((current) => [...(current ?? []), ...data.rows]);
            setCursor(data.nextCursor);
        } catch (caught) {
            toast.error(errorText(caught));
        }
    };

    const act = async (work: () => Promise<unknown>, done: string) => {
        setBusy(true);
        try {
            await work();
            toast.success(done);
            await load();
        } catch (caught) {
            toast.error(errorText(caught));
        } finally {
            setBusy(false);
        }
    };

    const add = async () => {
        const address = newAddress.trim();
        if (!address) return;
        const reason = await askReason({ title: "Suppress this address?", description: "Platform sign-in and security emails to it stop until the suppression is revoked.", label: "Reason (recorded in the platform audit log)", confirmLabel: "Suppress", required: true, validate: reasonRule });
        if (reason === null) return;
        await act(async () => {
            await apiFetch(`${API}/suppressions`, { method: "POST", body: JSON.stringify({ address, reason }) });
            setNewAddress("");
        }, "Address suppressed");
    };

    const revoke = async (row: SuppressionRow) => {
        const reason = await askReason({ title: `Revoke the suppression of ${row.addressMasked}?`, description: "Platform emails to this address can be sent again. The suppression record is kept.", label: "Reason (required)", confirmLabel: "Revoke", required: true, destructive: true, validate: reasonRule });
        if (reason === null) return;
        await act(() => apiFetch(`${API}/suppressions/revoke`, { method: "POST", body: JSON.stringify({ id: row.id, reason }) }), "Suppression revoked");
    };

    const reveal = async (row: SuppressionRow) => {
        const reason = await askReason({ title: "Show the full address?", description: "Revealing an address is recorded in the platform audit log.", label: "Reason", confirmLabel: "Show", required: true, validate: reasonRule });
        if (reason === null) return;
        setBusy(true);
        try {
            const data = await apiFetch<{ id: string; address: string }>(`${API}/suppressions/reveal`, { method: "POST", body: JSON.stringify({ id: row.id, reason }) });
            setRevealed((current) => ({ ...current, [row.id]: data.address }));
        } catch (caught) {
            toast.error(errorText(caught));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="space-y-4">
            {reasonDialog}
            <Card className="min-w-0 gap-3 p-4">
                <p className="text-sm font-medium">Suppress an address</p>
                <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void add(); }}>
                    <div className="min-w-0 flex-1 basis-64 space-y-1.5">
                        <Label htmlFor="sup-new">Email address</Label>
                        <Input id="sup-new" type="email" autoComplete="off" value={newAddress} onChange={(event) => setNewAddress(event.target.value)} />
                    </div>
                    <Button type="submit" disabled={busy || !newAddress.trim()}>Suppress</Button>
                </form>
            </Card>
            <div className="flex flex-wrap items-end gap-3">
                <FilterSelect id="sup-state" label="State" value={state} options={["ACTIVE", "REVOKED", "ALL"]} onChange={(value) => setState(value || "ACTIVE")} allowAny={false} />
                <FilterSelect id="sup-reason" label="Reason" value={reasonFilter} options={["HARD_BOUNCE", "COMPLAINT", "MANUAL"]} onChange={setReasonFilter} />
                <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); setApplied(search.trim()); }}>
                    <div className="space-y-1.5">
                        <Label htmlFor="sup-search">Exact address</Label>
                        <Input id="sup-search" type="email" autoComplete="off" className="w-64" value={search} onChange={(event) => setSearch(event.target.value)} />
                    </div>
                    <Button type="submit" variant="outline">Find</Button>
                </form>
            </div>
            {failed ? <ErrorState title="Suppressions couldn't be loaded" onRetry={load} /> : !rows ? <Loading /> : rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">No suppressions match.</p>
            ) : (
                <Card className="min-w-0 overflow-hidden py-0">
                    <div className="overflow-x-auto">
                        <Table>
                            <TableHeader><TableRow><TableHead>Address</TableHead><TableHead>Reason</TableHead><TableHead>Added</TableHead><TableHead>State</TableHead><TableHead /></TableRow></TableHeader>
                            <TableBody>
                                {rows.map((row) => (
                                    <TableRow key={row.id}>
                                        <TableCell className="font-mono text-xs">{revealed[row.id] ?? row.addressMasked}</TableCell>
                                        <TableCell className="text-xs">{row.reason}{row.source?.bounceType ? ` (${row.source.bounceType})` : ""}</TableCell>
                                        <TableCell className="whitespace-nowrap text-xs">{formatWorkspaceDateTime(row.createdAt)}</TableCell>
                                        <TableCell>{row.revokedAt ? <Badge variant="outline">Revoked {formatWorkspaceDateTime(row.revokedAt)}</Badge> : <Badge tone="danger">Active</Badge>}</TableCell>
                                        <TableCell className="text-right">
                                            <div className="flex justify-end gap-2">
                                                {!revealed[row.id] ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => void reveal(row)}>Show</Button> : null}
                                                {!row.revokedAt ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void revoke(row)}>Revoke</Button> : null}
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                </Card>
            )}
            {cursor ? <Button variant="outline" onClick={() => void more()}>Load more</Button> : null}
        </div>
    );
}

export const PlatformEmailConsole = { RouteAndCanary, Messages, Quarantine, Suppressions };
