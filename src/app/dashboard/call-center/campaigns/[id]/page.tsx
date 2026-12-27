"use client";
import { ModuleGate } from "@/components/common/module-gate";

import { PAGE_NARROW } from "@/components/layout/page-width";
import { cn } from "@/lib/utils";
import { humanizeEnum } from "@/lib/display/status";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { CLOSED_LEAD, CLOSED_OPPORTUNITY } from "@/lib/closed-links";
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
import { PhoneText } from "@/components/common/phone-text";

type CampaignRecord = {
    id: string;
    name?: string;
    title?: string;
    leadName?: string | null;
    phone?: string | null;
    phoneHidden?: boolean;
    lead?: { phone?: string | null; phoneHidden?: boolean };
    /** An opportunity whose lead this person can't open: it is called without showing the number. */
    closedLead?: { canBeCalled: boolean };
};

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
    const [dispositionGroupId, setDispositionGroupId] = useState<string | null>(null);
    const [campaign, setCampaign] = useState<{ name: string; status: string; description?: string | null } | null>(null);
    const { call, calling } = useClickToCall();

    useEffect(() => {
        apiFetch<{ dispositionGroupId: string | null; name: string; status: string; description?: string | null }>(`/call-campaigns/${campaignId}`)
            .then((data) => { setDispositionGroupId(data?.dispositionGroupId ?? null); setCampaign(data ?? null); })
            .catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [campaignId]);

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

    const recordLabel = current?.record?.name || current?.record?.leadName || current?.record?.title || (current?.member.leadId ? CLOSED_LEAD : CLOSED_OPPORTUNITY);
    const recordHref = current ? campaignRecordHref(campaignId, current.member) : null;

    return (
        <div className={cn(PAGE_NARROW, "space-y-4")}>
            {/* The campaign's name and status (UI/UX plan §5.14; the title was always "Call Campaign Workspace"). */}
            <PageHeader
                title={campaign?.name ?? "Calling campaign"}
                description={campaign?.description || "Get the next record due, call, then log the outcome."}
                meta={campaign ? <Badge tone={campaign.status === "ACTIVE" ? "success" : "neutral"}>{humanizeEnum(campaign.status)}</Badge> : undefined}
                backHref="/dashboard/call-center"
                backLabel="Call center"
            />
            {campaign && campaign.status !== "ACTIVE" ? (
                <p role="status" className="rounded-lg border bg-muted px-3 py-2 text-sm">This campaign isn&apos;t active, so there are no calls to take. An admin can start it from Settings › Calling › Call campaigns.</p>
            ) : null}

            {fetchError && <ErrorState description={fetchError} onRetry={getNext} />}
            {!current ? (
                <Card className="p-4 text-center">
                    <p className="mb-3 text-sm text-muted-foreground">Get the next record that&apos;s due for a call in this campaign.</p>
                    <Button isLoading={loading} disabled={campaign?.status !== undefined && campaign.status !== "ACTIVE"} onClick={getNext}>
                        <SkipForward className="size-4" />
                        Get next call
                    </Button>
                </Card>
            ) : (
                <Card className="p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        {recordHref ? (
                            <Link href={recordHref} className="min-w-0 break-words text-lg font-semibold hover:underline">
                                {recordLabel}
                            </Link>
                        ) : (
                            <span className="min-w-0 break-words text-lg font-semibold">{recordLabel}</span>
                        )}
                        <Badge variant="outline">Attempt {current.member.attempts}</Badge>
                    </div>
                    <p className="text-sm text-muted-foreground">{(current.record?.phone || current.record?.lead?.phone) ? <PhoneText value={current.record?.phone || current.record?.lead?.phone} /> : (!current.record || current.record.phoneHidden || current.record.lead?.phoneHidden || current.record.closedLead?.canBeCalled) ? "Phone number hidden" : "No phone on record"}</p>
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
