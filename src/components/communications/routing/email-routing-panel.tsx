"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, FlaskConical, Plus, Signpost } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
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
import { emailSettingsHref } from "@/components/communications/email-settings-links";

// Settings › Messaging & AI › Email, Routing tab (Communications P3 WP-3J; spec §14; a page of its own
// until 24 Dec 2026, whose address redirects here). Workspace admins order the rules that choose a shared
// sender when the person sending doesn't pick one, see each rule's history, and test which sender a
// message would get. Nothing here sends email.
// UI audit 2026-12-16: MR-03 links to Senders, MR-04 workspace date format and StatusBadge in the
// history, MR-05 "Version N", MR-06 the shared Select, MR-07 a row menu for Turn off / History / Archive,
// MR-08 skeleton while loading.
// Settings standard (24 Dec 2026): the rules are plain rows; adding or changing a rule, a rule's history
// and "Test a message" each open a window (the test used to be a second tab, the form sat under the list).
const VERSION_STATUS: Record<string, { label: string; tone: "success" | "neutral" }> = { ACTIVE: { label: "On", tone: "success" }, DISABLED: { label: "Off", tone: "neutral" }, ARCHIVED: { label: "Archived", tone: "neutral" } };
const errorText = (caught: any, fallback: string) => (typeof caught?.message === "string" && caught.message) || fallback;

// `activation` counts how often the tab that holds this panel has been opened (the Email page keeps an
// opened tab mounted). From the second time on the panel reads again, so it never shows what was true
// before another tab changed it (a domain verified, a sender added). Nothing is asked while it is hidden.
export function EmailRoutingPanel({ activation = 0 }: { activation?: number } = {}) {
    const confirm = useConfirm();
    const [data, setData] = useState<RoutingAdminView | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);
    // The rule window: "new", or the id of the rule being changed.
    const [editing, setEditing] = useState<string | null>(null);
    const [history, setHistory] = useState<{ ruleId: string; versions: RoutingVersionView[] } | null>(null);
    const [testing, setTesting] = useState(false);
    const [preview, setPreview] = useState<RoutingPreviewView | null>(null);
    // MR-01 (21 Dec 2026): where the test was started ("new" = the Add a rule window, a rule id = that rule's
    // window, "test" = the Test a message window), so the result shows right there.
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
    useEffect(() => { if (activation > 1) void load(); }, [activation, load]);
    // The old "Test a message" tab's address (…/email-routing?section=routing-test) arrives as ?open=test.
    useEffect(() => { if (new URLSearchParams(window.location.search).get("open") === "test") setTesting(true); }, []);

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

    const openRule = (id: string) => { setFormError(null); setPreview(null); setEditing(id); };
    const add = (input: RoutingRuleInput) => {
        setFormError(null);
        void run(() => apiFetch("/communications/routing-rules", { method: "POST", body: JSON.stringify(input) }), "Rule added", setFormError)
            .then((ok) => { if (ok) setEditing(null); });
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

    if (disabled) return <EmptyState icon={<Signpost />} title="Email through Unnatify isn't turned on" description="Ask Unnatify support to turn it on for this workspace." />;
    if (failed) return <ErrorState title="Routing rules couldn't be loaded" onRetry={load} />;
    if (!data) return <FormSkeleton rows={3} />;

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
    const editingRule = editing && editing !== "new" ? data.rules.find((rule) => rule.id === editing) ?? null : null;
    const historyRule = history ? data.rules.find((rule) => rule.id === history.ruleId) ?? null : null;
    const atLimit = data.rules.length >= data.limits.rules;
    const addRule = (
        <Button type="button" size="sm" disabled={saving || !data.senders.length || atLimit} title={!data.senders.length ? "Add a shared sender first." : atLimit ? "This workspace has reached its routing rule limit." : undefined} onClick={() => openRule("new")}>
            <Plus className="size-4" aria-hidden />Add a rule
        </Button>
    );

    return (
        <div className="min-w-0">
            <Section title="Rules" layout="stacked" description={`Which shared sender an email comes from when the person sending doesn't choose one. Checked from the top; the first match wins. ${data.rules.length} of ${data.limits.rules} used.`}
                actions={<>
                    <EmailSetupStrip next={{ label: "design an email template", href: "/dashboard/communications/templates" }} />
                    <Button type="button" variant="outline" size="sm" onClick={() => { setPreview(null); setTesting(true); }}><FlaskConical className="size-4" aria-hidden />Test a message</Button>
                    {data.rules.length ? addRule : null}
                </>}>
                {data.rules.length ? (
                    <ol className="divide-y border-y" aria-label="Routing rules, in order">
                        {data.rules.map((rule, index) => (
                            <li key={rule.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5 text-sm">
                                <div className="min-w-0 flex-1 basis-72">
                                    <p className="min-w-0 break-words"><span className="text-muted-foreground">{index + 1}.</span> <span className="font-medium">{rule.name}</span> <span className="text-xs text-muted-foreground">Version {rule.version}</span></p>
                                    <p className="break-words text-xs text-muted-foreground">
                                        {rule.categories.map((c) => SENDER_CATEGORY_LABELS[c]).join(", ")} · When {describeRoutingConditions(rule.conditions, optionLabel)} · From {rule.sender.address ? `${rule.sender.name} <${rule.sender.address}>` : "an unavailable sender"}
                                    </p>
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                    {rule.status !== "ACTIVE" ? <StatusBadge tone="neutral" label="Off" />
                                        : rule.sender.blockedReason ? <StatusBadge tone="warning" label={`Blocks sends: ${BLOCKED_TEXT[rule.sender.blockedReason] ?? "sender can't send"}`} />
                                            : <StatusBadge tone="success" label="On" />}
                                    <Button variant="ghost" size="icon-xs" aria-label={`Move ${rule.name} up`} disabled={saving || index === 0} onClick={() => move(index, -1)}><ArrowUp className="size-4" /></Button>
                                    <Button variant="ghost" size="icon-xs" aria-label={`Move ${rule.name} down`} disabled={saving || index === data.rules.length - 1} onClick={() => move(index, 1)}><ArrowDown className="size-4" /></Button>
                                    <Button variant="outline" size="xs" aria-label={`Edit ${rule.name}`} onClick={() => openRule(rule.id)}>Edit</Button>
                                    <RowActionsMenu label={`More actions for ${rule.name}`} actions={[
                                        { key: "toggle", label: rule.status === "ACTIVE" ? "Turn off" : "Turn on", disabled: saving, onSelect: () => toggle(rule) },
                                        { key: "history", label: "History", onSelect: () => void showHistory(rule) },
                                        { key: "archive", label: "Archive", destructive: true, disabled: saving, onSelect: () => void archive(rule) },
                                    ]} />
                                </div>
                            </li>
                        ))}
                    </ol>
                ) : data.senders.length ? (
                    <EmptyState variant="inline" icon={<Signpost />} title="No routing rules" description="Without rules, the default for each kind of message is used." action={addRule} />
                ) : (
                    <EmptyState variant="inline" icon={<Signpost />} title="No routing rules" description="A rule sends from a shared sender, so add a shared sender first."
                        action={<Button asChild variant="outline"><Link href={emailSettingsHref("senders")}>Go to Senders</Link></Button>} />
                )}
            </Section>
            <Section title="How a sender is chosen" layout="split">
                <ol className="list-decimal space-y-1 pl-5 text-sm">
                    <li>The sender the person picks, if they&apos;re allowed to use it. If they aren&apos;t, the email is blocked; nothing else is tried.</li>
                    <li>Otherwise the first rule above that matches, from the top.</li>
                    <li>Otherwise the default for that kind of message ({SENDER_CATEGORIES.map((c) => `${SENDER_CATEGORY_LABELS[c]}: ${senderLabel(data.defaults[c])}`).join("; ")}).</li>
                    <li>Otherwise the email is blocked and the person is asked to choose a sender.</li>
                </ol>
            </Section>

            <StandardDialog open={editing === "new" || !!editingRule} onClose={() => { if (!saving) setEditing(null); }} maxWidth="md"
                title={editing === "new" ? "Add a routing rule" : `Edit ${editingRule?.name ?? "rule"}`}
                subtitle={editing === "new" ? "New rules go to the bottom; move them up to check them earlier." : undefined}>
                {editing === "new"
                    ? <RoutingRuleForm data={data} saving={saving} error={formError} onSubmit={add} onCancel={() => setEditing(null)} onTest={(input) => void runTest(input, "new")} />
                    : editingRule ? <RoutingRuleForm key={editingRule.id} data={data} rule={editingRule} saving={saving} error={formError} onSubmit={(input) => save(editingRule, input)} onCancel={() => setEditing(null)} onTest={(input) => void runTest({ ...input, id: editingRule.id }, editingRule.id)} /> : null}
                {editing && preview && previewFrom === editing ? <RoutingTestResult preview={preview} inForm /> : null}
            </StandardDialog>

            <StandardDialog open={!!history} onClose={() => setHistory(null)} maxWidth="sm" title={`History of ${historyRule?.name ?? "the rule"}`}
                actions={<Button variant="outline" onClick={() => setHistory(null)}>Close</Button>}>
                <ul className="divide-y text-sm" aria-label={`History of ${historyRule?.name ?? "the rule"}`}>
                    {(history?.versions ?? []).map((v) => (
                        <li key={v.version} className="min-w-0 space-y-0.5 py-2">
                            <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-medium">Version {v.version}</span>
                                <StatusBadge tone={VERSION_STATUS[v.status]?.tone ?? "neutral"} label={VERSION_STATUS[v.status]?.label ?? v.status} />
                                {v.createdAt ? <span className="text-xs text-muted-foreground">{formatWorkspaceDateTime(v.createdAt)}</span> : null}
                            </p>
                            <p className="break-words text-xs text-muted-foreground">{v.name} · {describeRoutingConditions(v.conditions, optionLabel)} · {senderLabel(v.senderId)}</p>
                        </li>
                    ))}
                </ul>
            </StandardDialog>

            <StandardDialog open={testing} onClose={() => setTesting(false)} maxWidth="sm" title="Test a message" subtitle="See which sender an email would get right now. Nothing is sent.">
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
                    {preview && previewFrom === "test" ? <RoutingTestResult preview={preview} /> : null}
                    <div className="flex flex-row-reverse flex-wrap gap-2">
                        <Button type="submit" disabled={test.actor === "USER" && !test.userId}>Test</Button>
                        <Button type="button" variant="outline" onClick={() => setTesting(false)}>Close</Button>
                    </div>
                </form>
            </StandardDialog>
        </div>
    );
}

/** The routing test's answer: under the rule form that asked (MR-01), or in the Test a message window. */
function RoutingTestResult({ preview, inForm = false }: { preview: RoutingPreviewView; inForm?: boolean }) {
    return (
        <div className={inForm ? "mt-3 min-w-0 space-y-1" : "min-w-0 space-y-1"}>
            {inForm ? <p className="text-xs text-muted-foreground">Test result with this rule, for the sample message set in Test a message:</p> : null}
            <div className="min-w-0 space-y-2 rounded-md border p-3 text-sm" role="status" aria-live="polite">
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
