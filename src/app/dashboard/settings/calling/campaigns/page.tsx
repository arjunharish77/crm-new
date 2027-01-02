"use client";
import { ModuleGate } from "@/components/common/module-gate";

import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";

import { useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { AudioLines, Plus, Pencil, Trash2, Users, BarChart3 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/common/empty-state";
import { humanizeEnum } from "@/lib/display/status";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { useVoiceBotCalling } from "@/components/voice-bots/call-with-voice-bot";
import { plainStatus } from "@/lib/display/labels";
import { DIALLER_LABELS, DIALLER_MODES, DIALLER_PAUSE, type DiallerMode, type PhoneSystem } from "@/lib/campaign-dialler";

type CallCampaign = {
    id: string;
    name: string;
    description: string | null;
    module: "LEAD" | "OPPORTUNITY";
    audienceType: "MANUAL" | "LEAD_LIST" | "SAVED_VIEW";
    audienceConfig: Record<string, any>;
    callScriptId: string | null;
    dispositionGroupId: string | null;
    assignedTeamId: string | null;
    retryPolicy: { maxAttempts: number; retryDelayMinutes: number };
    status: "DRAFT" | "ACTIVE" | "PAUSED" | "COMPLETED";
    // People pull calls in the Call center, or a voice bot dials the members (voice bot plan wave F).
    dialledBy: "PEOPLE" | "BOT";
    voiceBotId: string | null;
    // How the calls start when people dial: by hand, by themselves after a pause, or the next person opens.
    dialler: DiallerMode;
    diallerPause: number;
    memberCounts: Record<string, number>;
    // Only in the answer to a save that changed the audience.
    audienceChange?: { joined: number; left: number };
};

type Option = { id: string; name: string };

// The shared Select can't hold an empty value, so "None" and "Any team" use this and are saved as empty.
const NONE_VALUE = "__none__";

function emptyCampaign(): Partial<CallCampaign> {
    return {
        name: "",
        description: "",
        module: "LEAD",
        audienceType: "MANUAL",
        audienceConfig: {},
        retryPolicy: { maxAttempts: 3, retryDelayMinutes: 60 },
        dialledBy: "PEOPLE",
        voiceBotId: null,
        dialler: "MANUAL",
        diallerPause: DIALLER_PAUSE.start,
    };
}

function totalMembers(counts: Record<string, number>) {
    return Object.values(counts ?? {}).reduce((sum, value) => sum + value, 0);
}

function CallCampaignsSettingsPageContent() {
    const confirm = useConfirm();
    const [campaigns, setCampaigns] = useState<CallCampaign[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [dialog, setDialog] = useState<{ open: boolean; campaign: Partial<CallCampaign> | null }>({ open: false, campaign: null });

    const load = () => {
        setLoading(true);
        setLoadError(null);
        apiFetch<CallCampaign[]>("/call-campaigns")
            .then((data) => setCampaigns(Array.isArray(data) ? data : []))
            .catch(() => setLoadError("Failed to load call campaigns."))
            .finally(() => setLoading(false));
    };

    useEffect(load, []);

    const addAudience = async (campaign: CallCampaign) => {
        try {
            const result = await apiFetch<{ requested: number; added: number }>(`/call-campaigns/${campaign.id}/audience`, { method: "POST" });
            toast.success(`Added ${result.added} of ${result.requested} matched record(s)`);
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to add audience");
        }
    };

    const setStatus = async (campaign: CallCampaign, status: CallCampaign["status"]) => {
        try {
            await apiFetch(`/call-campaigns/${campaign.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
            setCampaigns((current) => current.map((c) => (c.id === campaign.id ? { ...c, status } : c)));
        } catch (error: any) {
            toast.error(error?.message || "Failed to update campaign status");
        }
    };

    const remove = async (campaign: CallCampaign) => {
        if (!(await confirm({ title: `Delete ${campaign.name}?`, confirmLabel: "Delete campaign", destructive: true }))) return;
        try {
            await apiFetch(`/call-campaigns/${campaign.id}`, { method: "DELETE" });
            setCampaigns((current) => current.filter((c) => c.id !== campaign.id));
            toast.success("Call campaign deleted");
        } catch (error: any) {
            toast.error(error?.message || "Failed to delete call campaign");
        }
    };

    return (
        <div className="min-w-0">
            <PageHeader title="Call campaigns" description="Lists of people to call, who dials them and how often to retry." actions={
                <Button onClick={() => setDialog({ open: true, campaign: emptyCampaign() })}>
                    <Plus className="size-4" />
                    Add campaign
                </Button>
            } />

            {loading ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
            ) : loadError ? (
                <ErrorState description={loadError} onRetry={load} />
            ) : campaigns.length === 0 ? (
                <div className="rounded-lg border bg-card">
                    <EmptyState variant="inline" title="No call campaigns yet" description="A campaign is a list of people to call, worked by a team or dialled by a voice bot." action={<Button size="sm" variant="outline" onClick={() => setDialog({ open: true, campaign: emptyCampaign() })}><Plus className="size-4" />Add campaign</Button>} />
                </div>
            ) : (
                <div className="overflow-hidden rounded-lg border bg-card">
                    <Table exportName="Call campaigns">
                        <TableHeader>
                            <TableRow>
                                <TableHead>Campaign</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Dialled by</TableHead>
                                <TableHead>Progress</TableHead>
                                <TableHead className="w-0"><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {campaigns.map((campaign) => {
                                const total = totalMembers(campaign.memberCounts);
                                const completed = campaign.memberCounts?.COMPLETED ?? 0;
                                // The counts per state stay available: as the tooltip of the progress figure.
                                const breakdown = Object.entries(campaign.memberCounts ?? {}).map(([status, count]) => `${humanizeEnum(status)}: ${count}`).join(" · ");
                                return (
                                    <TableRow key={campaign.id}>
                                        <TableCell className="max-w-0 w-full truncate font-medium" title={campaign.description || undefined}>{campaign.name}</TableCell>
                                        <TableCell><Badge variant={campaign.status === "ACTIVE" ? "default" : "outline"}>{plainStatus(campaign.status)}</Badge></TableCell>
                                        <TableCell>{campaign.dialledBy === "BOT" ? <span className="inline-flex items-center gap-1"><AudioLines className="size-3.5" aria-hidden />Voice bot</span> : "People"}</TableCell>
                                        <TableCell>
                                            {total > 0 ? (
                                                <HoverLink href={`/dashboard/settings/calling/campaigns/${campaign.id}/analytics`} title={breakdown} className="inline-flex items-center gap-1 text-primary hover:underline">
                                                    <BarChart3 className="size-3.5" aria-hidden />{completed} of {total} completed
                                                </HoverLink>
                                            ) : <span className="text-muted-foreground">Nobody added yet</span>}
                                        </TableCell>
                                        <TableCell>
                                            <div className="flex items-center justify-end gap-1">
                                                {campaign.status === "ACTIVE" && campaign.dialledBy !== "BOT" && (
                                                    <Button size="sm" asChild><HoverLink href={`/dashboard/call-center/campaigns/${campaign.id}`}>Work campaign</HoverLink></Button>
                                                )}
                                                {campaign.status !== "ACTIVE" ? (
                                                    <Button size="sm" variant="outline" onClick={() => setStatus(campaign, "ACTIVE")}>
                                                        Activate
                                                    </Button>
                                                ) : (
                                                    <Button size="sm" variant="outline" onClick={() => setStatus(campaign, "PAUSED")}>
                                                        Pause
                                                    </Button>
                                                )}
                                                <Button size="sm" variant="outline" onClick={() => addAudience(campaign)} aria-label={`Add audience to ${campaign.name}`}>
                                                    <Users className="size-3.5" />
                                                    Add audience
                                                </Button>
                                                <IconButton label={`Edit ${campaign.name}`} onClick={() => setDialog({ open: true, campaign })}><Pencil className="size-4" /></IconButton>
                                                <IconButton label={`Delete ${campaign.name}`} onClick={() => remove(campaign)}><Trash2 className="size-4" /></IconButton>
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </div>
            )}

            {dialog.open && dialog.campaign && (
                <CampaignDialog
                    campaign={dialog.campaign}
                    onClose={() => setDialog({ open: false, campaign: null })}
                    onSaved={(saved) => {
                        setCampaigns((current) => {
                            const exists = current.some((c) => c.id === saved.id);
                            return exists ? current.map((c) => (c.id === saved.id ? { ...c, ...saved } : c)) : [...current, { ...saved, memberCounts: {} }];
                        });
                        setDialog({ open: false, campaign: null });
                        if (saved.audienceChange) load(); // the people changed, so the counts did
                    }}
                />
            )}
        </div>
    );
}

function CampaignDialog({
    campaign,
    onClose,
    onSaved,
}: {
    campaign: Partial<CallCampaign>;
    onClose: () => void;
    onSaved: (campaign: CallCampaign) => void;
}) {
    const [name, setName] = useState(campaign.name ?? "");
    const [description, setDescription] = useState(campaign.description ?? "");
    const [module, setModule] = useState<"LEAD" | "OPPORTUNITY">(campaign.module ?? "LEAD");
    const [audienceType, setAudienceType] = useState<CallCampaign["audienceType"]>(campaign.audienceType ?? "MANUAL");
    const [leadListId, setLeadListId] = useState(campaign.audienceConfig?.leadListId ?? "");
    const [savedViewId, setSavedViewId] = useState(campaign.audienceConfig?.savedViewId ?? "");
    const [manualIds, setManualIds] = useState((campaign.audienceConfig?.recordIds ?? []).join("\n"));
    const [maxAttempts, setMaxAttempts] = useState(String(campaign.retryPolicy?.maxAttempts ?? 3));
    const [retryDelayMinutes, setRetryDelayMinutes] = useState(String(campaign.retryPolicy?.retryDelayMinutes ?? 60));
    const [leadLists, setLeadLists] = useState<Option[]>([]);
    const [savedViews, setSavedViews] = useState<Option[]>([]);
    const [scripts, setScripts] = useState<Option[]>([]);
    const [dispositionGroups, setDispositionGroups] = useState<Option[]>([]);
    const [teams, setTeams] = useState<Option[]>([]);
    const [callScriptId, setCallScriptId] = useState(campaign.callScriptId ?? "");
    const [dispositionGroupId, setDispositionGroupId] = useState(campaign.dispositionGroupId ?? "");
    const [assignedTeamId, setAssignedTeamId] = useState(campaign.assignedTeamId ?? "");
    const [saving, setSaving] = useState(false);
    const voiceBotCalling = useVoiceBotCalling();
    const [dialledBy, setDialledBy] = useState<CallCampaign["dialledBy"]>(campaign.dialledBy ?? "PEOPLE");
    const [voiceBotId, setVoiceBotId] = useState(campaign.voiceBotId ?? "");
    const [voiceBots, setVoiceBots] = useState<Option[]>([]);
    const botDialled = dialledBy === "BOT";
    const [dialler, setDialler] = useState<DiallerMode>(campaign.dialler ?? "MANUAL");
    const [diallerPause, setDiallerPause] = useState(String(campaign.diallerPause ?? DIALLER_PAUSE.start));
    const [phone, setPhone] = useState<PhoneSystem | null>(null);
    const dialledLocked = campaign.status === "ACTIVE";
    const hasPeople = totalMembers(campaign.memberCounts ?? {}) > 0;

    useEffect(() => {
        apiFetch<{ phone: PhoneSystem }>("/call-campaigns/phone-system").then((data) => setPhone(data?.phone ?? null)).catch(() => undefined);
    }, []);

    useEffect(() => {
        if (!voiceBotCalling.canCall) return;
        apiFetch<{ bots: Option[] }>("/voice-bots/callable").then((data) => setVoiceBots((data?.bots ?? []).map((bot) => ({ id: bot.id, name: bot.name })))).catch(() => undefined);
    }, [voiceBotCalling.canCall]);

    useEffect(() => {
        apiFetch<any[]>("/lead-lists").then((data) => setLeadLists((data ?? []).map((l) => ({ id: l.id, name: l.name })))).catch(() => undefined);
        apiFetch<any[]>(`/saved-views?module=${module === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS"}`)
            .then((data) => setSavedViews((data ?? []).map((v) => ({ id: v.id, name: v.name }))))
            .catch(() => undefined);
        apiFetch<any[]>("/call-scripts").then((data) => setScripts((data ?? []).map((s) => ({ id: s.id, name: s.name })))).catch(() => undefined);
        apiFetch<any[]>("/disposition-groups").then((data) => setDispositionGroups((data ?? []).map((g) => ({ id: g.id, name: g.name })))).catch(() => undefined);
        apiFetch<any[]>("/teams").then((data) => setTeams((data ?? []).map((t) => ({ id: t.id, name: t.name })))).catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [module]);

    const save = async () => {
        if (!name.trim()) {
            toast.error("Name is required");
            return;
        }
        if ((audienceType === "LEAD_LIST" && !leadListId) || (audienceType === "SAVED_VIEW" && !savedViewId)) {
            toast.error(audienceType === "LEAD_LIST" ? "Choose a list" : "Choose a saved view");
            return;
        }
        const pause = diallerPause.trim() === "" ? NaN : Number(diallerPause);
        const pauseFits = Number.isInteger(pause) && pause >= DIALLER_PAUSE.least && pause <= DIALLER_PAUSE.most;
        if (!botDialled && dialler === "AUTO" && !pauseFits) {
            toast.error(`The pause is ${DIALLER_PAUSE.least} to ${DIALLER_PAUSE.most} whole seconds`);
            return;
        }
        setSaving(true);
        try {
            const audienceConfig =
                audienceType === "LEAD_LIST"
                    ? { leadListId }
                    : audienceType === "SAVED_VIEW"
                        ? { savedViewId }
                        : { recordIds: manualIds.split("\n").map((id: string) => id.trim()).filter(Boolean) };
            const payload = {
                name,
                description,
                module,
                audienceType,
                audienceConfig,
                callScriptId: callScriptId || null,
                dispositionGroupId: dispositionGroupId || null,
                assignedTeamId: assignedTeamId || null,
                retryPolicy: { maxAttempts: Number(maxAttempts) || 3, retryDelayMinutes: Number(retryDelayMinutes) || 60 },
                ...(botDialled ? {} : { dialler, ...(pauseFits ? { diallerPause: pause } : {}) }),
                ...(dialledLocked ? {} : { dialledBy, voiceBotId: botDialled ? voiceBotId || null : null }),
            };
            const saved = campaign.id
                ? await apiFetch<CallCampaign>(`/call-campaigns/${campaign.id}`, { method: "PATCH", body: JSON.stringify(payload) })
                : await apiFetch<CallCampaign>("/call-campaigns", { method: "POST", body: JSON.stringify(payload) });
            onSaved(saved);
            const change = saved.audienceChange;
            toast.success(!campaign.id ? "Call campaign created" : change ? `Call campaign updated: ${change.joined} joined, ${change.left} left` : "Call campaign updated");
        } catch (error: any) {
            toast.error(error?.message || "Failed to save call campaign");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog
            open
            onClose={onClose}
            title={campaign.id ? "Edit call campaign" : "Add call campaign"}
            maxWidth="md"
            actions={
                <>
                    <Button variant="outline" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button disabled={saving} onClick={save}>
                        {saving ? "Saving…" : "Save"}
                    </Button>
                </>
            }
        >
            <div className="space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5 sm:col-span-2">
                        <Label htmlFor="campaign-name">Name</Label>
                        <Input id="campaign-name" value={name} onChange={(e) => setName(e.target.value)} />
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="campaign-module">Module</Label>
                        <Select value={module} disabled={hasPeople} onValueChange={(value) => setModule(value as CallCampaign["module"])}>
                            <SelectTrigger id="campaign-module" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="LEAD">Lead</SelectItem>
                                <SelectItem value="OPPORTUNITY">Opportunity</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="campaign-description">Description</Label>
                    <Textarea id="campaign-description" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
                </div>

                {voiceBotCalling.canCall || botDialled ? (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="campaign-dialled-by">Dialled by</Label>
                            <Select value={dialledBy} disabled={dialledLocked} onValueChange={(value) => setDialledBy(value as CallCampaign["dialledBy"])}>
                                <SelectTrigger id="campaign-dialled-by" aria-describedby="campaign-dialled-by-help" className="w-full"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="PEOPLE">People (from the Call center)</SelectItem>
                                    <SelectItem value="BOT">A voice bot</SelectItem>
                                </SelectContent>
                            </Select>
                            <p id="campaign-dialled-by-help" className="text-xs text-muted-foreground">
                                {dialledLocked ? "Pause the campaign to change who dials it." : botDialled ? "The bot calls each member within its calling hours and daily limit, with its own retries. Its summary and answers go on each record." : "Agents take the next call from the campaign in the Call center."}
                            </p>
                        </div>
                        {botDialled ? (
                            <div className="space-y-1.5">
                                <Label htmlFor="campaign-voice-bot">Bot</Label>
                                <Select value={voiceBotId} disabled={dialledLocked} onValueChange={setVoiceBotId}>
                                    <SelectTrigger id="campaign-voice-bot" className="w-full"><SelectValue placeholder={voiceBots.length ? "Choose a bot" : "No live bots yet"} /></SelectTrigger>
                                    <SelectContent>
                                        {voiceBots.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                                        {voiceBotId && !voiceBots.some((option) => option.id === voiceBotId) ? <SelectItem value={voiceBotId}>A bot that isn&apos;t live</SelectItem> : null}
                                    </SelectContent>
                                </Select>
                            </div>
                        ) : null}
                    </div>
                ) : null}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                        <Label htmlFor="campaign-audience-source">Audience source</Label>
                        <Select value={audienceType} onValueChange={(value) => setAudienceType(value as CallCampaign["audienceType"])}>
                            <SelectTrigger id="campaign-audience-source" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="MANUAL">Manual selection</SelectItem>
                                <SelectItem value="LEAD_LIST">List</SelectItem>
                                <SelectItem value="SAVED_VIEW">Saved view</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>

                    {audienceType === "LEAD_LIST" && (
                        <div className="space-y-1.5">
                            <Label htmlFor="campaign-list">List</Label>
                            <Select value={leadListId} onValueChange={setLeadListId}>
                                <SelectTrigger id="campaign-list" className="w-full"><SelectValue placeholder="Select a list" /></SelectTrigger>
                                <SelectContent>
                                    {leadLists.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                    )}

                    {audienceType === "SAVED_VIEW" && (
                        <div className="space-y-1.5">
                            <Label htmlFor="campaign-saved-view">Saved view</Label>
                            <Select value={savedViewId} onValueChange={setSavedViewId}>
                                <SelectTrigger id="campaign-saved-view" className="w-full"><SelectValue placeholder="Select a view" /></SelectTrigger>
                                <SelectContent>
                                    {savedViews.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                    )}
                </div>

                {audienceType === "MANUAL" && (
                    <div className="space-y-1.5">
                        <Label htmlFor="campaign-record-ids">Record IDs (one per line)</Label>
                        <Textarea id="campaign-record-ids" rows={3} value={manualIds} onChange={(e) => setManualIds(e.target.value)} placeholder="lead-id-1&#10;lead-id-2" />
                    </div>
                )}

                {campaign.id ? (
                    <p className="text-xs text-muted-foreground">
                        If you change the audience, saving updates the people in this campaign. People already called stay, with their result. People not called yet leave if they aren&apos;t in the new audience. New people join.
                        {hasPeople ? " The module can't change, because the campaign already has people in it." : ""}
                    </p>
                ) : null}

                {!botDialled ? (
                    <div className="grid grid-cols-1 gap-x-3 gap-y-1.5 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="campaign-dialler">How calls start</Label>
                            <Select value={dialler} onValueChange={(value) => setDialler(value as DiallerMode)}>
                                <SelectTrigger id="campaign-dialler" aria-describedby="campaign-dialler-help" className="w-full"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    {DIALLER_MODES.map((mode) => <SelectItem key={mode} value={mode}>{DIALLER_LABELS[mode]}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                        {dialler === "AUTO" ? (
                            <div className="space-y-1.5">
                                <Label htmlFor="campaign-dialler-pause">Pause between calls (seconds)</Label>
                                <Input id="campaign-dialler-pause" type="number" min={DIALLER_PAUSE.least} max={DIALLER_PAUSE.most} step={1} className="w-32" value={diallerPause} onChange={(e) => setDiallerPause(e.target.value)} />
                            </div>
                        ) : null}
                        <p id="campaign-dialler-help" className="text-xs text-muted-foreground sm:col-span-2">
                            {dialler === "MANUAL" ? "Agents ask for each call themselves."
                                : dialler === "PREVIEW" ? "After Start calling, the next person's details open and the agent presses Call. One person at a time."
                                    : "After Start calling, the next call starts once the outcome is saved and the pause is over. One person at a time."}
                            {dialler === "AUTO" && phone && phone !== "DIALS" ? <span className="font-medium text-foreground">{phone === "OFF" ? " The phone system is switched off, so for now the next person's details open instead." : " No phone system here can start calls, so the next person's details open instead."}</span> : null}
                        </p>
                    </div>
                ) : null}

                {!botDialled ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                        <Label htmlFor="campaign-call-script">Call script</Label>
                        <Select value={callScriptId || NONE_VALUE} onValueChange={(value) => setCallScriptId(value === NONE_VALUE ? "" : value)}>
                            <SelectTrigger id="campaign-call-script" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value={NONE_VALUE}>None</SelectItem>
                                {scripts.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="campaign-outcome-group">Outcome group</Label>
                        <Select value={dispositionGroupId || NONE_VALUE} onValueChange={(value) => setDispositionGroupId(value === NONE_VALUE ? "" : value)}>
                            <SelectTrigger id="campaign-outcome-group" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value={NONE_VALUE}>None</SelectItem>
                                {dispositionGroups.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="campaign-assigned-team">Assigned team</Label>
                        <Select value={assignedTeamId || NONE_VALUE} onValueChange={(value) => setAssignedTeamId(value === NONE_VALUE ? "" : value)}>
                            <SelectTrigger id="campaign-assigned-team" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value={NONE_VALUE}>Any team</SelectItem>
                                {teams.map((option) => <SelectItem key={option.id} value={option.id}>{option.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                </div>
                ) : null}

                {botDialled ? (
                    // Decision 37 (22 Dec 2026): a bot-dialled campaign retries with the bot's own rules
                    // (inside its calling hours, voicemail counted as unanswered); the campaign's are for people.
                    <p className="text-sm text-muted-foreground" data-testid="campaign-bot-retries">
                        Uses {voiceBots.find((option) => option.id === voiceBotId)?.name ?? "the bot"}&apos;s retry rules.{" "}
                        {voiceBotId ? <HoverLink href={`/dashboard/voice-bots/${voiceBotId}?tab=calling`} className="font-medium text-primary hover:underline">Change them in the bot</HoverLink> : null}
                    </p>
                ) : (
                <div className="flex flex-wrap gap-3">
                    <div className="space-y-1.5">
                        <Label>Max attempts</Label>
                        <Input aria-label="Max attempts" type="number" min={1} className="w-32" value={maxAttempts} onChange={(e) => setMaxAttempts(e.target.value)} />
                    </div>
                    <div className="space-y-1.5">
                        <Label>Retry delay (minutes)</Label>
                        <Input aria-label="Retry delay (minutes)" type="number" min={1} className="w-32" value={retryDelayMinutes} onChange={(e) => setRetryDelayMinutes(e.target.value)} />
                    </div>
                </div>
                )}
            </div>
        </StandardDialog>
    );
}

export default function CallCampaignsSettingsPage() {
    return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><CallCampaignsSettingsPageContent /></ModuleGate>;
}
