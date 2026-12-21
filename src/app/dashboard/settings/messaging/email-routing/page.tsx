"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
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
import { OptionSelect } from "@/components/communications/shared/option-select";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { RoutingAdminView, RoutingPreviewView, RoutingRuleInput, RoutingRuleView, RoutingVersionView } from "@/components/communications/routing/types";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";
import { RecordPicker } from "@/components/common/record-picker";

// Settings › Messaging & AI › Email routing (Communications P3 WP-3J; spec §14). Workspace admins order
// the rules that choose a shared sender when the person sending doesn't pick one, see each rule's
// history, and test which sender a message would get. Nothing on this page sends email.
// UI audit 2026-12-16: MR-03 links to Email senders, MR-04 workspace date format and StatusBadge in the
// history, MR-05 "Version N", MR-06 the shared Select, MR-07 a row menu for Turn off / History / Archive,
// MR-08 skeleton while loading.
const VERSION_STATUS: Record<string, { label: string; tone: "success" | "neutral" }> = { ACTIVE: { label: "On", tone: "success" }, DISABLED: { label: "Off", tone: "neutral" }, ARCHIVED: { label: "Archived", tone: "neutral" } };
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
    // MR-01 (21 Dec 2026): where the test was started ("new" = the Add a rule form, a rule id = that rule's
    // edit form, "test" = the Test a message section), so the result shows right there.
    const [previewFrom, setPreviewFrom] = useState<string>("test");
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
    const runTest = async (draft?: RoutingRuleInput & { id?: string }, from = "test") => {
        setPreview(null);
        setPreviewFrom(from);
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
    if (!data) return <div className="min-w-0 space-y-4">{header}<FormSkeleton rows={3} /></div>;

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
            <EmailSetupStrip next={{ label: "design an email template", href: "/dashboard/communications/templates" }} />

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
                                    <span className="min-w-0 break-words"><span className="text-muted-foreground">{index + 1}.</span> <span className="font-medium">{rule.name}</span> <span className="text-xs text-muted-foreground">Version {rule.version}</span></span>
                                    <div className="flex flex-wrap items-center gap-2">
                                        {rule.status !== "ACTIVE" ? <StatusBadge tone="neutral" label="Off" />
                                            : rule.sender.blockedReason ? <StatusBadge tone="warning" label={`Blocks sends: ${BLOCKED_TEXT[rule.sender.blockedReason] ?? "sender can't send"}`} />
                                                : <StatusBadge tone="success" label="On" />}
                                        <Button variant="outline" size="icon-sm" aria-label={`Move ${rule.name} up`} disabled={saving || index === 0} onClick={() => move(index, -1)}><ArrowUp className="size-4" /></Button>
                                        <Button variant="outline" size="icon-sm" aria-label={`Move ${rule.name} down`} disabled={saving || index === data.rules.length - 1} onClick={() => move(index, 1)}><ArrowDown className="size-4" /></Button>
                                        <Button variant="outline" size="sm" onClick={() => { setFormError(null); setEditing(editing === rule.id ? null : rule.id); }}>Edit</Button>
                                        <RowActionsMenu label={`More actions for ${rule.name}`} actions={[
                                            { key: "toggle", label: rule.status === "ACTIVE" ? "Turn off" : "Turn on", disabled: saving, onSelect: () => toggle(rule) },
                                            { key: "history", label: history?.ruleId === rule.id ? "Hide history" : "History", onSelect: () => void showHistory(rule) },
                                            { key: "archive", label: "Archive", destructive: true, disabled: saving, onSelect: () => void archive(rule) },
                                        ]} />
                                    </div>
                                </div>
                                <p className="text-xs text-muted-foreground break-words">
                                    {rule.categories.map((c) => SENDER_CATEGORY_LABELS[c]).join(", ")} · When {describeRoutingConditions(rule.conditions, optionLabel)} · From {rule.sender.address ? `${rule.sender.name} <${rule.sender.address}>` : "an unavailable sender"}
                                </p>
                                {history?.ruleId === rule.id ? (
                                    <ul className="space-y-1 rounded-md border bg-surface-container-low p-2 text-xs" aria-label={`History of ${rule.name}`}>
                                        {history.versions.map((v) => (
                                            <li key={v.version} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 break-words">
                                                <span className="font-medium">Version {v.version}</span>
                                                {v.createdAt ? <span>· {formatWorkspaceDateTime(v.createdAt)} ·</span> : <span>·</span>}
                                                <StatusBadge tone={VERSION_STATUS[v.status]?.tone ?? "neutral"} label={VERSION_STATUS[v.status]?.label ?? v.status} />
                                                <span className="min-w-0">· {v.name} · {describeRoutingConditions(v.conditions, optionLabel)} · {senderLabel(v.senderId)}</span>
                                            </li>
                                        ))}
                                    </ul>
                                ) : null}
                                {editing === rule.id ? (
                                    <RoutingRuleForm data={data} rule={rule} saving={saving} error={formError} onSubmit={(input) => save(rule, input)} onCancel={() => setEditing(null)} onTest={(input) => void runTest({ ...input, id: rule.id }, rule.id)} />
                                ) : null}
                                {editing === rule.id && preview && previewFrom === rule.id ? <RoutingTestResult preview={preview} inForm /> : null}
                            </li>
                        ))}
                    </ol>
                ) : <EmptyState variant="inline" icon={<Signpost />} title="No routing rules" description="Without rules, the default for each kind of message is used." />}
            </Section>

            <Section title="Add a rule" layout="split" description="New rules go to the bottom; move them up to check them earlier.">
                {data.senders.length
                    ? <RoutingRuleForm key={data.rules.length} data={data} saving={saving} error={editing ? null : formError} onSubmit={add} onTest={(input) => void runTest(input, "new")} />
                    : null}
                {data.senders.length && preview && previewFrom === "new" ? <RoutingTestResult preview={preview} inForm /> : null}
                {data.senders.length ? null
                    : <p className="text-sm text-muted-foreground">Add a shared sender first, under <Link className="underline underline-offset-2" href="/dashboard/communications/senders">Email senders</Link>.</p>}
            </Section>

            <Section id="routing-test" title="Test a message" layout="split" description="See which sender an email would get right now. Nothing is sent.">
                <form className="min-w-0 space-y-3" onSubmit={(e) => { e.preventDefault(); void runTest(); }} aria-label="Test routing">
                    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-category">Kind of message</Label>
                            <OptionSelect id="test-category" value={test.category} onValueChange={(next) => setTest({ ...test, category: next as SenderCategory })}
                                options={SENDER_CATEGORIES.map((c) => ({ value: c, label: SENDER_CATEGORY_LABELS[c] }))} />
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-entry">Sent from</Label>
                            <OptionSelect id="test-entry" value={test.entryPoint} onValueChange={(next) => setTest({ ...test, entryPoint: next })}
                                options={data.options.entryPoints.map((o) => ({ value: o.value, label: o.label }))} />
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-record-type">Sample record</Label>
                            <OptionSelect id="test-record-type" value={test.recordType} onValueChange={(next) => setTest({ ...test, recordType: next, recordId: "" })}
                                options={[{ value: "LEAD", label: "Lead" }, { value: "OPPORTUNITY", label: "Opportunity" }]} />
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            {/* MR-02 (21 Dec 2026): search by name instead of pasting an ID. */}
                            <Label htmlFor="test-record-id">{test.recordType === "OPPORTUNITY" ? "Opportunity" : "Lead"} (optional)</Label>
                            <RecordPicker key={test.recordType} id="test-record-id" entity={test.recordType === "OPPORTUNITY" ? "opportunity" : "lead"} value={test.recordId || null}
                                onChange={(id) => setTest({ ...test, recordId: id ?? "" })} placeholder={test.recordType === "OPPORTUNITY" ? "Search opportunities" : "Search leads"} />
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-actor">Sent by</Label>
                            <OptionSelect id="test-actor" value={test.actor} onValueChange={(next) => setTest({ ...test, actor: next })}
                                options={[{ value: "ME", label: "Me" }, { value: "USER", label: "Someone else" }, { value: "WORKFLOW", label: "A workflow" }, { value: "API", label: "The API" }]} />
                        </div>
                        {test.actor === "USER" ? (
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="test-user">Person</Label>
                                <OptionSelect id="test-user" value={test.userId} onValueChange={(next) => setTest({ ...test, userId: next })} placeholder="Choose a person"
                                    options={data.options.users.map((u) => ({ value: u.id, label: u.name }))} />
                            </div>
                        ) : null}
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="test-sender">Sender picked (optional)</Label>
                            <OptionSelect id="test-sender" value={test.senderId} onValueChange={(next) => setTest({ ...test, senderId: next })} emptyLabel="None (use the rules)"
                                options={data.senders.map((s) => ({ value: s.id, label: `${s.name} <${s.address}>` }))} />
                        </div>
                    </div>
                    <Button type="submit" variant="outline" disabled={test.actor === "USER" && !test.userId}>Test</Button>
                </form>
                {preview && previewFrom === "test" ? <RoutingTestResult preview={preview} /> : null}
            </Section>
        </div>
    );
}

/** The routing test's answer; under the rule form that asked (MR-01) or in Test a message. */
function RoutingTestResult({ preview, inForm = false }: { preview: RoutingPreviewView; inForm?: boolean }) {
    return (
        <div className="min-w-0 space-y-1">
            {inForm ? <p className="text-xs text-muted-foreground">Test result with this rule, for the sample message set under <a className="underline underline-offset-2" href="#routing-test">Test a message</a>:</p> : null}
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
        </div>
    );
}
