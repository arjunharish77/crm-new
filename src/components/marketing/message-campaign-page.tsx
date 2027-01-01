"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eye, Pencil, Star } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { RecordPicker, type PickedRecord } from "@/components/common/record-picker";
import { DescriptionList, Section } from "@/components/common/section";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { CampaignStatusBadge } from "@/components/communications/campaigns/campaign-list";
import { CAMPAIGN_ACCESS_HELP, useCampaignAccess } from "@/components/communications/campaigns/use-campaign-access";
import { CAMPAIGNS_PATH } from "@/components/communications/campaigns/types";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import type { Campaign } from "@/components/marketing/campaign-shared";
import { isOwnReview, messageCampaignActions, messageCampaignLocked, type MessageCampaignActionOption } from "@/components/marketing/message-campaign-actions";
import { WhatsAppAudienceCheck, type WhatsAppCampaignOptions, type WhatsAppCheck } from "@/components/marketing/whatsapp-campaign-fields";
import { WhatsAppCampaignResults } from "@/components/marketing/whatsapp-campaign-results";
import { PageTabs, usePageTab, type PageTab } from "@/components/common/page-tabs";
import { templateTitle } from "@/lib/whatsapp/chat-types";
import { campaignHoldMessage, campaignPace, campaignRecords, canTestCampaign, leftOutNote, recordWord, testSendNote, whatsAppCampaignRoute } from "@/lib/whatsapp/campaigns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { CAMPAIGN_CHANNEL_LABELS, audienceTypeLabel } from "@/lib/campaign-directory";
import { formatWorkspaceDateTime, formatWorkspaceTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { getFavoriteRecords, recordRecentView, toggleFavoriteRecord } from "@/lib/recent-records";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";

type MessageCampaign = Campaign & { createdBy?: string | null; submittedBy?: string | null; steps?: unknown[]; approvedAt?: string | null };

// A campaign through the workspace's own WhatsApp account (owner decision W11) has two tabs: its results
// (figures and recipients) and its message and details.
const ACCOUNT_TABS: PageTab<"results" | "message">[] = [{ value: "results", label: "Results" }, { value: "message", label: "Message and details" }];

/** What a running campaign is waiting for, when it waits by itself. */
export function campaignWaitingMessage(waiting: { reason?: string; until?: string | null } | null | undefined): string | null {
    if (waiting?.reason === "QUIET_HOURS") return `Inside the campaign's quiet hours. Sending starts by itself${waiting.until ? ` at ${formatWorkspaceTime(waiting.until)}` : " when they end"}.`;
    if (waiting?.reason === "NO_MARKETING_DATE") return "Today is a no-marketing date in Sending rules. Sending starts by itself when it is over.";
    if (waiting?.reason === "WHATSAPP_PAUSED") return "WhatsApp sending is paused for this workspace for now. Sending starts by itself when it is on again.";
    return null;
}

const FIGURES: Array<[string, string]> = [
    ["recipients", "Audience"], ["queued", "Waiting to send"], ["unclear", "Waiting for the provider's answer"], ["sent", "Sent"], ["opened", "Opened"], ["clicked", "Clicked"], ["replied", "Replied"],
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
    const [testLead, setTestLead] = useState<PickedRecord | null>(null);
    const testKeys = useRef(new Map<string, string>());
    // Through the WhatsApp account: the names of its number and template, and when the campaign was last read.
    const [accountOptions, setAccountOptions] = useState<WhatsAppCampaignOptions | null>(null);
    const [loadedAt, setLoadedAt] = useState(0);
    const [accountTab, setAccountTab] = usePageTab(ACCOUNT_TABS, "results");
    const emailPage = `${CAMPAIGNS_PATH}/${encodeURIComponent(campaignId)}`;
    const onlyEmail = loaded && !access.messages && access.email;

    // `quiet`: a refresh in the background, which keeps what is on screen if it fails.
    const load = useCallback(async (quiet = false) => {
        if (!quiet) setFailure(null);
        try {
            const data = await apiFetch<MessageCampaign>(`/marketing/campaigns/${encodeURIComponent(campaignId)}`);
            setCampaign(data);
            setLoadedAt(Date.now());
            if (!quiet) recordRecentView("campaign", data.id, data.name);
        } catch (error) {
            if (quiet) return;
            if (isEngineMismatch(error)) router.replace(emailPage);
            else setFailure((error as { status?: number })?.status === 404 ? "This campaign doesn't exist, or you can't see it." : "The campaign couldn't be loaded.");
        }
    }, [campaignId, emailPage, router]);

    const viaAccount = !!campaign && !!whatsAppCampaignRoute(campaign);
    const running = campaign?.status === "RUNNING";
    // While it sends, the figures move as Meta reports: read again every 20 seconds.
    useEffect(() => {
        if (!viaAccount || !running) return;
        const timer = window.setInterval(() => { void load(true); }, 20_000);
        return () => window.clearInterval(timer);
    }, [viaAccount, running, load]);
    useEffect(() => {
        if (!viaAccount) return;
        let stale = false;
        apiFetch<WhatsAppCampaignOptions>("/marketing/whatsapp/options").then((options) => { if (!stale) setAccountOptions(options); }, () => undefined);
        return () => { stale = true; };
    }, [viaAccount]);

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
    // Through the WhatsApp account: the question shows who gets the template and who is left out, with reasons.
    const launchThroughAccount = async (current: MessageCampaign) => {
        let check: WhatsAppCheck | undefined;
        try {
            check = (await apiFetch<{ whatsapp?: WhatsAppCheck }>("/marketing/audience/preview", { method: "POST", body: JSON.stringify({
                audienceType: current.audienceType, audienceConfig: current.audienceConfig, channel: current.channel, fallbackConfig: current.fallbackConfig, throttlePerMinute: current.throttlePerMinute, quietHours: current.quietHours,
            }) })).whatsapp;
        } catch {
            check = undefined;
        }
        const records = campaignRecords(current);
        if (!check) return void toast.error("Couldn't check the audience, so nothing was sent. Try again.");
        if (check.problems.length) return void toast.error(check.problems[0]);
        if (check.check.willGet === 0) return void toast.error(check.check.checked ? "Nobody in this audience would get the message. Open Edit, then Preview, to see why." : `This campaign's audience has no ${recordWord(records, false)}`);
        const recipients = `${formatCount(check.check.willGet)} ${recordWord(records, check.check.willGet === 1)}`;
        const ok = await confirm({
            title: "Launch campaign?",
            description: "Template messages go out from your WhatsApp number and can't be recalled. You can pause or stop the campaign; what hasn't gone yet then isn't sent.",
            confirmLabel: `Send to ${recipients}`,
            body: <WhatsAppAudienceCheck check={check} compact />,
        });
        if (!ok) return;
        const result = await apiFetch<{ queued?: number }>(`/marketing/campaigns/${campaignId}/launch`, { method: "POST" });
        toast.success(result.queued ? `Sending started. The rest follow at ${formatCount(campaignPace(current.throttlePerMinute))} a minute.` : "Launched. Sending starts by itself when the wait is over.");
        setAccountTab("results");
    };

    const launch = async (current: MessageCampaign) => {
        if (whatsAppCampaignRoute(current)) return launchThroughAccount(current);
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
        const opportunities = campaignRecords(current) === "OPPORTUNITIES";
        const recipients = opportunities ? `${formatCount(count)} ${recordWord("OPPORTUNITIES", count === 1)}` : `${formatCount(count)} recipient${count === 1 ? "" : "s"}`;
        const steps = current.campaignType === "DRIP" && Array.isArray(current.steps) ? current.steps.length : 1;
        const ok = await confirm({
            title: "Launch campaign?",
            description: `Messages are sent now and can't be recalled.${opportunities ? " Several opportunities of one lead get one message." : ""}`,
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

    // Through the WhatsApp account (owner's answer 13): the campaign's real message to one lead (or, for a
    // campaign to opportunities, one opportunity) this person may open. It is a real, billed message, so it asks first.
    // One key a record until its test has gone: a second press after a time-out finds the first message.
    const records = campaignRecords(campaign), testOne = recordWord(records, true);
    const testKey = (recordId: string) => {
        if (!testKeys.current.has(recordId)) testKeys.current.set(recordId, crypto.randomUUID());
        return testKeys.current.get(recordId);
    };
    const sendLeadTest = async () => {
        if (!testLead || busy) return;
        if (!(await confirm({ title: `Send a test to ${testLead.label}?`, description: testSendNote(records), confirmLabel: "Send test" }))) return;
        setBusy("test");
        try {
            const sent = await apiFetch<{ testsToday?: number; testsAllowed?: number }>(`/marketing/campaigns/${campaignId}/test-send`, { method: "POST", body: JSON.stringify({ [records === "OPPORTUNITIES" ? "opportunityId" : "leadId"]: testLead.id, requestKey: testKey(testLead.id) }) });
            const left = Number(sent.testsAllowed) - Number(sent.testsToday);
            toast.success(`Test sent to ${testLead.label}`, { description: `It is in the WhatsApp chat, marked as a test.${Number.isFinite(left) ? ` ${left} more test ${left === 1 ? "send" : "sends"} for this campaign today.` : ""}` });
            testKeys.current.delete(testLead.id);
            setTestLead(null);
        } catch (error) {
            toast.error((error as Error)?.message || "The test couldn't be sent");
        } finally {
            setBusy(null);
        }
    };

    const back = { backHref: CAMPAIGNS_PATH, backLabel: "Campaigns" };
    if (loaded && !access.messages && !access.email) return <div className={PAGE_WIDE}><PageHeader title="Campaign" /><ErrorState kind="permission" description={CAMPAIGN_ACCESS_HELP.view} /></div>;
    if (failure) return <div className={PAGE_WIDE}><PageHeader title="Campaign" {...back} /><ErrorState title="Can't open this campaign" description={failure} onRetry={() => load()} /></div>;
    if (!campaign) return <div className={PAGE_WIDE}><PageHeader title="Campaign" {...back} /><FormSkeleton rows={4} /></div>;

    const actions = messageCampaignActions(campaign, user?.id);
    const figures = viaAccount ? [] : campaignFigures(campaign.stats);
    const locked = messageCampaignLocked(campaign.status);
    const ended = ["COMPLETED", "CANCELLED"].includes(campaign.status);
    const route = whatsAppCampaignRoute(campaign);
    const accountNumber = accountOptions?.numbers.find((number) => number.id === route?.numberId) ?? null;
    const accountTemplate = accountOptions?.templates.find((template) => template.id === route?.templateId) ?? null;
    const holdMessage = campaign.status === "PAUSED" ? campaignHoldMessage(campaign.launchState?.hold?.reason) : null;
    const waitingMessage = viaAccount && campaign.status === "RUNNING" ? campaignWaitingMessage(campaign.launchState?.waiting) : null;
    // Before it is launched there are no results yet: the message comes first.
    const shownTab = viaAccount && (campaign.launchState?.startedAt || campaign.whatsapp?.recipients) ? accountTab : "message";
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
            {holdMessage ? <p role="status" className="rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">Paused: {holdMessage}</p> : null}
            {waitingMessage ? <p role="status" className="rounded-lg bg-muted px-3 py-2 text-sm">Waiting: {waitingMessage}</p> : null}
            {viaAccount && (campaign.launchState?.startedAt || campaign.whatsapp?.recipients) ? <PageTabs tabs={ACCOUNT_TABS} value={shownTab} onChange={setAccountTab} label="Campaign" /> : null}
            {viaAccount && shownTab === "results" && campaign.whatsapp ? (
                <div role="tabpanel" aria-labelledby="tab-results"><WhatsAppCampaignResults campaignId={campaign.id} records={records} results={campaign.whatsapp} refreshKey={loadedAt} /></div>
            ) : null}
            {figures.length ? (
                <dl className="flex flex-wrap gap-x-5 gap-y-3 rounded-xl border bg-card p-4">
                    {figures.map((figure) => <div key={figure.label}><dt className="text-xs text-muted-foreground">{figure.label}</dt><dd className="text-xl font-semibold tabular-nums">{formatCount(figure.value)}</dd></div>)}
                </dl>
            ) : null}
            {viaAccount && shownTab === "results" ? null : <div className="grid gap-4 lg:grid-cols-2">
                <Section title="Message" description={viaAccount ? [accountTemplate ? `Template: ${templateTitle(accountTemplate.name)}` : "An approved WhatsApp template", accountNumber ? `sent from ${accountNumber.phone}` : null].filter(Boolean).join(", ") : undefined}>
                    {campaign.subject ? <p className="mb-2 text-sm font-medium">{campaign.subject}</p> : null}
                    <pre className="whitespace-pre-wrap break-words font-sans text-sm">{campaign.body || "No message yet"}</pre>
                    {viaAccount ? <p className="text-xs text-muted-foreground">Each blank is filled from the {testOne}&apos;s own fields. {leftOutNote(records)}</p> : null}
                </Section>
                <div className="min-w-0 space-y-4">
                    <Section title="Details">
                        <DescriptionList items={[
                            { label: "Audience", value: `${audienceTypeLabel(campaign.audienceType)}${records === "OPPORTUNITIES" ? " (opportunities)" : ""}` },
                            { label: "Type", value: campaign.campaignType === "DRIP" ? "Several messages over time" : "One message" },
                            ...(viaAccount ? [{ label: "Sent through", value: "Your WhatsApp account" }, { label: "Pace", value: `${formatCount(campaignPace(campaign.throttlePerMinute))} messages a minute` }] : []),
                            ...(campaign.launchState?.startedAt ? [{ label: "Started", value: formatWorkspaceDateTime(campaign.launchState.startedAt) }] : []),
                            ...(campaign.updatedAt ? [{ label: "Last changed", value: formatWorkspaceDateTime(campaign.updatedAt) }] : []),
                        ]} />
                    </Section>
                    {viaAccount && canTestCampaign(campaign) ? (
                        <Section title={`Send a test to one of my ${recordWord(records, false)}`}>
                            <div className="space-y-1.5">
                                <Label htmlFor="campaign-test-lead">{records === "OPPORTUNITIES" ? "Opportunity" : "Lead"}</Label>
                                <div className="flex min-w-0 flex-wrap gap-2">
                                    <RecordPicker id="campaign-test-lead" className="min-w-0 flex-1 basis-48" entity={records === "OPPORTUNITIES" ? "opportunity" : "lead"} value={testLead?.id ?? null} placeholder={records === "OPPORTUNITIES" ? "Find an opportunity" : "Find a lead"} disabled={busy !== null} describedBy="campaign-test-lead-help" onChange={(_, record) => setTestLead(record)} />
                                    <Button variant="outline" disabled={!testLead || busy !== null} isLoading={busy === "test"} onClick={() => void sendLeadTest()}>Send test</Button>
                                </div>
                                <p id="campaign-test-lead-help" className="text-xs text-muted-foreground">{testSendNote(records)}</p>
                            </div>
                        </Section>
                    ) : viaAccount ? (
                        !ended ? <Section title="Trying it first"><p className="text-sm text-muted-foreground">To see the template on a phone, send it to yourself from a WhatsApp chat. Edit, then Preview, shows it with real values and how many {recordWord(records, false)} get it.</p></Section> : null
                    ) : !ended ? (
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
            </div>}
        </div>
    );
}
