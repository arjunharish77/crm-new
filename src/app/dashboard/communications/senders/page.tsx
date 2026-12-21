"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AtSign } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { SENDER_CATEGORIES, SENDER_CATEGORY_LABELS, type SenderCategory } from "@/lib/communication-senders/constants";
import { CategoryCheckboxes } from "@/components/communications/senders/category-checkboxes";
import { SharedSenderForm, type SharedSenderInput } from "@/components/communications/senders/shared-sender-form";
import { BLOCKED_TEXT, type AvailableSendersView, type SendersAdminView, type SenderView } from "@/components/communications/senders/types";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";

// Communications › Senders (Communications P2 WP-G; owner decision Q7). Moved from Settings › Messaging & AI ›
// Email senders by P3 WP-3O (P3-Q17); the old address redirects (src/lib/legacy-routes.ts).
// Workspace admins: shared senders on verified domains (who may use each, for which kinds of
// message), the default per kind, personal senders on or off, and outside Reply-To mailboxes.
// Everyone: the senders they may use, and their own personal sender (their sign-in email).
// Nothing on this page sends email.
// UI audit 2026-12-16: SE-01 Reply-To copy, SE-03 defaults vs routing rules (linked), SE-04 the last kind of
// personal sender can't be unticked silently, SE-05 skeleton, SE-06 shared Select, SE-07 row action menus.
const errorText = (caught: any, fallback: string) => (typeof caught?.message === "string" && caught.message) || fallback;

function SenderLine({ sender }: { sender: { name: string; address: string } }) {
    return (
        <span className="min-w-0 break-all">
            <span className="font-medium">{sender.name}</span> <span className="text-muted-foreground">&lt;{sender.address}&gt;</span>
        </span>
    );
}

function senderBadge(sender: SenderView) {
    if (sender.blockedReason) return <StatusBadge tone={sender.status === "DISABLED" ? "neutral" : "warning"} label={BLOCKED_TEXT[sender.blockedReason] ?? "Can't send"} />;
    return <StatusBadge tone="success" label="Ready" />;
}

export default function EmailSendersPage() {
    const { user } = useAuth();
    const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
    const confirm = useConfirm();
    const [admin, setAdmin] = useState<SendersAdminView | null>(null);
    const [mine, setMine] = useState<AvailableSendersView | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);
    const [editing, setEditing] = useState<string | null>(null);
    const [replyAddress, setReplyAddress] = useState("");
    const [personalName, setPersonalName] = useState("");

    const load = useCallback(async () => {
        setFailed(false);
        try {
            const [adminView, available] = await Promise.all([
                isAdmin ? apiFetch<SendersAdminView>("/communications/email-senders") : Promise.resolve(null),
                apiFetch<AvailableSendersView>("/communications/email-senders/available"),
            ]);
            setAdmin(adminView);
            setMine(available);
        } catch (caught: any) {
            if (["FEATURE_DISABLED", "TRIAL_EXPIRED", "TENANT_INACTIVE"].includes(caught?.body?.errorCode)) setDisabled(true);
            else setFailed(true);
        }
    }, [isAdmin]);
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

    const addShared = (input: SharedSenderInput) => {
        setFormError(null);
        void run(() => apiFetch("/communications/email-senders", { method: "POST", body: JSON.stringify(input) }), "Sender added", setFormError);
    };
    const saveShared = (id: string, input: SharedSenderInput) => {
        setFormError(null);
        void run(() => apiFetch(`/communications/email-senders/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(input) }), "Sender saved", setFormError).then((ok) => { if (ok) setEditing(null); });
    };
    const setStatus = (sender: SenderView, status: "ACTIVE" | "DISABLED") =>
        void run(() => apiFetch(`/communications/email-senders/${encodeURIComponent(sender.id)}`, { method: "PATCH", body: JSON.stringify({ status }) }), status === "ACTIVE" ? "Sender turned on" : "Sender turned off");
    const archive = async (sender: SenderView) => {
        const ok = await confirm({
            title: `Archive ${sender.address}?`,
            description: "It can't be used again, and it stops being a default. Messages already sent keep showing it.",
            confirmLabel: "Archive",
            destructive: true,
        });
        if (ok) void run(() => apiFetch(`/communications/email-senders/${encodeURIComponent(sender.id)}`, { method: "DELETE" }), "Sender archived");
    };
    const setDefault = (category: SenderCategory, senderId: string) =>
        void run(() => apiFetch("/communications/email-senders/defaults", { method: "PUT", body: JSON.stringify({ category, senderId: senderId || null }) }), "Default saved");
    const saveSettings = (personalSendersEnabled: boolean, personalSenderCategories: SenderCategory[]) =>
        void run(() => apiFetch("/communications/email-senders/settings", { method: "PUT", body: JSON.stringify({ personalSendersEnabled, personalSenderCategories }) }), "Personal sender settings saved");
    const requestReplyTo = () =>
        void run(async () => {
            const result = await apiFetch<{ state: string }>("/communications/email-senders/reply-to", { method: "POST", body: JSON.stringify({ address: replyAddress.trim() }) });
            if (result.state === "VERIFIED_DOMAIN") toast.info("That address is on a verified domain, so it needs no confirmation.");
            setReplyAddress("");
        }, "Confirmation requested");
    const revokeReplyTo = async (id: string, address: string) => {
        const ok = await confirm({ title: `Revoke ${address}?`, description: "Senders that use it as Reply-To stop working until it is confirmed again.", confirmLabel: "Revoke", destructive: true });
        if (ok) void run(() => apiFetch(`/communications/email-senders/reply-to/${encodeURIComponent(id)}`, { method: "DELETE" }), "Reply-To revoked");
    };
    const createPersonal = () =>
        void run(() => apiFetch("/communications/email-senders/personal", { method: "POST", body: JSON.stringify({ name: personalName.trim() }) }), "Your personal sender is set up");
    const removePersonal = async () => {
        const ok = await confirm({ title: "Stop using your personal sender?", description: "You can set it up again later.", confirmLabel: "Stop using it", destructive: true });
        if (ok) void run(() => apiFetch("/communications/email-senders/personal", { method: "DELETE" }), "Personal sender removed");
    };

    const header = <PageHeader title="Email senders" description="The names and addresses your emails come from, who can use each, and where replies go." />;
    if (disabled) {
        return <div className="min-w-0 space-y-4">{header}<EmptyState icon={<AtSign />} title="Email through Unnatify isn't turned on" description="Ask Unnatify support to turn it on for this workspace." /></div>;
    }
    if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState title="Email senders couldn't be loaded" onRetry={load} /></div>;
    if (!mine) return <div className="min-w-0 space-y-4">{header}<FormSkeleton rows={3} /></div>;

    const sharedActive = admin?.shared.filter((s) => s.status === "ACTIVE") ?? [];

    return (
        <div className="min-w-0 space-y-4">
            {header}
            <EmailSetupStrip next={{ label: "routing rules (which sender is used when none is picked)", href: "/dashboard/settings/messaging/email-routing" }} />

            <Section title="Senders you can use" layout="split" description="Only senders you're allowed to use, on domains verified for sending, are listed.">
                {mine.senders.length ? (
                    <ul className="space-y-2" aria-label="Senders you can use">
                        {mine.senders.map((s) => (
                            <li key={s.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
                                <SenderLine sender={s} />
                                <span className="text-xs text-muted-foreground">{s.kind === "PERSONAL" ? "Personal · " : ""}{s.categories.map((c) => SENDER_CATEGORY_LABELS[c]).join(", ")}</span>
                            </li>
                        ))}
                    </ul>
                ) : <EmptyState variant="inline" icon={<AtSign />} title="No senders yet" description="Ask a workspace admin to give you access to a sender." />}
            </Section>

            {mine.personal.enabled || mine.personal.mine ? (
                <Section title="Your personal sender" layout="split" description={`Send as yourself, from your sign-in email${mine.personal.signInEmail ? ` (${mine.personal.signInEmail})` : ""}. Nobody else can use it.`}>
                    {mine.personal.mine ? (
                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
                            <SenderLine sender={mine.personal.mine} />
                            <div className="flex items-center gap-2">
                                {mine.personal.mine.blockedReason ? <StatusBadge tone="warning" label={BLOCKED_TEXT[mine.personal.mine.blockedReason] ?? "Can't send"} /> : <StatusBadge tone="success" label="Ready" />}
                                <Button variant="outline" size="sm" disabled={saving} onClick={removePersonal}>Stop using</Button>
                            </div>
                        </div>
                    ) : mine.personal.canCreate ? (
                        <form className="flex min-w-0 flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (personalName.trim()) createPersonal(); }}>
                            <div className="min-w-0 flex-1 space-y-1.5">
                                <Label htmlFor="personal-name">Your sender name</Label>
                                <Input id="personal-name" value={personalName} maxLength={100} onChange={(e) => setPersonalName(e.target.value)} placeholder="Priya from Acme" />
                            </div>
                            <Button type="submit" disabled={saving || !personalName.trim()}>Use my address</Button>
                        </form>
                    ) : (
                        <p className="text-sm text-muted-foreground">{mine.personal.emailDomainVerified ? "Personal senders aren't available to you here." : "Your sign-in email's domain isn't verified for sending in this workspace."}</p>
                    )}
                </Section>
            ) : null}

            {admin ? (
                <>
                    <Section title="Shared senders" layout="stacked" description={`${admin.shared.length} of ${admin.limits.shared} used. Shared senders use only domains verified for sending.`}>
                        {admin.shared.length ? (
                            <ul className="divide-y" aria-label="Shared senders">
                                {admin.shared.map((s) => (
                                    <li key={s.id} className="min-w-0 space-y-2 py-3">
                                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
                                            <SenderLine sender={s} />
                                            <div className="flex flex-wrap items-center gap-2">
                                                {senderBadge(s)}
                                                <Button variant="outline" size="sm" onClick={() => { setFormError(null); setEditing(editing === s.id ? null : s.id); }}>Edit</Button>
                                                <RowActionsMenu label={`More actions for ${s.address}`} disabled={saving} actions={[
                                                    { key: "status", label: s.status === "ACTIVE" ? "Turn off" : "Turn on", onSelect: () => setStatus(s, s.status === "ACTIVE" ? "DISABLED" : "ACTIVE") },
                                                    { key: "archive", label: "Archive", destructive: true, onSelect: () => void archive(s) },
                                                ]} />
                                            </div>
                                        </div>
                                        <p className="text-xs text-muted-foreground">
                                            {s.categories.map((c) => SENDER_CATEGORY_LABELS[c]).join(", ")}
                                            {s.replyToAddress ? ` · Replies to ${s.replyToAddress}` : ""}
                                            {` · ${s.permissions.length ? `${s.permissions.length} role${s.permissions.length === 1 ? "" : "s"}, teams or people` : "Admins only"}`}
                                            {s.defaultFor.length ? ` · Default for ${s.defaultFor.map((c) => SENDER_CATEGORY_LABELS[c].toLowerCase()).join(", ")}` : ""}
                                        </p>
                                        {editing === s.id ? (
                                            <SharedSenderForm data={admin} sender={s} saving={saving} error={formError} onSubmit={(input) => saveShared(s.id, input)} onCancel={() => setEditing(null)} />
                                        ) : null}
                                    </li>
                                ))}
                            </ul>
                        ) : <EmptyState variant="inline" icon={<AtSign />} title="No shared senders" description="Add one below, such as support@ or hello@ on a verified domain." />}
                    </Section>

                    <Section title="Add a shared sender" layout="split">
                        <SharedSenderForm key={admin.shared.length} data={admin} saving={saving} error={editing ? null : formError} onSubmit={addShared} />
                    </Section>

                    <Section title="Defaults" layout="split" description={<>Used when nobody picks a sender and no <Link className="underline underline-offset-2" href="/dashboard/settings/messaging/email-routing">routing rule</Link> matches. If there&apos;s no default they&apos;re allowed to use, they must choose one; nothing is sent from another address.</>}>
                        <div className="space-y-3">
                            {SENDER_CATEGORIES.map((category) => (
                                <div key={category} className="grid min-w-0 gap-1.5 sm:grid-cols-[12rem_1fr] sm:items-center">
                                    <Label htmlFor={`default-${category}`}>{SENDER_CATEGORY_LABELS[category]}</Label>
                                    <OptionSelect id={`default-${category}`} disabled={saving} value={admin.defaults[category] ?? ""} onValueChange={(next) => setDefault(category, next)}
                                        emptyLabel="No default"
                                        options={sharedActive.filter((s) => s.categories.includes(category)).map((s) => ({ value: s.id, label: `${s.name} <${s.address}>` }))} />
                                </div>
                            ))}
                        </div>
                    </Section>

                    <Section title="Personal senders" layout="split" description="Let each person opt in to sending from their own sign-in email, when its domain is verified here.">
                        <div className="space-y-3">
                            <div className="flex items-center gap-3">
                                <Switch id="personal-enabled" checked={admin.settings.personalSendersEnabled} disabled={saving} onCheckedChange={(checked) => saveSettings(!!checked, admin.settings.personalSenderCategories)} />
                                <Label htmlFor="personal-enabled">Allow personal senders</Label>
                            </div>
                            <CategoryCheckboxes idPrefix="personal-cat" value={admin.settings.personalSenderCategories} disabled={saving} keepOne onChange={(next) => { if (next.length) saveSettings(admin.settings.personalSendersEnabled, next); }} />
                            {admin.personal.length ? (
                                <ul className="divide-y" aria-label="Personal senders">
                                    {admin.personal.map((s) => (
                                        <li key={s.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2 text-sm">
                                            <span className="min-w-0 break-all">{s.owner?.name ?? "Someone"} <span className="text-muted-foreground">&lt;{s.address}&gt;</span></span>
                                            <div className="flex items-center gap-2">{senderBadge(s)}<RowActionsMenu label={`More actions for ${s.address}`} disabled={saving} actions={[{ key: "archive", label: "Archive", destructive: true, onSelect: () => void archive(s) }]} /></div>
                                        </li>
                                    ))}
                                </ul>
                            ) : null}
                        </div>
                    </Section>

                    <Section title="Outside Reply-To addresses" layout="split" description={`A mailbox outside your verified domains must confirm it. We email a confirmation link to that mailbox; it expires in 72 hours and is never shown here. ${admin.replyTo.length} of ${admin.limits.replyTo} used.`}>
                        <div className="space-y-3">
                            <form className="flex min-w-0 flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (replyAddress.trim()) requestReplyTo(); }}>
                                <div className="min-w-0 flex-1 space-y-1.5">
                                    <Label htmlFor="reply-to-address">Mailbox</Label>
                                    <Input id="reply-to-address" type="email" value={replyAddress} onChange={(e) => setReplyAddress(e.target.value)} placeholder="team@gmail.com" autoComplete="off" spellCheck={false} />
                                </div>
                                <Button type="submit" disabled={saving || !replyAddress.trim()}>Request confirmation</Button>
                            </form>
                            {admin.replyTo.length ? (
                                <ul className="divide-y" aria-label="Outside Reply-To addresses">
                                    {admin.replyTo.map((r) => (
                                        <li key={r.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2 text-sm">
                                            <span className="min-w-0 break-all">{r.address}</span>
                                            <div className="flex items-center gap-2">
                                                <StatusBadge tone={r.state === "CONFIRMED" ? "success" : r.state === "PENDING" ? "info" : "neutral"} label={r.state === "CONFIRMED" ? "Confirmed" : r.state === "PENDING" ? "Waiting for confirmation" : "Link expired"} />
                                                <Button variant="outline" size="sm" disabled={saving} onClick={() => revokeReplyTo(r.id, r.address)}>Revoke</Button>
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            ) : null}
                        </div>
                    </Section>
                </>
            ) : null}
        </div>
    );
}
