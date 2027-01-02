"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { PageTabs } from "@/components/common/page-tabs";
import { Section } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { CHANNELS, type Campaign, type Channel } from "@/components/marketing/campaign-shared";
import { CostsPanel } from "@/components/marketing/costs-panel";
import { JourneysPanel } from "@/components/marketing/journeys-panel";
import { marketingTabs, movedCampaignAddress, type AreaTab } from "@/components/marketing/marketing-area";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SendAgainButton } from "@/components/communications/send-again-button";
import { outboxStatusLabel } from "@/lib/communication-copy/codes";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { CAMPAIGN_CHANNEL_LABELS, type CampaignChannel } from "@/lib/campaign-directory";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { humanizeEnum } from "@/lib/display/status";
import { canSeeJourneys, canUseMessageCampaigns, marketingAreaTitle } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";

// Marketing & automation › Journeys & costs. Campaigns are in Communications › Campaigns (Q3); this page
// keeps journeys, what campaigns cost, message senders and opt-outs, and the delivery queue.
export default function MarketingPage() {
    const router = useRouter();
    const { user } = useAuth();
    const marketingEnabled = useModuleEnabled("MARKETING");
    const journeysEnabled = useModuleEnabled("JOURNEY_ORCHESTRATION");
    const journeys = canSeeJourneys(user as any, journeysEnabled);
    const messages = canUseMessageCampaigns(user as any, marketingEnabled);
    const tabs = marketingTabs({ journeys, messages });
    const [tab, setTab] = useUrlState<AreaTab>("tab", tabs[0]?.value ?? "journeys", { allowed: tabs.map((item) => item.value) });
    const [moving, setMoving] = useState(false);

    useEffect(() => {
        const next = movedCampaignAddress(window.location.search);
        if (!next) return;
        setMoving(true);
        router.replace(next);
    }, [router]);

    const title = marketingAreaTitle({ journeys, messages }) ?? "Journeys";
    if (!user || moving) return <div className={PAGE_WIDE}><PageHeader title={title} /><TableSkeleton rows={4} columns={4} hasToolbar={false} /></div>;
    if (!tabs.length) {
        return <div className={PAGE_WIDE}><PageHeader title={title} />{marketingEnabled || journeysEnabled
            ? <ErrorState kind="permission" description="Journeys need “Marketing journeys: Read” in your role, and costs are for workspace admins. A workspace admin can change this in Settings › Roles & permissions." />
            : <ErrorState kind="module" title="Marketing isn't turned on" description="A workspace admin can turn on Marketing or Journeys in Settings › Modules." />}</div>;
    }
    return (
        <div className={`@container/marketing ${PAGE_WIDE} space-y-4`}>
            <PageHeader
                title={title}
                description={journeys && messages ? "Journeys that move people along over time, and what your campaigns cost." : journeys ? "Journeys that move people along over time." : "What your campaigns cost, message senders and delivery."}
                secondaryActions={messages ? <Button asChild variant="outline"><HoverLink href="/dashboard/communications/campaigns">Open campaigns</HoverLink></Button> : undefined}
            />
            {tabs.length > 1 ? <PageTabs label="Marketing" tabs={tabs} value={tab} onChange={setTab} /> : null}
            <div role={tabs.length > 1 ? "tabpanel" : undefined} aria-labelledby={tabs.length > 1 ? `tab-${tab}` : undefined} className="min-w-0">
                {tab === "journeys" && journeys ? <JourneysPanel /> : null}
                {tab === "costs" && messages ? <CostsTab journeysEnabled={journeysEnabled} /> : null}
                {tab === "compliance" && messages ? <SendersTab /> : null}
                {tab === "analytics" && messages ? <DeliveryTab /> : null}
            </div>
        </div>
    );
}

// One request per tab, only when it is opened.
function useRows<T>(path: string) {
    const [rows, setRows] = useState<T[] | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(async () => {
        setFailed(false);
        try {
            const data = await apiFetch<T[]>(path);
            setRows(Array.isArray(data) ? data : []);
        } catch {
            setFailed(true);
        }
    }, [path]);
    useEffect(() => { void load(); }, [load]);
    return { rows, failed, load };
}

const channelLabel = (channel: string) => CAMPAIGN_CHANNEL_LABELS[channel as CampaignChannel] ?? humanizeEnum(channel);

function CostsTab({ journeysEnabled }: { journeysEnabled: boolean }) {
    const { rows, failed, load } = useRows<Campaign>("/marketing/campaigns");
    if (failed) return <ErrorState description="The costs couldn't be loaded." onRetry={load} />;
    if (!rows) return <TableSkeleton rows={4} columns={4} hasToolbar={false} />;
    return <CostsPanel campaigns={rows} journeysEnabled={journeysEnabled} />;
}

function SendersTab() {
    const senders = useRows<{ id: string; channel: string; name: string; address: string; isVerified?: boolean }>("/communications/senders");
    const optOuts = useRows<{ id: string; channel: string; address: string; reason?: string | null }>("/communications/suppressions");
    const [address, setAddress] = useState("");
    const [channel, setChannel] = useState<Channel>("EMAIL");
    const [saving, setSaving] = useState(false);

    const add = async () => {
        if (!address.trim() || saving) return;
        setSaving(true);
        try {
            await apiFetch("/communications/suppressions", { method: "POST", body: JSON.stringify({ channel, address, reason: "Manual suppression" }) });
            toast.success("Address added. It won't get marketing messages.");
            setAddress("");
            await optOuts.load();
        } catch {
            toast.error("The address couldn't be added");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="grid min-w-0 gap-4 lg:grid-cols-2">
            <Section title="Senders">
                {senders.failed ? <ErrorState variant="inline" description="The senders couldn't be loaded." onRetry={senders.load} />
                    : !senders.rows ? <p role="status" className="text-sm text-muted-foreground">Loading…</p>
                        : senders.rows.length === 0 ? <EmptyState variant="inline" title="No senders yet" description="Senders are added with the sending provider in Settings › Integrations." />
                            : (
                                <Table>
                                    <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Channel</TableHead><TableHead>Address</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
                                    <TableBody>{senders.rows.map((sender) => (
                                        <TableRow key={sender.id}><TableCell>{sender.name}</TableCell><TableCell>{channelLabel(sender.channel)}</TableCell><TableCell>{sender.address}</TableCell><TableCell><Badge tone={sender.isVerified ? "success" : "warning"}>{sender.isVerified ? "Verified" : "Not verified"}</Badge></TableCell></TableRow>
                                    ))}</TableBody>
                                </Table>
                            )}
            </Section>
            <Section title="Opted out" description="These addresses don't get marketing messages.">
                <form className="mb-3 flex min-w-0 flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); void add(); }}>
                    <Select value={channel} onValueChange={(value) => setChannel(value as Channel)}>
                        <SelectTrigger className="w-32" aria-label="Channel"><SelectValue /></SelectTrigger>
                        <SelectContent>{CHANNELS.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
                    </Select>
                    <Input aria-label="Email or phone number to opt out" className="min-w-0 flex-1 basis-40" value={address} onChange={(event) => setAddress(event.target.value)} placeholder={channel === "EMAIL" ? "Email address" : "Phone number"} />
                    <Button type="submit" variant="outline" isLoading={saving} disabled={!address.trim() || saving}><ShieldCheck className="size-4" />Add</Button>
                </form>
                {optOuts.failed ? <ErrorState variant="inline" description="The opt-outs couldn't be loaded." onRetry={optOuts.load} />
                    : !optOuts.rows ? <p role="status" className="text-sm text-muted-foreground">Loading…</p>
                        : optOuts.rows.length === 0 ? <p className="text-sm text-muted-foreground">Nobody has opted out.</p>
                            : <>
                                <Table>
                                    <TableHeader><TableRow><TableHead>Address</TableHead><TableHead>Channel</TableHead><TableHead>Reason</TableHead></TableRow></TableHeader>
                                    <TableBody>{optOuts.rows.slice(0, 10).map((item) => <TableRow key={item.id}><TableCell>{item.address}</TableCell><TableCell>{channelLabel(item.channel)}</TableCell><TableCell>{item.reason ? humanizeEnum(item.reason) : "—"}</TableCell></TableRow>)}</TableBody>
                                </Table>
                                {optOuts.rows.length > 10 ? <p className="mt-2 text-xs text-muted-foreground">Showing 10 of {optOuts.rows.length.toLocaleString()}.</p> : null}
                            </>}
            </Section>
        </div>
    );
}

const DELIVERY_TONES: Record<string, "success" | "info" | "danger" | "warning" | "neutral"> = { SENT: "success", DELIVERED: "success", QUEUED: "info", SENDING: "info", UNKNOWN_ACCEPTANCE: "warning", FAILED: "danger", SUPPRESSED: "warning" };

function DeliveryTab() {
    const { rows, failed, load } = useRows<{ id: string; channel: string; recipient: string; status: string; sourceType?: string | null; updatedAt?: string; canSendAgain?: boolean }>("/communications/outbox?limit=50");
    if (failed) return <ErrorState description="The delivery queue couldn't be loaded." onRetry={load} />;
    if (!rows) return <TableSkeleton rows={5} columns={5} hasToolbar={false} />;
    if (!rows.length) return <EmptyState title="Nothing sent yet" description="The latest messages from campaigns, journeys and automations appear here." />;
    return (
        <Section title="Latest messages" description="The 50 most recent, from campaigns, journeys and automations.">
            <Table>
                <TableHeader><TableRow><TableHead>Recipient</TableHead><TableHead>Channel</TableHead><TableHead>Status</TableHead><TableHead>From</TableHead><TableHead>Updated</TableHead></TableRow></TableHeader>
                <TableBody>{rows.map((item) => (
                    <TableRow key={item.id}><TableCell>{item.recipient}</TableCell><TableCell>{channelLabel(item.channel)}</TableCell><TableCell><div className="flex flex-wrap items-center gap-2"><Badge tone={DELIVERY_TONES[item.status] ?? "neutral"}>{outboxStatusLabel(item.status)}</Badge>{item.canSendAgain ? <SendAgainButton messageId={item.id} name={item.recipient} onDone={load} /> : null}</div></TableCell><TableCell>{item.sourceType ? humanizeEnum(item.sourceType) : "—"}</TableCell><TableCell>{item.updatedAt ? formatWorkspaceDateTime(item.updatedAt) : "—"}</TableCell></TableRow>
                ))}</TableBody>
            </Table>
        </Section>
    );
}
