"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Signpost } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SENDER_CATEGORIES, SENDER_CATEGORY_LABELS, type SenderCategory } from "@/lib/communication-senders/constants";
import { describeRoutingConditions } from "@/lib/communication-senders/routing";
import { BLOCKED_TEXT } from "@/components/communications/senders/types";
import { RoutingRuleForm } from "@/components/communications/routing/rule-form";
import type { RoutingAdminView, RoutingPreviewView, RoutingRuleInput, RoutingRuleView, RoutingVersionView } from "@/components/communications/routing/types";

// Settings › Messaging & AI › Email routing (Communications P3 WP-3J; spec §14). Workspace admins order
// the rules that choose a shared sender when the person sending doesn't pick one, see each rule's
// history, and test which sender a message would get. Nothing on this page sends email.
const errorText = (caught: any, fallback: string) => (typeof caught?.message === "string" && caught.message) || fallback;

export default function EmailRoutingPage() {
    const confirm = useConfirm();
    const [data, setData] = useState<RoutingAdminView | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);
    const [editing, setEditing] = useState<string | null>(null);
    const [history, setHistory] = useState<{ ruleId: string; versions: RoutingVersionView[] } | null>(null);
    const [preview, setPreview] = useState<RoutingPreviewView | null>(null);
    const [test, setTest] = useState({ category: "BUSINESS_COMMUNICATION" as SenderCategory, entryPoint: "INDIVIDUAL", recordType: "LEAD", recordId: "", actor: "ME", userId: "", senderId: "" });

    const load = useCallback(async () => {
        setFailed(false);
        try {
            setData(await apiFetch<RoutingAdminView>("/communications/routing-rules"));
        } catch (caught: any) {
            if (["FEATURE_DISABLED", "TRIAL_EXPIRED", "TENANT_INACTIVE"].includes(caught?.body?.errorCode)) setDisabled(true);
            else setFailed(true);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const run = async (work: () => Promise<unknown>, success: string, onError?: (message: string) => void) => {
        setSaving(true);
        try {
            await work();
            toast.success(success);
            await load();
            return true;
        } catch (caught: any) {
            const message = errorText(caught, "That didn't work. Try again.");
            if (onError) onError(message); else toast.error(message);
            return false;
        } finally {
            setSaving(false);
        }
    };

    const add = (input: RoutingRuleInput) => {
        setFormError(null);
        void run(() => apiFetch("/communications/routing-rules", { method: "POST", body: JSON.stringify(input) }), "Rule added", setFormError);
    };
    const save = (rule: RoutingRuleView, input: RoutingRuleInput) => {
        setFormError(null);
        void run(() => apiFetch(`/communications/routing-rules/${encodeURIComponent(rule.id)}`, { method: "PATCH", body: JSON.stringify({ ...input, expectedVersion: rule.version }) }), "Rule saved", setFormError)
            .then((ok) => { if (ok) setEditing(null); });
    };
    const toggle = (rule: RoutingRuleView) =>
        void run(() => apiFetch(`/communications/routing-rules/${encodeURIComponent(rule.id)}`, { method: "PATCH", body: JSON.stringify({ status: rule.status === "ACTIVE" ? "DISABLED" : "ACTIVE", expectedVersion: rule.version }) }),
            rule.status === "ACTIVE" ? "Rule turned off" : "Rule turned on");
    const archive = async (rule: RoutingRuleView) => {
        const ok = await confirm({ title: `Archive "${rule.name}"?`, description: "It stops choosing a sender. Messages it already routed keep showing it, with its version.", confirmLabel: "Archive", destructive: true });
        if (ok) void run(() => apiFetch(`/communications/routing-rules/${encodeURIComponent(rule.id)}`, { method: "DELETE" }), "Rule archived");
    };
    const move = (index: number, delta: -1 | 1) => {
        if (!data) return;
        const order = data.rules.map((r) => r.id);
        const target = index + delta;
        if (target < 0 || target >= order.length) return;
        [order[index], order[target]] = [order[target], order[index]];
        void run(() => apiFetch("/communications/routing-rules/order", { method: "PUT", body: JSON.stringify({ order }) }), "Order saved");
    };
    const showHistory = async (rule: RoutingRuleView) => {
        if (history?.ruleId === rule.id) { setHistory(null); return; }
        try {
            setHistory(await apiFetch<{ ruleId: string; versions: RoutingVersionView[] }>(`/communications/routing-rules/${encodeURIComponent(rule.id)}/versions`));
        } catch (caught: any) {
            toast.error(errorText(caught, "The history couldn't be loaded."));
        }
    };
    const runTest = async (draft?: RoutingRuleInput & { id?: string }) => {
        setPreview(null);
        try {
            const body = {
                category: test.category,
                entryPoint: test.entryPoint,
                ...(test.recordId.trim() ? { record: { entityType: test.recordType, entityId: test.recordId.trim() } } : {}),
                actor: test.actor === "ME" ? undefined : test.actor === "USER" ? { type: "USER", userId: test.userId } : { type: "AUTOMATION", source: test.actor },
                ...(test.senderId ? { senderId: test.senderId } : {}),
                ...(draft ? { draft: { ...draft, position: draft.id && data ? Math.max(0, data.rules.filter((r) => r.status === "ACTIVE").findIndex((r) => r.id === draft.id)) : undefined } } : {}),
            };
            setPreview(await apiFetch<RoutingPreviewView>("/communications/routing-rules/preview", { method: "POST", body: JSON.stringify(body) }));
        } catch (caught: any) {
            toast.error(errorText(caught, "The test couldn't run."));
        }
    };

    const header = <PageHeader title="Email routing" description="Which shared sender an email comes from when the person sending doesn't choose one." />;
    if (disabled) return <div className="min-w-0 space-y-4">{header}<EmptyState icon={<Signpost />} title="Email through Unnatify isn't turned on" description="Ask Unnatify support to turn it on for this workspace." /></div>;
    if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState title="Routing rules couldn't be loaded" onRetry={load} /></div>;
    if (!data) return <div className="min-w-0 space-y-4">{header}<p className="text-sm text-muted-foreground">Loading...</p></div>;

    const optionLabel = (field: string, value: string) => {
        const lists: Record<string, Array<{ id: string; name: string }>> = {
            "owner.id": data.options.users, "owner.teamId": data.options.teams, "owner.roleId": data.options.roles, "message.campaignId": data.options.campaigns, "message.automationId": data.options.automations,
        };
        if (field === "message.entryPoint") return data.options.entryPoints.find((o) => o.value === value)?.label ?? value;
        return lists[field]?.find((o) => o.id === value)?.name ?? value;
    };
    const senderLabel = (id: string | null) => {
        const s = data.senders.find((row) => row.id === id);
        return s ? `${s.name} <${s.address}>` : "None";
    };

    return (
        <div className="min-w-0 space-y-4">
            {header}

            <Section title="How a sender is chosen" layout="split">
                <ol className="list-decimal space-y-1 pl-5 text-sm">
                    <li>The sender the person picks, if they&apos;re allowed to use it. If they aren&apos;t, the email is blocked; nothing else is tried.</li>
                    <li>Otherwise the first rule below that matches, from the top.</li>
                    <li>Otherwise the default for that kind of message ({SENDER_CATEGORIES.map((c) => `${SENDER_CATEGORY_LABELS[c]}: ${senderLabel(data.defaults[c])}`).join("; ")}).</li>
                    <li>Otherwise the email is blocked and the person is asked to choose a sender.</li>
                </ol>
            </Section>

            <Section title="Rules" layout="stacked" description={`${data.rules.length} of ${data.limits.rules} used. Checked from the top; the first match wins.`}>
                {data.rules.length ? (
                    <ol className="divide-y" aria-label="Routing rules, in order">
                        {data.rules.map((rule, index) => (
                            <li key={rule.id} className="min-w-0 space-y-2 py-3">
                                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
                                    <span className="min-w-0 break-words"><span className="text-muted-foreground">{index + 1}.</span> <span className="font-medium">{rule.name}</span> <span className="text-xs text-muted-foreground">v{rule.version}</span></span>
                                    <div className="flex flex-wrap items-center gap-2">
                                        {rule.status !== "ACTIVE" ? <StatusBadge tone="neutral" label="Off" />
                                            : rule.sender.blockedReason ? <StatusBadge tone="warning" label={`Blocks sends: ${BLOCKED_TEXT[rule.sender.blockedReason] ?? "sender can't send"}`} />
                                                : <StatusBadge tone="success" label="On" />}
                                        <Button variant="outline" size="icon-sm" aria-label={`Move ${rule.name} up`} disabled={saving || index === 0} onClick={() => move(index, -1)}><ArrowUp className="size-4" /></Button>
                                        <Button variant="outline" size="icon-sm" aria-label={`Move ${rule.name} down`} disabled={saving || index === data.rules.length - 1} onClick={() => move(index, 1)}><ArrowDown className="size-4" /></Button>
                                        <Button variant="outline" size="sm" onClick={() => { setFormError(null); setEditing(editing === rule.id ? null : rule.id); }}>Edit</Button>
                                        <Button variant="outline" size="sm" disabled={saving} onClick={() => toggle(rule)}>{rule.status === "ACTIVE" ? "Turn off" : "Turn on"}</Button>
                                        <Button variant="outline" size="sm" onClick={() => void showHistory(rule)} aria-expanded={history?.ruleId === rule.id}>History</Button>
                                        <Button variant="outline" size="sm" disabled={saving} onClick={() => archive(rule)}>Archive</Button>
                                    </div>
                                </div>
                                <p className="text-xs text-muted-foreground break-words">
                                    {rule.categories.map((c) => SENDER_CATEGORY_LABELS[c]).join(", ")} · When {describeRoutingConditions(rule.conditions, optionLabel)} · From {rule.sender.address ? `${rule.sender.name} <${rule.sender.address}>` : "an unavailable sender"}
                                </p>
                                {history?.ruleId === rule.id ? (
                                    <ul className="space-y-1 rounded-md border bg-surface-container-low p-2 text-xs" aria-label={`History of ${rule.name}`}>
                                        {history.versions.map((v) => (
                                            <li key={v.version} className="break-words">
                                                <span className="font-medium">v{v.version}</span> · {v.createdAt ? new Date(v.createdAt).toLocaleString() : ""} · {v.status.toLowerCase()} · {v.name} · {describeRoutingConditions(v.conditions, optionLabel)} · {senderLabel(v.senderId)}
                                            </li>
                                        ))}
                                    </ul>
                                ) : null}
                                {editing === rule.id ? (
                                    <RoutingRuleForm data={data} rule={rule} saving={saving} error={formError} onSubmit={(input) => save(rule, input)} onCancel={() => setEditing(null)} onTest={(input) => void runTest({ ...input, id: rule.id })} />
                                ) : null}
                            </li>
                        ))}
                    </ol>
                ) : <EmptyState variant="inline" icon={<Signpost />} title="No routing rules" description="Without rules, the default for each kind of message is used." />}
            </Section>

            <Section title="Add a rule" layout="split" description="New rules go to the bottom; move them up to check them earlier.">
                {data.senders.length
                    ? <RoutingRuleForm key={data.rules.length} data={data} saving={saving} error={editing ? null : formError} onSubmit={add} onTest={(input) => void runTest(input)} />
                    : <p className="text-sm text-muted-foreground">Add a shared sender first (Email senders).</p>}
            </Section>

            <Section title="Test a message" layout="split" description="See which sender an email would get right now. Nothing is sent.">
                <form className="min-w-0 space-y-3" onSubmit={(e) => { e.preventDefault(); void runTest(); }} aria-label="Test routing">
                    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-category">Kind of message</Label>
                            <select id="test-category" className="h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm" value={test.category} onChange={(e) => setTest({ ...test, category: e.target.value as SenderCategory })}>
                                {SENDER_CATEGORIES.map((c) => <option key={c} value={c}>{SENDER_CATEGORY_LABELS[c]}</option>)}
                            </select>
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-entry">Sent from</Label>
                            <select id="test-entry" className="h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm" value={test.entryPoint} onChange={(e) => setTest({ ...test, entryPoint: e.target.value })}>
                                {data.options.entryPoints.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                            </select>
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-record-type">Sample record</Label>
                            <select id="test-record-type" className="h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm" value={test.recordType} onChange={(e) => setTest({ ...test, recordType: e.target.value })}>
                                <option value="LEAD">Lead</option>
                                <option value="OPPORTUNITY">Opportunity</option>
                            </select>
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-record-id">Record ID (optional)</Label>
                            <Input id="test-record-id" value={test.recordId} maxLength={128} onChange={(e) => setTest({ ...test, recordId: e.target.value })} spellCheck={false} autoComplete="off" />
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-actor">Sent by</Label>
                            <select id="test-actor" className="h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm" value={test.actor} onChange={(e) => setTest({ ...test, actor: e.target.value })}>
                                <option value="ME">Me</option>
                                <option value="USER">Someone else</option>
                                <option value="WORKFLOW">A workflow</option>
                                <option value="API">The API</option>
                            </select>
                        </div>
                        {test.actor === "USER" ? (
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="test-user">Person</Label>
                                <select id="test-user" className="h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm" value={test.userId} onChange={(e) => setTest({ ...test, userId: e.target.value })}>
                                    <option value="">Choose a person</option>
                                    {data.options.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                                </select>
                            </div>
                        ) : null}
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-sender">Sender picked (optional)</Label>
                            <select id="test-sender" className="h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm" value={test.senderId} onChange={(e) => setTest({ ...test, senderId: e.target.value })}>
                                <option value="">None (use the rules)</option>
                                {data.senders.map((s) => <option key={s.id} value={s.id}>{s.name} &lt;{s.address}&gt;</option>)}
                            </select>
                        </div>
                    </div>
                    <Button type="submit" variant="outline" disabled={test.actor === "USER" && !test.userId}>Test</Button>
                </form>
                {preview ? (
                    <div className="mt-3 min-w-0 space-y-2 rounded-md border p-3 text-sm" role="status" aria-live="polite">
                        {preview.result.ok
                            ? <p><StatusBadge tone="success" label="Would send" /> from <span className="break-all font-medium">{preview.result.sender.name} &lt;{preview.result.sender.address}&gt;</span></p>
                            : <p><StatusBadge tone="warning" label="Blocked" /> {preview.result.message}</p>}
                        {preview.decision.label ? <p className="text-muted-foreground">{preview.decision.label}{preview.decision.ruleId ? ` (version ${preview.decision.ruleVersion})` : ""}.</p> : null}
                        {preview.trace.length ? (
                            <ol className="list-decimal space-y-0.5 pl-5 text-xs text-muted-foreground" aria-label="Rules checked">
                                {preview.trace.map((t) => (
                                    <li key={t.ruleId} className={t.ruleId === preview.decision.ruleId ? "font-medium text-foreground" : ""}>
                                        {t.name}: {!t.categoryMatches ? "not for this kind of message" : t.matched ? "matches" : "doesn't match"}
                                    </li>
                                ))}
                            </ol>
                        ) : null}
                    </div>
                ) : null}
            </Section>
        </div>
    );
}
