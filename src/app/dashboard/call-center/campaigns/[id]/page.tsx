"use client";
import { ModuleGate } from "@/components/common/module-gate";

import { PAGE_NARROW } from "@/components/layout/page-width";
import { cn } from "@/lib/utils";
import { humanizeEnum } from "@/lib/display/status";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import { PhoneCall, SkipForward } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { campaignRecordHref } from "@/lib/call-campaign-link";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { LogCallOutcomeDialog } from "@/components/telephony/log-call-outcome-dialog";
import { CallScriptPanel } from "@/components/telephony/call-script-panel";
import { CampaignPerson, type CampaignRecord } from "@/components/telephony/campaign-person";
import { CampaignRun } from "@/components/telephony/campaign-run";
import type { DiallerMode } from "@/lib/campaign-dialler";

type Campaign = { name: string; status: string; description?: string | null; dispositionGroupId: string | null; dialler?: DiallerMode; diallerPause?: number };

type NextCall = {
    member: { id: string; leadId: string | null; opportunityId: string | null; attempts: number };
    /** null: a lead or opportunity this person can't open; it is called without showing the number. */
    record: CampaignRecord | null;
} | null;

function CallCampaignWorkspacePageContent() {
    const params = useParams();
    const campaignId = params.id as string;
    const [current, setCurrent] = useState<NextCall>(null);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [showLogOutcome, setShowLogOutcome] = useState(false);
    // Set when the server refuses this call's outcome: it is with someone else by now (another agent took
    // it after its retry time). The Disposition button goes, and the reason is shown in its place.
    const [refused, setRefused] = useState<string | null>(null);
    const [campaign, setCampaign] = useState<Campaign | null>(null);
    // Until it is known how the calls start, neither way of starting is shown.
    const [asked, setAsked] = useState(false);
    const dispositionGroupId = campaign?.dispositionGroupId ?? null;
    const { call, calling } = useClickToCall();

    const loadCampaign = useCallback(() => {
        apiFetch<Campaign>(`/call-campaigns/${campaignId}`)
            .then((data) => setCampaign(data ?? null))
            .catch(() => undefined)
            .finally(() => setAsked(true));
    }, [campaignId]);
    useEffect(loadCampaign, [loadCampaign]);

    const getNext = async () => {
        setLoading(true);
        setFetchError(null);
        setRefused(null);
        try {
            const next = await apiFetch<NextCall>(`/call-campaigns/${campaignId}/next-call`, { method: "POST" });
            if (!next) {
                toast.success("No more calls due right now");
            }
            setCurrent(next);
        } catch (error: any) {
            setFetchError(error?.message || "The next call couldn't be loaded.");
        } finally {
            setLoading(false);
        }
    };

    const placeCall = () => {
        if (!current) return;
        const phone = current.member.leadId ? current.record?.phone : current.record?.lead?.phone;
        // A hidden number (field permissions) is called by record; the server dials it.
        call(phone, { leadId: current.member.leadId ?? undefined, opportunityId: current.member.opportunityId ?? undefined, label: current.record?.name || current.record?.title || null, track: false });
    };

    return (
        <div className={cn(PAGE_NARROW, "space-y-4")}>
            {/* The campaign's name and status (UI/UX plan §5.14; the title was always "Call Campaign Workspace"). */}
            <PageHeader
                title={campaign?.name ?? "Calling campaign"}
                description={campaign?.description || (campaign?.dialler && campaign.dialler !== "MANUAL" ? "Start calling, then save the outcome of each call." : "Get the next record due, call, then log the outcome.")}
                meta={campaign ? <Badge tone={campaign.status === "ACTIVE" ? "success" : "neutral"}>{humanizeEnum(campaign.status)}</Badge> : undefined}
                backHref="/dashboard/call-center"
                backLabel="Call center"
            />
            {campaign && campaign.status !== "ACTIVE" ? (
                <p role="status" className="rounded-lg border bg-muted px-3 py-2 text-sm">This campaign isn&apos;t active, so there are no calls to take. An admin can start it from Settings › Calling › Call campaigns.</p>
            ) : null}

            {fetchError && <ErrorState description={fetchError} onRetry={getNext} />}
            {!asked ? (
                <Card className="p-4 text-center text-sm text-muted-foreground">Loading…</Card>
            ) : campaign?.dialler && campaign.dialler !== "MANUAL" ? (
                <CampaignRun campaignId={campaignId} campaign={{ status: campaign.status, dialler: campaign.dialler, diallerPause: campaign.diallerPause ?? 0, dispositionGroupId }} onStopped={loadCampaign} />
            ) : !current ? (
                <Card className="p-4 text-center">
                    <p className="mb-3 text-sm text-muted-foreground">Get the next record that&apos;s due for a call in this campaign.</p>
                    <Button isLoading={loading} disabled={campaign?.status !== undefined && campaign.status !== "ACTIVE"} onClick={getNext}>
                        <SkipForward className="size-4" />
                        Get next call
                    </Button>
                </Card>
            ) : (
                <Card className="p-4">
                    <CampaignPerson next={current} href={campaignRecordHref(campaignId, current.member)} />
                    <div className="mt-3 flex flex-wrap gap-2">
                        <Button disabled={calling} onClick={placeCall}>
                            <PhoneCall className="size-4" />
                            Call
                        </Button>
                        {refused ? null : (
                            <Button variant="outline" onClick={() => setShowLogOutcome(true)}>
                                Disposition
                            </Button>
                        )}
                        <Button variant="ghost" disabled={loading} onClick={getNext}>
                            <SkipForward className="size-4" />
                            Skip to next
                        </Button>
                    </div>
                    {refused ? <p role="status" className="mt-3 rounded-lg border bg-muted px-3 py-2 text-sm">{refused}</p> : null}
                </Card>
            )}

            {current && (
                <CallScriptPanel
                    recordType={current.member.leadId ? "LEAD" : "OPPORTUNITY"}
                    recordId={(current.member.leadId ?? current.member.opportunityId)!}
                    campaignId={campaignId}
                />
            )}

            {current && !refused && (
                <LogCallOutcomeDialog
                    open={showLogOutcome}
                    onClose={() => setShowLogOutcome(false)}
                    leadId={current.member.leadId}
                    opportunityId={current.member.opportunityId}
                    campaignMemberId={current.member.id}
                    restrictToGroupId={dispositionGroupId}
                    onLogged={() => {
                        setShowLogOutcome(false);
                        setCurrent(null);
                    }}
                    onRefused={(message) => {
                        setShowLogOutcome(false);
                        setRefused(message);
                    }}
                />
            )}
        </div>
    );
}

export default function CallCampaignWorkspacePage() {
    return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><CallCampaignWorkspacePageContent /></ModuleGate>;
}
