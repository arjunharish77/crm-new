"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eye, Pencil, Star } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { DescriptionList, Section } from "@/components/common/section";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { CampaignStatusBadge } from "@/components/communications/campaigns/campaign-list";
import { CAMPAIGN_ACCESS_HELP, useCampaignAccess } from "@/components/communications/campaigns/use-campaign-access";
import { CAMPAIGNS_PATH } from "@/components/communications/campaigns/types";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import type { Campaign } from "@/components/marketing/campaign-shared";
import { isOwnReview, messageCampaignActions, messageCampaignLocked, type MessageCampaignActionOption } from "@/components/marketing/message-campaign-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { CAMPAIGN_CHANNEL_LABELS, audienceTypeLabel } from "@/lib/campaign-directory";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { getFavoriteRecords, recordRecentView, toggleFavoriteRecord } from "@/lib/recent-records";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";

type MessageCampaign = Campaign & { createdBy?: string | null; submittedBy?: string | null; steps?: unknown[]; approvedAt?: string | null };

const FIGURES: Array<[string, string]> = [
    ["recipients", "Audience"], ["queued", "Waiting to send"], ["sent", "Sent"], ["opened", "Opened"], ["clicked", "Clicked"], ["replied", "Replied"],
    ["failed", "Failed"], ["bounced", "Bounced"], ["suppressed", "Skipped (opted out)"], ["unsubscribed", "Unsubscribed"],
];

/** Only the figures that aren't zero. */
export function campaignFigures(stats: Record<string, number> | undefined): Array<{ label: string; value: number }> {
    return FIGURES.map(([key, label]) => ({ label, value: Number(stats?.[key] ?? 0) })).filter((figure) => figure.value > 0);
}

/** The engine answers for its own campaigns: this one is a newer email campaign with its own page (B7). */
export function isEngineMismatch(error: unknown): boolean {
    return (error as { body?: { errorCode?: string } } | null)?.body?.errorCode === "CAMPAIGN_ENGINE_MISMATCH";
}

// One WhatsApp, SMS or older email campaign: its state, the actions that state allows, a test message and
// the figures (owner decision Q3, 23 Dec 2026). Writing the message is on /edit.
export function MessageCampaignPage({ campaignId }: { campaignId: string }) {
    const router = useRouter();
    const confirm = useConfirm();
    const { user } = useAuth();
    const { access, loaded } = useCampaignAccess();
    const [campaign, setCampaign] = useState<MessageCampaign | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [favourite, setFavourite] = useState(false);
    const [testRecipient, setTestRecipient] = useState("");
    const emailPage = `${CAMPAIGNS_PATH}/${encodeURIComponent(campaignId)}`;
    const onlyEmail = loaded && !access.messages && access.email;

    const load = useCallback(async () => {
        setFailure(null);
        try {
            const data = await apiFetch<MessageCampaign>(`/marketing/campaigns/${encodeURIComponent(campaignId)}`);
            setCampaign(data);
            recordRecentView("campaign", data.id, data.name);
        } catch (error) {
            if (isEngineMismatch(error)) router.replace(emailPage);
            else setFailure((error as { status?: number })?.status === 404 ? "This campaign doesn't exist, or you can't see it." : "The campaign couldn't be loaded.");
        }
    }, [campaignId, emailPage, router]);

    useEffect(() => {
        if (onlyEmail) router.replace(emailPage);
        else if (loaded && access.messages) void load();
    }, [loaded, access.messages, onlyEmail, emailPage, load, router]);
    useEffect(() => { setFavourite(getFavoriteRecords().some((record) => record.type === "campaign" && record.id === campaignId)); }, [campaignId]);

    const setStatus = async (status: string, done: string) => {
        await apiFetch(`/marketing/campaigns/${campaignId}/status`, { method: "PATCH", body: JSON.stringify({ status }) });
        toast.success(done);
    };

    // Launching sends real messages, so it always confirms first with the saved campaign's recipient
    // count (UI/UX plan B2). If the count can't be loaded, nothing is sent.
    const launch = async (current: MessageCampaign) => {
        let count: number;
        try {
            const preview = await apiFetch<{ count: number }>("/marketing/audience/preview", { method: "POST", body: JSON.stringify({ audienceType: current.audienceType, audienceConfig: current.audienceConfig, channel: current.channel }) });
            count = Number(preview.count ?? 0);
        } catch {
            toast.error("Couldn't count the audience, so nothing was sent. Try again.");
            return;
        }
        if (count === 0) {
            toast.error("This campaign's audience has no recipients");
            return;
        }
        const recipients = `${formatCount(count)} recipient${count === 1 ? "" : "s"}`;
        const steps = current.campaignType === "DRIP" && Array.isArray(current.steps) ? current.steps.length : 1;
        const ok = await confirm({
            title: "Launch campaign?",
            description: "Messages are sent now and can't be recalled.",
            confirmLabel: `Send to ${recipients}`,
            body: (
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                    <dt className="text-muted-foreground">Campaign</dt><dd className="min-w-0 break-words font-medium">{current.name}</dd>
                    <dt className="text-muted-foreground">Channel</dt><dd>{CAMPAIGN_CHANNEL_LABELS[current.channel]}</dd>
                    <dt className="text-muted-foreground">Recipients</dt><dd>{recipients}{count > 1000 ? " (large audiences are queued in batches; the campaign shows Completed when everyone is queued)" : ""}</dd>
                    {steps > 1 ? <><dt className="text-muted-foreground">Messages</dt><dd>{steps} per recipient</dd></> : null}
                    <dt className="text-muted-foreground">Content</dt><dd>The last saved version</dd>
                </dl>
            ),
        });
        if (!ok) return;
        const result = await apiFetch<{ queued?: number; inProgress?: boolean }>(`/marketing/campaigns/${campaignId}/launch`, { method: "POST" });
        const queued = formatCount(Number(result.queued ?? 0));
        toast.success(result.inProgress ? `Queued ${queued} messages so far; the rest are being queued in the background` : `Queued ${queued} messages`);
    };

    const run = async (option: MessageCampaignActionOption) => {
        if (!campaign || busy) return;
        setBusy(option.action);
        try {
            if (option.destructive && !(await confirm({
                title: `${option.label}?`,
                description: option.action === "reject" ? "The campaign is cancelled and can't be sent." : "Messages not sent yet won't be sent. This can't be undone.",
                confirmLabel: option.label,
                destructive: true,
            }))) return;
            if (option.action === "launch") await launch(campaign);
            else if (option.action === "resume") {
                // A paused campaign carries on from where it stopped; one that never started is launched,
                // with the usual count and confirmation.
                await setStatus("RUNNING", "Campaign resumed");
                if (!campaign.launchState?.startedAt) await launch(campaign);
            } else {
                await setStatus(option.status, { approve: "Campaign approved", request_approval: "Sent for approval", withdraw: "Campaign is back in draft", reject: "Campaign rejected", pause: "Campaign paused", cancel: "Campaign cancelled" }[option.action]);
            }
            await load();
        } catch (error) {
            toast.error((error as Error)?.message || "The campaign couldn't be changed");
            await load();
        } finally {
            setBusy(null);
        }
    };

    const sendTest = async () => {
        if (!testRecipient.trim() || busy) return;
        setBusy("test");
        try {
            await apiFetch(`/marketing/campaigns/${campaignId}/test-send`, { method: "POST", body: JSON.stringify({ recipient: testRecipient.trim() }) });
            toast.success("Test message queued");
            setTestRecipient("");
        } catch (error) {
            toast.error((error as Error)?.message || "The test message couldn't be sent");
        } finally {
            setBusy(null);
        }
    };

    const back = { backHref: CAMPAIGNS_PATH, backLabel: "Campaigns" };
    if (loaded && !access.messages && !access.email) return <div className={PAGE_WIDE}><PageHeader title="Campaign" /><ErrorState kind="permission" description={CAMPAIGN_ACCESS_HELP.view} /></div>;
    if (failure) return <div className={PAGE_WIDE}><PageHeader title="Campaign" {...back} /><ErrorState title="Can't open this campaign" description={failure} onRetry={load} /></div>;
    if (!campaign) return <div className={PAGE_WIDE}><PageHeader title="Campaign" {...back} /><FormSkeleton rows={4} /></div>;

    const actions = messageCampaignActions(campaign, user?.id);
    const figures = campaignFigures(campaign.stats);
    const locked = messageCampaignLocked(campaign.status);
    const ended = ["COMPLETED", "CANCELLED"].includes(campaign.status);
    return (
        <div className={cn(PAGE_WIDE, "space-y-4")}>
            <PageHeader
                title={campaign.name}
                {...back}
                meta={<><CampaignStatusBadge status={campaign.status} /><span>{CAMPAIGN_CHANNEL_LABELS[campaign.channel]}</span></>}
                secondaryActions={<>
                    <Button variant="ghost" size="icon" aria-pressed={favourite} aria-label={favourite ? "Remove from favourites" : "Add to favourites"} onClick={() => setFavourite(toggleFavoriteRecord("campaign", campaign.id, campaign.name).some((record) => record.type === "campaign" && record.id === campaign.id))}>
                        <Star className={cn("size-4", favourite ? "fill-amber-500 text-amber-500" : "text-muted-foreground")} />
                    </Button>
                    <Button asChild variant="outline"><Link href={`/dashboard/marketing/campaigns/${encodeURIComponent(campaign.id)}/edit`}>{locked ? <><Eye className="size-4" />View message</> : <><Pencil className="size-4" />Edit</>}</Link></Button>
                </>}
                primaryAction={actions.length ? <>{actions.map((option) => (
                    <Button key={option.action} variant={option.primary ? "default" : "outline"} className={option.destructive ? "text-destructive hover:text-destructive" : undefined} isLoading={busy === option.action} disabled={busy !== null} onClick={() => run(option)}>{option.label}</Button>
                ))}</> : undefined}
            />
            {isOwnReview(campaign, user?.id) ? <p role="status" className="rounded-lg bg-muted px-3 py-2 text-sm">You created this campaign or sent it for approval, so another admin has to approve or reject it.</p> : null}
            {campaign.status === "PAUSED" && campaign.launchState?.keptPausedAfterSuspension ? (
                <p role="status" className="rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">
                    Paused because this workspace was suspended for {campaign.launchState.suspendedDays ? `${campaign.launchState.suspendedDays} days` : "more than 7 days"}. Check it&apos;s still right to send, then press Resume.
                </p>
            ) : null}
            {figures.length ? (
                <dl className="flex flex-wrap gap-x-5 gap-y-3 rounded-xl border bg-card p-4">
                    {figures.map((figure) => <div key={figure.label}><dt className="text-xs text-muted-foreground">{figure.label}</dt><dd className="text-xl font-semibold tabular-nums">{formatCount(figure.value)}</dd></div>)}
                </dl>
            ) : null}
            <div className="grid gap-4 lg:grid-cols-2">
                <Section title="Message">
                    {campaign.subject ? <p className="mb-2 text-sm font-medium">{campaign.subject}</p> : null}
                    <pre className="whitespace-pre-wrap break-words font-sans text-sm">{campaign.body || "No message yet"}</pre>
                </Section>
                <div className="min-w-0 space-y-4">
                    <Section title="Details">
                        <DescriptionList items={[
                            { label: "Audience", value: audienceTypeLabel(campaign.audienceType) },
                            { label: "Type", value: campaign.campaignType === "DRIP" ? "Several messages over time" : "One message" },
                            ...(campaign.launchState?.startedAt ? [{ label: "Started", value: formatWorkspaceDateTime(campaign.launchState.startedAt) }] : []),
                            ...(campaign.updatedAt ? [{ label: "Last changed", value: formatWorkspaceDateTime(campaign.updatedAt) }] : []),
                        ]} />
                    </Section>
                    {!ended ? (
                        <Section title="Send a test">
                            <form className="space-y-1.5" onSubmit={(event) => { event.preventDefault(); void sendTest(); }}>
                                <Label htmlFor="campaign-test-recipient">{campaign.channel === "EMAIL" ? "Email address" : "Phone number"}</Label>
                                <div className="flex min-w-0 flex-wrap gap-2">
                                    <Input id="campaign-test-recipient" className="min-w-0 flex-1 basis-48" value={testRecipient} onChange={(event) => setTestRecipient(event.target.value)} placeholder={campaign.channel === "EMAIL" ? "person@example.com" : "With country code"} />
                                    <Button type="submit" variant="outline" disabled={!testRecipient.trim() || busy !== null} isLoading={busy === "test"}>Send test</Button>
                                </div>
                            </form>
                        </Section>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
