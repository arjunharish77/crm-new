"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { useLatest } from "@/hooks/use-latest";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ErrorState } from "@/components/common/error-state";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { humanizeEnum, type StatusTone } from "@/lib/display/status";
import { countOf } from "@/lib/display/labels";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";

// Communications P3 WP-3K: Super Admin view of email reputation and sending safety. Every workspace's
// state (NORMAL / WARNED / RESTRICTED / PAUSED), what observe-only mode would have done, 7-day and
// 24-hour bounce and complaint rates per workspace, domain and sender, warm-up progress and daily caps,
// and the remediation actions (restore, pause, restrict, warm-up), each with a reason and audited.
// The API answers with codes only; the texts live here.

const API = "/platform-admin/communications/reputation";
type State = "NORMAL" | "WARNED" | "RESTRICTED" | "PAUSED";

type WindowView = {
    scope: string; scopeKey: string; window: string; since: string | null; accepted: number; hardBounces: number; complaints: number; rejects: number;
    bounceRatePercent: number | null; complaintRatePercent: number | null; rejectRatePercent: number | null; sufficient: boolean; level: State; computedAt: string | null; label?: string | null;
};
type Warmup = { stage: number; streak: number; lastDay: string | null; capOverride: number | null; dailyCap: number; warmupCap: number; shareCap: number; capSource: string; usedLast24h: number };
export type StateView = { scope: string; scopeKey: string; state: State; observedState: State; reasonCodes: string[]; stateChangedAt: string | null; evaluateFrom: string | null; lastEvaluatedAt: string | null; warmup: Warmup; version: number };
type EventView = { id: string; tenantName: string | null; scope: string; scopeKey: string; kind: string; fromState: State | null; toState: State | null; enforced: boolean; mode: string; reasonCodes: string[]; actorEmail: string | null; note: string | null; warmupStage: number | null; createdAt: string | null };
type Settings = {
    thresholds: { bounce: { warnPpm: number; restrictPpm: number; pausePpm: number }; complaint: { warnPpm: number; restrictPpm: number; pausePpm: number } };
    windows: Array<{ key: string; hours: number; minAccepted: number }>;
    warmup: { baseCap: number; healthyDaysToDouble: number; accountSharePpm: number; minAcceptedForHealthyDay: number; maxStage: number };
    accountDailyQuota: number; version: number;
};
type Account = { readable: boolean; accepted24h: number | null; tenantAccepted24h: number | null; platformAccepted24h: number | null; accountPausedErrors1h: number | null; lastAccountPausedAt: string | null; configuredDailyQuota: number; usagePercent: number | null; serviceHeartbeats: Array<{ worker: string; seenAt: string | null }> };
type Overview = { mode: "OBSERVE" | "ENFORCE"; settings: Settings; account: Account; tenants: Array<StateView & { tenantId: string; tenantName: string; domainsNeedingAttention: number; windows: WindowView[] }>; recentEvents: EventView[] };
type Detail = { mode: string; tenant: { id: string; name: string; status: string }; state: StateView | null; domains: Array<{ domainId: string; domain: string; domainState: string; reputation: StateView | null }>; windows: WindowView[]; history: EventView[] };

const ERROR_TEXT: Record<string, string> = {
    INVALID_INPUT: "Check the values and try again (a reason needs at least 5 characters).",
    CONFIRMATION_MISMATCH: "The confirmation text didn't match.",
    STATE_CHANGED: "Someone else changed this state. Reload and try again.",
    STATE_UNCHANGED: "Nothing to change: it is already in that state.",
    INVALID_TRANSITION: "That change isn't possible from the current state. Restore first.",
    SETTINGS_CHANGED: "Someone else changed the settings. Reload and try again.",
    SETTINGS_INVALID: "The settings aren't valid: thresholds must rise from warning to pause, and every value must be in range.",
    TENANT_NOT_FOUND: "Workspace not found.",
    DOMAIN_NOT_FOUND: "That sending domain doesn't belong to this workspace.",
    RATE_LIMITED: "Too many changes in a short time. Wait a few minutes.",
    FORBIDDEN: "Only active platform admins can do this.",
    INTERNAL_ERROR: "Something went wrong. Try again.",
};
export function reputationErrorText(caught: unknown) {
    const code = (caught as { body?: { code?: string } })?.body?.code;
    return (code && ERROR_TEXT[code]) || "Something went wrong. Try again.";
}

const STATE_TEXT: Record<State, { label: string; tone: StatusTone }> = {
    NORMAL: { label: "Normal", tone: "success" },
    WARNED: { label: "Warned", tone: "warning" },
    RESTRICTED: { label: "Marketing paused", tone: "danger" },
    PAUSED: { label: "All email paused", tone: "danger" },
};
const KIND_TEXT: Record<string, string> = {
    AUTO_ESCALATED: "Raised automatically",
    AUTO_CLEARED: "Warning cleared automatically",
    OBSERVED_WOULD_ESCALATE: "Would have been raised (observe-only)",
    OBSERVED_WOULD_CLEAR: "Would have been cleared (observe-only)",
    MANUAL_PAUSED: "Paused by a platform admin",
    MANUAL_RESTRICTED: "Restricted by a platform admin",
    RESTORED: "Restored by a platform admin",
    WARMUP_ADVANCED: "Warm-up cap doubled",
    WARMUP_CHANGED: "Warm-up changed by a platform admin",
};

// Reason codes are "<metric>_<level>_<window>" (rules.ts reasonCode), e.g. BOUNCE_PAUSED_7D. Shown in
// words; the code stays as a tooltip because the audit log and alerts quote it.
const REASON_METRIC: Record<string, string> = { BOUNCE: "Bounce rate", COMPLAINT: "Complaint rate", REJECT: "Reject rate" };
const REASON_LEVEL: Record<string, string> = { WARNED: "over the warning limit", RESTRICTED: "over the limit that pauses marketing", PAUSED: "over the limit that pauses all email" };
export function reasonText(code: string) {
    const match = /^([A-Z]+)_(WARNED|RESTRICTED|PAUSED)_(7D|24H)$/.exec(code);
    if (!match || !REASON_METRIC[match[1]]) return humanizeEnum(code);
    return `${REASON_METRIC[match[1]]} ${REASON_LEVEL[match[2]]} (${match[3] === "7D" ? "last 7 days" : "last 24 hours"})`;
}
function ReasonList({ codes, className }: { codes: string[]; className?: string }) {
    return <span className={className}>{codes.map((code, index) => <span key={code} title={code}>{index ? "; " : ""}{reasonText(code)}</span>)}</span>;
}
const workerName = (value: string) => humanizeEnum(value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[.:]+/g, "_"));
const DESTRUCTIVE_OUTLINE = "border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive";

export function SendingStateBadge({ state, observed }: { state: State; observed?: State }) {
    const text = STATE_TEXT[state] ?? STATE_TEXT.PAUSED;
    return (
        <span className="inline-flex flex-wrap items-center gap-1">
            <StatusBadge tone={text.tone} label={text.label} />
            {observed && observed !== state ? <StatusBadge tone="info" label={`Would be: ${(STATE_TEXT[observed] ?? STATE_TEXT.PAUSED).label}`} /> : null}
        </span>
    );
}

const pct = (value: number | null) => (value === null ? "—" : `${value.toFixed(value < 0.1 ? 3 : 2)} %`);
const ppmPct = (ppm: number) => `${(ppm / 10_000).toFixed(ppm < 1_000 ? 3 : 2)} %`;
const reasonRule = (value: string) => (value.length < 5 ? "At least 5 characters." : value.length > 1000 ? "At most 1000 characters." : null);

function windowCell(windows: WindowView[], key: string) {
    const window = windows.find((w) => w.window === key);
    if (!window) return "No sends";
    if (!window.sufficient) return `${window.accepted} sent (too few to judge)`;
    return `${pct(window.bounceRatePercent)} bounce · ${pct(window.complaintRatePercent)} complaint (${window.accepted})`;
}

export function SharedAccountNotice({ mode }: { mode: Overview["mode"] }) {
    return (
        <div className="space-y-1 rounded-md bg-status-warning p-3 text-sm text-status-warning-foreground" role="note">
            <p className="font-medium">All workspaces share one Amazon SES account.</p>
            <p>Its quota, reputation and enforcement status are shared. These controls contain one workspace&apos;s problems; they do not isolate the account, so one workspace&apos;s bad campaign can still affect everyone, including sign-in email.</p>
            <p>
                Mode: <strong>{mode === "ENFORCE" ? "Enforcing" : "Observe only"}</strong>
                {mode === "ENFORCE" ? ". Sending is limited and paused automatically at the limits below." : ". Crossing a limit is recorded and alerted, but nothing is held automatically. Warm-up limits and anything you do here still apply."}
            </p>
        </div>
    );
}

function AccountPanel({ account, settings }: { account: Account; settings: Settings }) {
    return (
        <Section title="Shared SES account" description="Read from what the communications service records. The CRM never calls AWS from here.">
            {account.readable ? (
                <div className="space-y-1 text-sm">
                    <p>Accepted in the last 24 hours: <strong>{account.accepted24h ?? 0}</strong> (workspaces {account.tenantAccepted24h ?? 0}, platform {account.platformAccepted24h ?? 0}) of the configured {settings.accountDailyQuota.toLocaleString()} per 24 hours ({pct(account.usagePercent)}).</p>
                    <p className={account.accountPausedErrors1h ? "text-destructive" : "text-muted-foreground"}>
                        {account.accountPausedErrors1h ? `SES refused ${account.accountPausedErrors1h} sends as account paused or suspended in the last hour.` : "No account pause or suspension reported by SES in the last hour."}
                        {account.lastAccountPausedAt ? ` Last seen ${formatWorkspaceDateTime(account.lastAccountPausedAt)}.` : ""}
                    </p>
                    <p className="text-muted-foreground">Workers last heard from: {account.serviceHeartbeats.length ? account.serviceHeartbeats.map((beat) => `${workerName(beat.worker).toLowerCase()} ${beat.seenAt ? formatWorkspaceDateTime(beat.seenAt) : "never"}`).join(", ") : "none"}.</p>
                </div>
            ) : <p className="text-sm text-muted-foreground">The communications service&apos;s records aren&apos;t readable by this login, so account usage can&apos;t be shown.</p>}
        </Section>
    );
}

function SettingsPanel({ settings, onSaved }: { settings: Settings; onSaved: () => Promise<void> }) {
    const w7 = settings.windows.find((w) => w.key === "7D")?.minAccepted ?? 200;
    const w24 = settings.windows.find((w) => w.key === "24H")?.minAccepted ?? 100;
    const initial = {
        bounceWarnPpm: settings.thresholds.bounce.warnPpm, bounceRestrictPpm: settings.thresholds.bounce.restrictPpm, bouncePausePpm: settings.thresholds.bounce.pausePpm,
        complaintWarnPpm: settings.thresholds.complaint.warnPpm, complaintRestrictPpm: settings.thresholds.complaint.restrictPpm, complaintPausePpm: settings.thresholds.complaint.pausePpm,
        window7dMinAccepted: w7, window24hMinAccepted: w24, warmupBaseCap: settings.warmup.baseCap, warmupHealthyDays: settings.warmup.healthyDaysToDouble,
        warmupAccountSharePpm: settings.warmup.accountSharePpm, warmupMinAcceptedPerDay: settings.warmup.minAcceptedForHealthyDay, warmupMaxStage: settings.warmup.maxStage,
        accountDailyQuota: settings.accountDailyQuota,
    };
    const [values, setValues] = useState(initial);
    const [editing, setEditing] = useState(false);
    const [reasonDialog, askReason] = useReasonDialog();
    const labels: Record<keyof typeof initial, string> = {
        bounceWarnPpm: "Bounces: warn at (per million)", bounceRestrictPpm: "Bounces: pause marketing at (per million)", bouncePausePpm: "Bounces: pause all email at (per million)",
        complaintWarnPpm: "Complaints: warn at (per million)", complaintRestrictPpm: "Complaints: pause marketing at (per million)", complaintPausePpm: "Complaints: pause all email at (per million)",
        window7dMinAccepted: "Fewest sends to judge 7 days", window24hMinAccepted: "Fewest sends to judge 24 hours", warmupBaseCap: "Warm-up cap on the first day",
        warmupHealthyDays: "Healthy days before the cap doubles", warmupAccountSharePpm: "Largest share of the account quota (per million)", warmupMinAcceptedPerDay: "Sends for a day to count as healthy",
        warmupMaxStage: "Most times the cap can double", accountDailyQuota: "Account quota for 24 hours",
    };
    const save = async () => {
        const reason = await askReason({ title: "Change reputation settings?", description: "New thresholds apply from the next evaluation (every few minutes). They affect every workspace.", label: "Reason (recorded in the platform audit log)", confirmLabel: "Save settings", required: true, validate: reasonRule });
        if (reason === null) return;
        try {
            await apiFetch(API, { method: "PUT", body: JSON.stringify({ ...values, reason, expectedVersion: settings.version }) });
            toast.success("Settings saved");
            setEditing(false);
            await onSaved();
        } catch (caught) {
            toast.error(reputationErrorText(caught));
        }
    };
    return (
        <Section
            title="Thresholds and warm-up"
            description={`Bounce ${ppmPct(settings.thresholds.bounce.warnPpm)} / ${ppmPct(settings.thresholds.bounce.restrictPpm)} / ${ppmPct(settings.thresholds.bounce.pausePpm)} and complaint ${ppmPct(settings.thresholds.complaint.warnPpm)} / ${ppmPct(settings.thresholds.complaint.restrictPpm)} / ${ppmPct(settings.thresholds.complaint.pausePpm)} for warning / restrict / pause, over 7 days (at least ${w7} sent) and 24 hours (at least ${w24}). Warm-up starts at ${settings.warmup.baseCap} marketing emails a day and doubles after ${settings.warmup.healthyDaysToDouble} healthy days, never above ${ppmPct(settings.warmup.accountSharePpm)} of the account's ${settings.accountDailyQuota.toLocaleString()} a day.`}
            actions={<Button type="button" variant="outline" size="sm" onClick={() => { setValues(initial); setEditing(!editing); }}>{editing ? "Cancel" : "Edit"}</Button>}
        >
            {editing ? (
                <form className="grid items-end gap-3 sm:grid-cols-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                    <p className="text-xs text-muted-foreground sm:col-span-3">Rates are written per million sends: 10,000 per million is 1%.</p>
                    {(Object.keys(labels) as Array<keyof typeof initial>).map((key) => (
                        <div key={key} className="space-y-1">
                            <Label htmlFor={`rep-${key}`}>{labels[key]}</Label>
                            <Input id={`rep-${key}`} inputMode="numeric" value={String(values[key])} onChange={(event) => setValues({ ...values, [key]: Number(event.target.value.replace(/[^0-9]/g, "")) || 0 })} />
                        </div>
                    ))}
                    <div className="sm:col-span-3"><Button type="submit">Save settings</Button></div>
                </form>
            ) : null}
            {reasonDialog}
        </Section>
    );
}

type ActionBody = { action: "RESTORE" | "PAUSE" | "RESTRICT" | "WARMUP"; scope: "TENANT" | "DOMAIN"; domainId?: string; expectedVersion: number; warmupStage?: number; capOverride?: number | null };

export function ScopeControls({ label, view, scope, domainId, onAction }: { label: string; view: StateView | null; scope: "TENANT" | "DOMAIN"; domainId?: string; onAction: (body: ActionBody, prompt: { title: string; description: string; confirmLabel: string; typed?: string; destructive?: boolean }) => Promise<void> }) {
    const state = view?.state ?? "NORMAL";
    const observed = view?.observedState ?? "NORMAL";
    const version = view?.version ?? 0;
    const [stage, setStage] = useState(String(view?.warmup.stage ?? 0));
    const [cap, setCap] = useState(view?.warmup.capOverride ? String(view.warmup.capOverride) : "");
    const base = { scope, ...(domainId ? { domainId } : {}), expectedVersion: version };
    return (
        <div className="min-w-0 space-y-2 border-b pb-3 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
                <span className="break-words font-medium">{label}</span>
                <SendingStateBadge state={state} observed={observed} />
                {view?.reasonCodes.length ? <ReasonList codes={view.reasonCodes} className="text-xs text-muted-foreground" /> : null}
            </div>
            {view ? (
                <p className="text-sm text-muted-foreground">
                    Daily marketing cap {view.warmup.dailyCap.toLocaleString()} ({view.warmup.capSource === "OVERRIDE" ? "set by a platform admin" : view.warmup.capSource === "ACCOUNT_SHARE" ? "account share limit" : `warm-up stage ${view.warmup.stage}`}), used {view.warmup.usedLast24h.toLocaleString()} in the last 24 hours. Healthy days in a row: {view.warmup.streak}.
                    {view.evaluateFrom ? ` Rates count sends since ${formatWorkspaceDateTime(view.evaluateFrom)} (last restore).` : ""}
                </p>
            ) : <p className="text-sm text-muted-foreground">No sends recorded yet.</p>}
            <div className="flex flex-wrap gap-2">
                {state !== "NORMAL" || observed !== "NORMAL" ? (
                    <Button type="button" size="sm" onClick={() => onAction({ action: "RESTORE", ...base }, { title: `Restore ${label}?`, description: "Sending goes back to normal and rates start again from now. Fix the cause first (list quality, consent).", confirmLabel: "Restore", typed: "RESTORE" })}>Restore</Button>
                ) : null}
                {state === "NORMAL" || state === "WARNED" ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => onAction({ action: "RESTRICT", ...base }, { title: `Pause marketing for ${label}?`, description: "Marketing email is held; transactional and business email continue. Only a platform admin can restore it.", confirmLabel: "Pause marketing", typed: "RESTRICT", destructive: true })}>Pause marketing</Button>
                ) : null}
                {state !== "PAUSED" ? (
                    <Button type="button" size="sm" variant="outline" className={DESTRUCTIVE_OUTLINE} onClick={() => onAction({ action: "PAUSE", ...base }, { title: `Pause all email for ${label}?`, description: "Every email is held, transactional included. Queued messages wait until restored or expire. Only a platform admin can restore it.", confirmLabel: "Pause all email", typed: "PAUSE", destructive: true })}>Pause all email</Button>
                ) : null}
            </div>
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void onAction({ action: "WARMUP", ...base, warmupStage: Number(stage) || 0, capOverride: cap ? Number(cap) : null }, { title: `Change warm-up for ${label}?`, description: "The cap never exceeds the account share limit, whatever is set here.", confirmLabel: "Save warm-up" }); }}>
                <div className="space-y-1"><Label htmlFor={`stage-${scope}-${domainId ?? "t"}`}>Warm-up stage (0–30)</Label><Input id={`stage-${scope}-${domainId ?? "t"}`} className="w-28" inputMode="numeric" value={stage} onChange={(event) => setStage(event.target.value.replace(/[^0-9]/g, ""))} /></div>
                <div className="space-y-1"><Label htmlFor={`cap-${scope}-${domainId ?? "t"}`}>Fixed daily cap (empty = warm-up)</Label><Input id={`cap-${scope}-${domainId ?? "t"}`} className="w-40" inputMode="numeric" value={cap} onChange={(event) => setCap(event.target.value.replace(/[^0-9]/g, ""))} /></div>
                <Button type="submit" size="sm" variant="outline">Save warm-up</Button>
            </form>
        </div>
    );
}

function HistoryList({ events, showTenant }: { events: EventView[]; showTenant?: boolean }) {
    if (!events.length) return <p className="text-sm text-muted-foreground">Nothing recorded yet.</p>;
    return (
        <ul className="space-y-1 text-sm">
            {events.map((event) => (
                <li key={event.id} className="break-words">
                    <span className="text-muted-foreground">{event.createdAt ? formatWorkspaceDateTime(event.createdAt) : ""}</span>{" "}
                    {showTenant && event.tenantName ? <strong>{event.tenantName}: </strong> : null}
                    {event.scope === "DOMAIN" ? "Domain: " : ""}{KIND_TEXT[event.kind] ?? humanizeEnum(event.kind)}
                    {event.fromState && event.toState ? ` (${STATE_TEXT[event.fromState]?.label ?? event.fromState} → ${STATE_TEXT[event.toState]?.label ?? event.toState})` : ""}
                    {event.warmupStage !== null && event.kind.startsWith("WARMUP") ? ` stage ${event.warmupStage}` : ""}
                    {event.reasonCodes.length ? <> · <ReasonList codes={event.reasonCodes} /></> : null}
                    {event.actorEmail ? ` · ${event.actorEmail}` : ""}
                    {event.note ? ` · “${event.note}”` : ""}
                </li>
            ))}
        </ul>
    );
}

function DetailPanel({ detail, onChanged }: { detail: Detail; onChanged: () => Promise<void> }) {
    const [reasonDialog, askReason] = useReasonDialog();
    const act: Parameters<typeof ScopeControls>[0]["onAction"] = async (body, prompt) => {
        const reason = await askReason({ title: prompt.title, description: prompt.description, label: "Reason (recorded in the platform audit log)", confirmLabel: prompt.confirmLabel, required: true, validate: reasonRule, typedConfirmation: prompt.typed, destructive: prompt.destructive });
        if (reason === null) return;
        try {
            await apiFetch(`${API}/${encodeURIComponent(detail.tenant.id)}`, { method: "POST", body: JSON.stringify({ ...body, reason, ...(prompt.typed ? { confirmation: prompt.typed } : {}) }) });
            toast.success("Saved");
        } catch (caught) {
            toast.error(reputationErrorText(caught));
        } finally {
            await onChanged();
        }
    };
    return (
        <Section title={`Workspace: ${detail.tenant.name}`} description="Workspace and sending-domain states, rates and warm-up. Every action needs a reason and is audited.">
            <div className="min-w-0 space-y-3">
                <ScopeControls key={`t-${detail.state?.version ?? 0}`} label="Whole workspace" view={detail.state} scope="TENANT" onAction={act} />
                {detail.domains.map((domain) => (
                    <ScopeControls key={`${domain.domainId}-${domain.reputation?.version ?? 0}`} label={domain.domain} view={domain.reputation} scope="DOMAIN" domainId={domain.domainId} onAction={act} />
                ))}
            </div>
            <div className="min-w-0 overflow-x-auto">
                <Table exportName="Email reputation limits" data-phone-cards>
                    <TableHeader><TableRow><TableHead>For</TableHead><TableHead>Period</TableHead><TableHead className="text-right">Accepted</TableHead><TableHead className="text-right">Bounce</TableHead><TableHead className="text-right">Complaint</TableHead><TableHead className="text-right">Reject</TableHead><TableHead>Level</TableHead></TableRow></TableHeader>
                    <TableBody>
                        {detail.windows.map((w) => (
                            <TableRow key={`${w.scope}-${w.scopeKey}-${w.window}`}>
                                <TableCell className="break-words">{w.scope === "TENANT" ? "Workspace" : `${w.scope === "DOMAIN" ? "Domain" : "Sender"}: ${w.label ?? w.scopeKey}`}</TableCell>
                                <TableCell>{w.window === "7D" ? "7 days" : "24 hours"}</TableCell>
                                <TableCell className="text-right tabular-nums">{w.accepted}</TableCell>
                                <TableCell className="text-right tabular-nums">{pct(w.bounceRatePercent)}</TableCell>
                                <TableCell className="text-right tabular-nums">{pct(w.complaintRatePercent)}</TableCell>
                                <TableCell className="text-right tabular-nums">{pct(w.rejectRatePercent)}</TableCell>
                                <TableCell>{w.sufficient ? (STATE_TEXT[w.level]?.label ?? humanizeEnum(w.level)) : "Too few to judge"}</TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </div>
            <h3 className="text-sm font-semibold">History</h3>
            <HistoryList events={detail.history} />
            {reasonDialog}
        </Section>
    );
}

export function PlatformReputationConsole() {
    const [overview, setOverview] = useState<Overview | null>(null);
    const [failed, setFailed] = useState(false);
    const [selected, setSelected] = useState<string | null>(null);
    const [detail, setDetail] = useState<Detail | null>(null);
    const load = useCallback(async () => {
        setFailed(false);
        try { setOverview(await apiFetch<Overview>(API)); } catch { setFailed(true); }
    }, []);
    const nextDetailSignal = useAbortableRequest();
    const latestSelected = useLatest(selected);
    const loadDetail = useCallback(async (tenantId: string) => {
        const signal = nextDetailSignal();
        try { setDetail(await apiFetch<Detail>(`${API}/${encodeURIComponent(tenantId)}`, { signal })); } catch (caught) { if (!signal.aborted) toast.error(reputationErrorText(caught)); }
    }, [nextDetailSignal]);
    useEffect(() => { void load(); }, [load]);
    useEffect(() => { if (selected) void loadDetail(selected); else setDetail(null); }, [selected, loadDetail]);
    if (failed) return <ErrorState title="Email reputation couldn't be loaded" onRetry={load} />;
    if (!overview) return <FormSkeleton rows={3} />;
    return (
        <div className="min-w-0 space-y-3">
            <SharedAccountNotice mode={overview.mode} />
            <AccountPanel account={overview.account} settings={overview.settings} />
            <Section title="Workspaces" description="Workspaces that have sent through the Communications service. Problems first.">
                {overview.tenants.length ? (
                    <div className="min-w-0 overflow-x-auto">
                        <Table exportName="Email reputation by workspace" data-phone-cards>
                            <TableHeader><TableRow><TableHead>Workspace</TableHead><TableHead>State</TableHead><TableHead>Last 7 days</TableHead><TableHead>Last 24 hours</TableHead><TableHead className="text-right">Marketing cap (used)</TableHead><TableHead><span className="sr-only">Manage</span></TableHead></TableRow></TableHeader>
                            <TableBody>
                                {overview.tenants.map((tenant) => (
                                    <TableRow key={tenant.tenantId} data-state={selected === tenant.tenantId ? "selected" : undefined}>
                                        <TableCell className="min-w-0 break-words font-medium">{tenant.tenantName}{tenant.domainsNeedingAttention ? <span className="block text-xs text-muted-foreground">{countOf(tenant.domainsNeedingAttention, "domain")} to check</span> : null}</TableCell>
                                        <TableCell><SendingStateBadge state={tenant.state} observed={tenant.observedState} /></TableCell>
                                        <TableCell className="text-sm">{windowCell(tenant.windows, "7D")}</TableCell>
                                        <TableCell className="text-sm">{windowCell(tenant.windows, "24H")}</TableCell>
                                        <TableCell className="text-right tabular-nums">{tenant.warmup.dailyCap.toLocaleString()} ({tenant.warmup.usedLast24h.toLocaleString()})</TableCell>
                                        <TableCell><Button type="button" size="sm" variant="outline" aria-label={`Manage email reputation for ${tenant.tenantName}`} aria-pressed={selected === tenant.tenantId} onClick={() => setSelected(tenant.tenantId)}>Manage</Button></TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                ) : <p className="text-sm text-muted-foreground">No workspace has sent through the Communications service yet.</p>}
            </Section>
            {selected && !detail ? <FormSkeleton rows={3} /> : null}
            {detail ? <DetailPanel detail={detail} onChanged={async () => { await Promise.all([latestSelected.current === detail.tenant.id ? loadDetail(detail.tenant.id) : undefined, load()]); }} /> : null}
            <SettingsPanel key={overview.settings.version} settings={overview.settings} onSaved={load} />
            <Section title="Recent changes" description="Automatic, observe-only and platform admin changes across workspaces.">
                <HistoryList events={overview.recentEvents} showTenant />
            </Section>
        </div>
    );
}
