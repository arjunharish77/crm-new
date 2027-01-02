"use client";
import { HoverLink } from "@/components/common/hover-link";

import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/providers/auth-provider";
import { Badge } from "@/components/ui/badge";
import { StandardDialog } from "@/components/common/standard-dialog";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { isDesignedTemplate, CommunicationTemplate, TemplateApprovalStatus } from "./integrations-shared";
import { TEMPLATE_APPROVAL_STATUS } from "@/lib/communication-copy/template-copy";


// Template approval and versions (UI/UX plan decision 33). Every save of a template adds a new
// version in Draft; an admin requests approval, then approves or rejects it. With "Require
// approval" on (decided 2026-10-03; off by default) only Approved versions send, and the author
// of a version can't approve it -- the server enforces both.
// Shared with the template builder (src/lib/communication-copy/template-copy.ts).
// Settings standard (24 Dec 2026): this was one card for every channel. It is now two parts:
//   - TemplateApprovalSetting: the one workspace switch, in Settings › Messaging & AI › Email › Approvals;
//   - PlainTemplateList: a channel's plain-text templates as plain rows (Email › Own mail server,
//     WhatsApp › Campaign provider, SMS › Templates), with a line that links to the switch.
export const TEMPLATE_APPROVAL = TEMPLATE_APPROVAL_STATUS as Record<TemplateApprovalStatus, { label: string; tone: 'neutral' | 'warning' | 'success' | 'danger' }>;

/** Where the "Send only approved templates" switch lives. */
export const TEMPLATE_APPROVAL_SETTING_HREF = "/dashboard/settings/messaging/email?section=approvals";

/** Whether only approved templates send (null while it loads). Any error reads as off, as before. */
export function useRequireTemplateApproval(): [boolean | null, (next: boolean) => void] {
    const [requireApproval, setRequireApproval] = useState<boolean | null>(null);
    useEffect(() => {
        let cancelled = false;
        apiFetch<{ requireTemplateApproval: boolean }>('/communications/settings')
            .then((settings) => { if (!cancelled) setRequireApproval(!!settings?.requireTemplateApproval); })
            .catch(() => { if (!cancelled) setRequireApproval(false); });
        return () => { cancelled = true; };
    }, []);
    return [requireApproval, setRequireApproval];
}

/** The workspace switch "Send only approved templates", for every channel's templates. */
export function TemplateApprovalSetting() {
    const confirm = useConfirm();
    const [requireApproval, setRequireApproval] = useRequireTemplateApproval();
    const [savingSetting, setSavingSetting] = useState(false);

    const changeRequireApproval = async (next: boolean) => {
        if (next) {
            // Counted when asked, so the warning names today's number.
            const templates = await apiFetch<CommunicationTemplate[]>('/communications/templates').then((rows) => (Array.isArray(rows) ? rows : [])).catch(() => [] as CommunicationTemplate[]);
            const unapproved = templates.filter((template) => template.approvalStatus !== 'APPROVED').length;
            const ok = await confirm({
                title: 'Send only approved templates?',
                description: unapproved
                    ? `${unapproved} ${unapproved === 1 ? 'template isn\'t' : 'templates aren\'t'} approved yet and will stop sending until approved, including from campaigns. The author of a version can't approve it, so this needs at least two admins.`
                    : 'From now on a template sends only once it\'s approved, and the author of a version can\'t approve it, so this needs at least two admins.',
                confirmLabel: 'Require approval',
            });
            if (!ok) return;
        }
        setSavingSetting(true);
        try {
            const saved = await apiFetch<{ requireTemplateApproval: boolean }>('/communications/settings', { method: 'PUT', body: JSON.stringify({ requireTemplateApproval: next }) });
            setRequireApproval(!!saved?.requireTemplateApproval);
            toast.success(next ? 'Only approved templates will send' : 'Templates send without approval');
        } catch (error: any) {
            toast.error(error?.message || 'The setting couldn\'t be saved');
        } finally {
            setSavingSetting(false);
        }
    };

    return (
        <div className="flex max-w-xl items-center justify-between gap-4">
            <div className="min-w-0 space-y-0.5">
                <Label htmlFor="require-template-approval">Send only approved templates</Label>
                <p className="text-xs text-muted-foreground">
                    {requireApproval
                        ? 'On: a template version sends only once approved, and its author can\'t approve it.'
                        : 'Off: a template can be sent before it is approved. A rejected one can\'t.'}
                </p>
            </div>
            <Switch
                id="require-template-approval"
                checked={!!requireApproval}
                disabled={requireApproval === null || savingSetting}
                onCheckedChange={changeRequireApproval}
            />
        </div>
    );
}

/** One channel's plain-text templates: the current version of each, its review status and its actions. */
export function PlainTemplateList({ templates, onUpdated, onEdit }: {
    templates: CommunicationTemplate[];
    onUpdated: (template: CommunicationTemplate) => void;
    onEdit: (template: CommunicationTemplate) => void;
}) {
    const confirm = useConfirm();
    const { user } = useAuth();
    const [busyId, setBusyId] = useState<string | null>(null);
    const [requireApproval] = useRequireTemplateApproval();
    const [versionsFor, setVersionsFor] = useState<CommunicationTemplate | null>(null);
    const [versions, setVersions] = useState<CommunicationTemplate[] | null>(null);
    const [versionsFailed, setVersionsFailed] = useState(false);

    const loadVersions = async (template: CommunicationTemplate) => {
        setVersions(null);
        setVersionsFailed(false);
        try {
            const params = new URLSearchParams({ channel: template.channel, name: template.name, locale: template.locale || 'en' });
            const data = await apiFetch<CommunicationTemplate[]>(`/communications/templates/versions?${params.toString()}`);
            setVersions(Array.isArray(data) ? data : []);
        } catch {
            setVersionsFailed(true);
        }
    };

    const openVersions = (template: CommunicationTemplate) => {
        setVersionsFor(template);
        loadVersions(template);
    };

    const setApproval = async (template: CommunicationTemplate, status: Exclude<TemplateApprovalStatus, 'DRAFT'>) => {
        if (!template.id) return;
        const label = `${template.name}${template.version ? ` v${template.version}` : ''}`;
        if (status === 'REJECTED' && !(await confirm({ title: `Reject ${label}?`, description: 'It can\'t be sent any more, also from campaigns and automations that use it. To use it again, someone corrects it and saves it as a new version.', confirmLabel: 'Reject template', destructive: true }))) return;
        if (status === 'APPROVED' && !(await confirm({ title: `Approve ${label}?`, description: 'Editing it later creates a new version that needs approval again.', confirmLabel: 'Approve template' }))) return;
        setBusyId(template.id);
        try {
            const updated = await apiFetch<CommunicationTemplate>(`/communications/templates/${template.id}/approval`, { method: 'POST', body: JSON.stringify({ status }) });
            onUpdated(updated);
            if (versionsFor && versionsFor.name === updated.name && versionsFor.channel === updated.channel) {
                setVersions((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? current);
            }
            toast.success(status === 'PENDING_APPROVAL' ? 'Approval requested' : status === 'APPROVED' ? 'Template approved' : 'Template rejected');
        } catch (error: any) {
            toast.error(error?.message || 'The approval status couldn\'t be changed');
        } finally {
            setBusyId(null);
        }
    };

    const approvalActions = (template: CommunicationTemplate) => {
        const status = template.approvalStatus ?? 'DRAFT';
        const busy = busyId === template.id;
        if (status === 'DRAFT') {
            return <Button size="xs" variant="outline" disabled={busy} onClick={() => setApproval(template, 'PENDING_APPROVAL')}>Request approval</Button>;
        }
        if (status === 'PENDING_APPROVAL') {
            const ownVersion = !!requireApproval && !!user?.id && template.createdBy === user.id;
            return <>
                {ownVersion
                    ? <span className="text-xs text-muted-foreground">Another admin approves your version</span>
                    : <Button size="xs" variant="outline" disabled={busy} onClick={() => setApproval(template, 'APPROVED')}>Approve</Button>}
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => setApproval(template, 'REJECTED')}>Reject</Button>
            </>;
        }
        return null;
    };

    return (
        <div className="min-w-0 space-y-2">
            {templates.length === 0 ? null : (
                <ul className="divide-y border-y" aria-label="Templates">
                    {templates.map((template) => {
                        const approval = TEMPLATE_APPROVAL[template.approvalStatus ?? 'DRAFT'] ?? TEMPLATE_APPROVAL.DRAFT;
                        return (
                            <li key={template.id ?? `${template.channel}-${template.name}`} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5">
                                <div className="min-w-0 flex-1 basis-60">
                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                        <span className="min-w-0 break-words text-sm font-medium">{template.name}</span>
                                        <Badge tone={approval.tone}>{approval.label}</Badge>
                                    </div>
                                    <p className="text-xs text-muted-foreground">
                                        {[template.version ? `Version ${template.version}` : null, template.locale && template.locale !== 'en' ? template.locale : null, template.approvalStatus === 'APPROVED' && template.approvedAt ? `Approved ${formatWorkspaceDateTime(template.approvedAt)}` : null].filter(Boolean).join(' · ')}
                                    </p>
                                </div>
                                {isDesignedTemplate(template) ? (
                                    // IN-02: designed in the builder; its approval is there too.
                                    <Button size="xs" variant="outline" asChild>
                                        <HoverLink href={template.id ? `/dashboard/communications/templates/${encodeURIComponent(template.id)}` : "/dashboard/communications/templates"}>Open in Communications</HoverLink>
                                    </Button>
                                ) : (
                                    <div className="flex flex-wrap items-center gap-1">
                                        {approvalActions(template)}
                                        <Button size="xs" variant="outline" aria-label={`Edit ${template.name}`} onClick={() => onEdit(template)}>Edit</Button>
                                        <Button size="xs" variant="ghost" aria-label={`Versions of ${template.name}`} onClick={() => openVersions(template)}>Versions</Button>
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
            <p className="text-xs text-muted-foreground">
                Saving a template adds a new version in Draft. {requireApproval ? 'Only approved templates send.' : 'Drafts can be sent too.'} A rejected version never sends until it is corrected and saved again. Set in <HoverLink className="underline underline-offset-2" href={TEMPLATE_APPROVAL_SETTING_HREF}>Email › Approvals</HoverLink>.
            </p>

            <StandardDialog
                open={!!versionsFor}
                onClose={() => setVersionsFor(null)}
                title={versionsFor ? `Versions of ${versionsFor.name}` : 'Versions'}
                subtitle="Newest first. Campaigns keep the version they were saved with."
                maxWidth="sm"
                actions={<Button variant="ghost" onClick={() => setVersionsFor(null)}>Close</Button>}
            >
                {versionsFailed ? (
                    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">The versions couldn&apos;t be loaded. <Button variant="outline" size="sm" onClick={() => versionsFor && loadVersions(versionsFor)}>Try again</Button></div>
                ) : versions === null ? (
                    <p role="status" className="text-sm text-muted-foreground">Loading versions…</p>
                ) : versions.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No versions found.</p>
                ) : (
                    <ol className="space-y-2">
                        {versions.map((version, index) => {
                            const approval = TEMPLATE_APPROVAL[version.approvalStatus ?? 'DRAFT'] ?? TEMPLATE_APPROVAL.DRAFT;
                            return (
                                <li key={version.id} className="space-y-2 rounded-lg border p-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="text-sm font-semibold">Version {version.version}</span>
                                            {index === 0 ? <Badge tone="info">Current</Badge> : null}
                                            <Badge tone={approval.tone}>{approval.label}</Badge>
                                        </div>
                                        <span className="text-xs text-muted-foreground">{version.createdAt ? formatWorkspaceDateTime(version.createdAt) : null}</span>
                                    </div>
                                    {version.subject ? <p className="text-sm font-medium">{version.subject}</p> : null}
                                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-sans text-xs">{version.body}</pre>
                                    <div className="flex flex-wrap gap-1 empty:hidden">{approvalActions(version)}</div>
                                </li>
                            );
                        })}
                    </ol>
                )}
            </StandardDialog>
        </div>
    );
}
