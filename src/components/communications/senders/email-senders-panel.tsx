"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { AtSign, Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SENDER_CATEGORIES, SENDER_CATEGORY_LABELS, type SenderCategory } from "@/lib/communication-senders/constants";
import { CategoryCheckboxes } from "@/components/communications/senders/category-checkboxes";
import { SharedSenderForm, type SharedSenderInput } from "@/components/communications/senders/shared-sender-form";
import { BLOCKED_TEXT, type AvailableSendersView, type SendersAdminView, type SenderView } from "@/components/communications/senders/types";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";
import { emailSettingsHref } from "@/components/communications/email-settings-links";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";

// Email senders (Communications P2 WP-G; owner decision Q7).
// Workspace admins (Settings › Messaging & AI › Email, Senders tab): shared senders on verified domains
// (who may use each, for which kinds of message), the default per kind, personal senders on or off, and
// outside Reply-To mailboxes. Everyone else (Communications › Email senders): the senders they may use,
// and their own personal sender (their sign-in email). Nothing here sends email.
// UI audit 2026-12-16: SE-01 Reply-To copy, SE-03 defaults vs routing rules (linked), SE-04 the last kind of
// personal sender can't be unticked silently, SE-05 skeleton, SE-06 shared Select, SE-07 row action menus.
// Settings standard (24 Dec 2026): shared senders are a plain table; adding or editing a sender and
// adding a Reply-To address open a window instead of a form in the page.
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

// `activation` counts how often the tab that holds this panel has been opened (the Email page keeps an
// opened tab mounted). From the second time on the panel reads again, so it never shows what was true
// before another tab changed it (a domain verified, a sender added). Nothing is asked while it is hidden.
export function EmailSendersPanel({ activation = 0 }: { activation?: number } = {}) {
    const { user } = useAuth();
    const isAdmin = !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
    const confirm = useConfirm();
    const [admin, setAdmin] = useState<SendersAdminView | null>(null);
    const [mine, setMine] = useState<AvailableSendersView | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);
    // The sender window: "new", or the id of the sender being edited.
    const [editing, setEditing] = useState<string | null>(null);
    const [addingReplyTo, setAddingReplyTo] = useState(false);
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
    useEffect(() => { if (activation > 1) void load(); }, [activation, load]);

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

    const openSender = (id: string) => { setFormError(null); setEditing(id); };
    const addShared = (input: SharedSenderInput) => {
        setFormError(null);
        void run(() => apiFetch("/communications/email-senders", { method: "POST", body: JSON.stringify(input) }), "Sender added", setFormError).then((ok) => { if (ok) setEditing(null); });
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
        }, "Confirmation requested").then((ok) => { if (ok) setAddingReplyTo(false); });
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

    if (disabled) return <EmptyState icon={<AtSign />} title="Email through Unnatify isn't turned on" description="Ask Unnatify support to turn it on for this workspace." />;
    if (failed) return <ErrorState title="Email senders couldn't be loaded" onRetry={load} />;
    if (!mine) return <FormSkeleton rows={3} />;

    const hasVerifiedDomain = !!admin?.domains.some((domain) => !domain.blockedReason);
    const sharedActive = admin?.shared.filter((s) => s.status === "ACTIVE") ?? [];
    const editingSender = admin && editing && editing !== "new" ? admin.shared.find((s) => s.id === editing) ?? null : null;

    const ownSender = mine.personal.enabled || mine.personal.mine ? (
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
                    <div className="w-72 min-w-0 max-w-full space-y-1.5">
                        <Label htmlFor="personal-name">Your sender name</Label>
                        <Input id="personal-name" value={personalName} maxLength={100} onChange={(e) => setPersonalName(e.target.value)} placeholder="Demo Counsellor from Sunrise College" />
                    </div>
                    <Button type="submit" disabled={saving || !personalName.trim()}>Use my address</Button>
                </form>
            ) : (
                <p className="text-sm text-muted-foreground">{mine.personal.emailDomainVerified ? "Personal senders aren't available to you here." : "Your sign-in email's domain isn't verified for sending in this workspace."}</p>
            )}
        </Section>
    ) : null;

    // What this person can send from. Everyone sees it, admins too: an admin's own list can be shorter
    // than the shared senders above it (a sender is for the roles, teams and people it names).
    const usableSenders = (
        <Section title="Senders you can use" layout="split" description="Only senders you're allowed to use, on domains verified for sending, are listed.">
            {mine.senders.length ? (
                <ul className="divide-y" aria-label="Senders you can use">
                    {mine.senders.map((s) => (
                        <li key={s.id} className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-2 py-1 text-sm">
                            <SenderLine sender={s} />
                            <span className="text-xs text-muted-foreground">{s.kind === "PERSONAL" ? "Personal · " : ""}{s.categories.map((c) => SENDER_CATEGORY_LABELS[c]).join(", ")}</span>
                        </li>
                    ))}
                </ul>
            ) : <EmptyState variant="inline" icon={<AtSign />} title="No senders yet" description={admin ? "Add a shared sender above." : "Ask a workspace admin to give you access to a sender."} />}
        </Section>
    );

    // Everyone who isn't an admin: what they can send from, and their own sender.
    if (!admin) {
        return (
            <div className="min-w-0">
                {usableSenders}
                {ownSender}
            </div>
        );
    }

    const addSender = (
        <Button type="button" size="sm" disabled={saving || admin.shared.length >= admin.limits.shared} title={admin.shared.length >= admin.limits.shared ? "This workspace has reached its shared sender limit." : undefined} onClick={() => openSender("new")}>
            <Plus className="size-4" aria-hidden />Add a sender
        </Button>
    );

    return (
        <div className="min-w-0">
            <Section title="Shared senders" layout="stacked" description={`The names and addresses your emails come from, and who can use each. ${admin.shared.length} of ${admin.limits.shared} used.`}
                actions={<><EmailSetupStrip next={{ label: "routing rules (which sender is used when none is picked)", href: emailSettingsHref("routing") }} />{hasVerifiedDomain && admin.shared.length ? addSender : null}</>}>
                {admin.shared.length ? (
                    <Table data-phone-cards aria-label="Shared senders">
                        <TableHeader>
                            <TableRow>
                                <TableHead>Sender</TableHead>
                                <TableHead>Used for</TableHead>
                                <TableHead>Replies go to</TableHead>
                                <TableHead>Who can use it</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {admin.shared.map((s) => (
                                <TableRow key={s.id}>
                                    <TableCell className="whitespace-normal"><SenderLine sender={s} /></TableCell>
                                    <TableCell className="whitespace-normal text-muted-foreground">
                                        {s.categories.map((c) => SENDER_CATEGORY_LABELS[c]).join(", ")}
                                        {s.defaultFor.length ? <span className="block text-xs">Default for {s.defaultFor.map((c) => SENDER_CATEGORY_LABELS[c].toLowerCase()).join(", ")}</span> : null}
                                    </TableCell>
                                    <TableCell className="whitespace-normal break-all text-muted-foreground">{s.replyToAddress || "Same address"}</TableCell>
                                    <TableCell className="whitespace-normal text-muted-foreground">{s.permissions.length ? `${s.permissions.length} role${s.permissions.length === 1 ? "" : "s"}, teams or people` : "Admins only"}</TableCell>
                                    <TableCell>{senderBadge(s)}</TableCell>
                                    <TableCell>
                                        <div className="flex items-center justify-end gap-1">
                                            <Button variant="outline" size="xs" aria-label={`Edit ${s.address}`} onClick={() => openSender(s.id)}>Edit</Button>
                                            <RowActionsMenu label={`More actions for ${s.address}`} disabled={saving} actions={[
                                                { key: "status", label: s.status === "ACTIVE" ? "Turn off" : "Turn on", onSelect: () => setStatus(s, s.status === "ACTIVE" ? "DISABLED" : "ACTIVE") },
                                                { key: "archive", label: "Archive", destructive: true, onSelect: () => void archive(s) },
                                            ]} />
                                        </div>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                ) : hasVerifiedDomain ? (
                    <EmptyState variant="inline" icon={<AtSign />} title="No senders yet" description="Add the first one, such as support@ or hello@ on your verified domain." action={addSender} />
                ) : (
                    <EmptyState variant="inline" icon={<AtSign />} title="Verify a domain first" description="Senders use an address on a domain you've verified, such as support@ or hello@."
                        action={<Button asChild><HoverLink href={emailSettingsHref("domains")}>Go to Domains</HoverLink></Button>} />
                )}
            </Section>

            <Section title="Defaults" layout="split" description={<>Used when nobody picks a sender and no <HoverLink className="underline underline-offset-2" href={emailSettingsHref("routing")}>routing rule</HoverLink> matches. If there&apos;s no default they&apos;re allowed to use, they must choose one; nothing is sent from another address.</>}>
                <div className="grid min-w-0 gap-3 lg:grid-cols-3">
                    {SENDER_CATEGORIES.map((category) => (
                        <div key={category} className="min-w-0 space-y-1.5">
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
                    <div className="flex min-w-0 flex-wrap items-start gap-x-8 gap-y-3">
                        <div className="flex items-center gap-3">
                            <Switch id="personal-enabled" checked={admin.settings.personalSendersEnabled} disabled={saving} onCheckedChange={(checked) => saveSettings(!!checked, admin.settings.personalSenderCategories)} />
                            <Label htmlFor="personal-enabled">Allow personal senders</Label>
                        </div>
                        <CategoryCheckboxes idPrefix="personal-cat" value={admin.settings.personalSenderCategories} disabled={saving} keepOne onChange={(next) => { if (next.length) saveSettings(admin.settings.personalSendersEnabled, next); }} />
                    </div>
                    {admin.personal.length ? (
                        <ul className="divide-y border-t" aria-label="Personal senders">
                            {admin.personal.map((s) => (
                                <li key={s.id} className="flex min-h-9 min-w-0 flex-wrap items-center justify-between gap-2 py-1 text-sm">
                                    <span className="min-w-0 break-all">{s.owner?.name ?? "Someone"} <span className="text-muted-foreground">&lt;{s.address}&gt;</span></span>
                                    <div className="flex items-center gap-2">{senderBadge(s)}<RowActionsMenu label={`More actions for ${s.address}`} disabled={saving} actions={[{ key: "archive", label: "Archive", destructive: true, onSelect: () => void archive(s) }]} /></div>
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            </Section>

            <Section title="Outside Reply-To addresses" layout="split" description={`A mailbox outside your verified domains must confirm it is yours before replies can go there. ${admin.replyTo.length} of ${admin.limits.replyTo} used.`}
                actions={<Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => { setReplyAddress(""); setAddingReplyTo(true); }}><Plus className="size-4" aria-hidden />Add an address</Button>}>
                {admin.replyTo.length ? (
                    <ul className="divide-y" aria-label="Outside Reply-To addresses">
                        {admin.replyTo.map((r) => (
                            <li key={r.id} className="flex min-h-9 min-w-0 flex-wrap items-center justify-between gap-2 py-1 text-sm">
                                <span className="min-w-0 break-all">{r.address}</span>
                                <div className="flex items-center gap-2">
                                    <StatusBadge tone={r.state === "CONFIRMED" ? "success" : r.state === "PENDING" ? "info" : "neutral"} label={r.state === "CONFIRMED" ? "Confirmed" : r.state === "PENDING" ? "Waiting for confirmation" : "Link expired"} />
                                    <Button variant="outline" size="xs" disabled={saving} onClick={() => revokeReplyTo(r.id, r.address)}>Revoke</Button>
                                </div>
                            </li>
                        ))}
                    </ul>
                ) : <p className="text-sm text-muted-foreground">None. Replies go to the sender&apos;s own address, or to a Reply-To on one of your verified domains.</p>}
            </Section>

            {usableSenders}
            {ownSender}

            <StandardDialog open={editing !== null && (editing === "new" || !!editingSender)} onClose={() => { if (!saving) setEditing(null); }}
                title={editing === "new" ? "Add a shared sender" : `Edit ${editingSender?.address ?? "sender"}`} maxWidth="sm">
                {editing === "new"
                    ? <SharedSenderForm data={admin} saving={saving} error={formError} onSubmit={addShared} onCancel={() => setEditing(null)} />
                    : editingSender ? <SharedSenderForm key={editingSender.id} data={admin} sender={editingSender} saving={saving} error={formError} onSubmit={(input) => saveShared(editingSender.id, input)} onCancel={() => setEditing(null)} /> : null}
            </StandardDialog>

            <StandardDialog open={addingReplyTo} onClose={() => { if (!saving) setAddingReplyTo(false); }} title="Add an outside Reply-To address" maxWidth="xs"
                subtitle="We email a confirmation link to that mailbox. It expires in 72 hours and is never shown here.">
                <form className="min-w-0 space-y-3" onSubmit={(e) => { e.preventDefault(); if (replyAddress.trim()) requestReplyTo(); }}>
                    <UnsavedGuard dirty={!!replyAddress.trim()} pending={saving} />
                    <div className="min-w-0 space-y-1.5">
                        <Label htmlFor="reply-to-address">Mailbox</Label>
                        <Input id="reply-to-address" type="email" value={replyAddress} onChange={(e) => setReplyAddress(e.target.value)} placeholder="team@gmail.com" autoComplete="off" spellCheck={false} />
                    </div>
                    <div className="flex flex-row-reverse flex-wrap gap-2">
                        <Button type="submit" disabled={saving || !replyAddress.trim()}>Request confirmation</Button>
                        <Button type="button" variant="outline" disabled={saving} onClick={() => setAddingReplyTo(false)}>Cancel</Button>
                    </div>
                </form>
            </StandardDialog>
        </div>
    );
}
