"use client";
import { ModuleGate } from "@/components/common/module-gate";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { humanizeEnum } from "@/lib/display/status";
import { Card } from "@/components/ui/card";
import { Section } from "@/components/common/section";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type CampaignAnalytics = {
    total: number;
    byStatus: Record<string, number>;
    completed: number;
    exhausted: number;
    doNotCall: number;
    reached: number;
    contactRate: number;
    avgAttempts: number;
    dispositionBreakdown: Array<{ outcomeName: string; count: number }>;
};

function CallCampaignAnalyticsPageContent() {
    const params = useParams();
    const campaignId = params.id as string;
    const [analytics, setAnalytics] = useState<CampaignAnalytics | null>(null);
    const [name, setName] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);

    const load = () => {
        setLoading(true);
        setFailed(false);
        apiFetch<CampaignAnalytics>(`/call-campaigns/${campaignId}/analytics`)
            .then(setAnalytics)
            .catch(() => setFailed(true))
            .finally(() => setLoading(false));
    };
    useEffect(() => {
        load();
        apiFetch<{ name: string }>(`/call-campaigns/${campaignId}`).then((data) => setName(data?.name ?? null)).catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [campaignId]);

    // A header and a way back, and a load error that says so (UI/UX plan §5.14).
    const header = <PageHeader title={name ? `${name}: results` : "Campaign results"} description="How the campaign's calls turned out." backHref="/dashboard/settings/calling/campaigns" backLabel="Call campaigns" />;
    if (loading) return <>{header}<TableSkeleton rows={3} columns={4} hasToolbar={false} /></>;
    if (failed || !analytics) return <>{header}<ErrorState description="The campaign's results couldn't be loaded." onRetry={load} /></>;

    return (
        <div className="space-y-3">
            {header}

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Card className="p-3 text-center">
                    <p className="text-xl font-bold">{analytics.total}</p>
                    <p className="text-xs text-muted-foreground">People in the campaign</p>
                </Card>
                <Card className="p-3 text-center">
                    <p className="text-xl font-bold">{analytics.contactRate}%</p>
                    <p className="text-xs text-muted-foreground">Reached ({analytics.reached} answered)</p>
                </Card>
                <Card className="p-3 text-center">
                    <p className="text-xl font-bold">{analytics.avgAttempts}</p>
                    <p className="text-xs text-muted-foreground">Average attempts</p>
                </Card>
                <Card className="p-3 text-center">
                    <p className="text-xl font-bold">{analytics.doNotCall}</p>
                    <p className="text-xs text-muted-foreground">Do not call</p>
                </Card>
            </div>

            <p className="text-xs text-muted-foreground">Reached counts people who answered a call and talked. A call nobody answered isn&apos;t counted, also when an outcome was saved for it.</p>

            {/* The two breakdowns side by side, as plain tables. */}
            <div className="grid gap-4 md:grid-cols-2">
                <Section title="By status" className="border-b-0 py-0">
                    <div className="overflow-hidden rounded-lg border bg-card">
                        <Table exportName="Campaign members by status">
                            <TableHeader><TableRow><TableHead>Status</TableHead><TableHead className="text-right">People</TableHead></TableRow></TableHeader>
                            <TableBody>
                                {Object.entries(analytics.byStatus).map(([status, count]) => (
                                    <TableRow key={status}><TableCell className="w-full">{humanizeEnum(status)}</TableCell><TableCell className="text-right">{count}</TableCell></TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                </Section>
                <Section title="Outcomes" className="border-b-0 py-0">
                    {analytics.dispositionBreakdown.length === 0 ? (
                        <p className="rounded-lg border bg-card p-3 text-sm text-muted-foreground">No outcomes logged for this campaign yet.</p>
                    ) : (
                        <div className="overflow-hidden rounded-lg border bg-card">
                            <Table exportName="Campaign outcomes">
                                <TableHeader><TableRow><TableHead>Outcome</TableHead><TableHead className="text-right">Calls</TableHead></TableRow></TableHeader>
                                <TableBody>
                                    {analytics.dispositionBreakdown.map((row) => (
                                        <TableRow key={row.outcomeName}><TableCell className="w-full">{row.outcomeName}</TableCell><TableCell className="text-right">{row.count}</TableCell></TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    )}
                </Section>
            </div>
        </div>
    );
}

export default function CallCampaignAnalyticsPage() {
    return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><CallCampaignAnalyticsPageContent /></ModuleGate>;
}
