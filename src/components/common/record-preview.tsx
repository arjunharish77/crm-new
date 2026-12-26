'use client';

import React, { useEffect, useState } from 'react';
import { ExternalLink, Pencil } from 'lucide-react';
import Link from 'next/link';
import {
    Sheet,
    SheetContent,
    SheetHeader,
    SheetTitle,
} from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { apiFetch } from '@/lib/api';
import { useAbortableRequest } from '@/hooks/use-abortable-request';
import { toast } from 'sonner';
import { Activity } from '@/types/activities';
import type { Lead } from '@/types/leads';
import { LeadContactCard } from '@/components/leads/lead-contact-card';
import { Timeline } from '@/components/timeline/timeline';

// The Leads list's quick preview. Lead only: the opportunity and activity variants it used to
// offer were never built and nothing used them.
interface RecordPreviewProps {
    isOpen: boolean;
    onClose: () => void;
    entityId: string | null;
    // Opens the page's own Edit lead dialog. Without it there is no Edit button.
    onEdit?: (lead: Lead) => void;
}

export function RecordPreview({ isOpen, onClose, entityId, onEdit }: RecordPreviewProps) {
    const [data, setData] = useState<any>(null);
    const [loading, setLoading] = useState(false);
    const [activities, setActivities] = useState<Activity[]>([]);

    // Another record's answer never lands in this one's window.
    const nextSignal = useAbortableRequest();
    useEffect(() => {
        const signal = nextSignal();
        if (isOpen && entityId) {
            loadData(signal);
        } else {
            setData(null);
            setActivities([]);
        }
    }, [isOpen, entityId]);

    const loadData = async (signal: AbortSignal) => {
        if (!entityId) return;
        setLoading(true);
        try {
            const leadData = await apiFetch(`/leads/${entityId}`, { signal });
            setData(leadData);
            const filter = { logic: 'AND', conditions: [{ field: 'leadId', operator: 'equals', value: entityId }] };
            const acts: any = await apiFetch(`/activities?filters=${JSON.stringify(filter)}&limit=100`, { signal });
            setActivities(acts.data || []);
        } catch (error) {
            if (!signal.aborted) toast.error("The details couldn't be loaded");
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    };

    return (
        <Sheet open={isOpen} onOpenChange={(next) => !next && onClose()}>
            <SheetContent className="w-full gap-0 overflow-y-auto p-0 sm:max-w-[500px] md:max-w-[600px]">
                <SheetHeader className="flex-row items-center justify-between gap-3 border-b p-4">
                    <SheetTitle className="text-base">
                        {loading ? 'Loading…' : data?.name || 'Record Preview'}
                    </SheetTitle>
                    {data && (
                        <Button variant="ghost" size="icon-sm" asChild>
                            <Link href={`/dashboard/leads/${data.id}`} title="Open Full View">
                                <ExternalLink className="size-4" />
                            </Link>
                        </Button>
                    )}
                </SheetHeader>

                <div className="flex-1 overflow-y-auto">
                    {loading ? (
                        <div className="p-5 text-center">
                            <p className="text-sm text-muted-foreground">Loading record details…</p>
                        </div>
                    ) : data ? (
                        <Tabs defaultValue="details">
                            <div className="px-4 pt-2">
                                <TabsList>
                                    <TabsTrigger value="details">Details</TabsTrigger>
                                    <TabsTrigger value="timeline">Timeline</TabsTrigger>
                                </TabsList>
                            </div>

                            <TabsContent value="details" className="flex flex-col gap-4 p-4">
                                <div>
                                    <p className="mb-2 text-xs font-medium text-muted-foreground">
                                        Primary Contact
                                    </p>
                                    <LeadContactCard lead={data} />
                                </div>

                                {data.company && (
                                    <div className="rounded-2xl border p-4">
                                        <p className="text-xs font-medium text-muted-foreground">Company</p>
                                        <p className="mt-1 text-base font-semibold">{data.company}</p>
                                    </div>
                                )}

                                <div className="flex justify-end gap-2 border-t pt-4">
                                    {onEdit ? (
                                        <Button variant="outline" onClick={() => onEdit(data)}>
                                            <Pencil className="size-4" />
                                            Edit
                                        </Button>
                                    ) : null}
                                    <Button asChild>
                                        <Link href={`/dashboard/leads/${data.id}`}>
                                            <ExternalLink className="size-4" />
                                            Full Details
                                        </Link>
                                    </Button>
                                </div>
                            </TabsContent>
                            <TabsContent value="timeline" className="p-4">
                                <Timeline activities={activities} />
                            </TabsContent>
                        </Tabs>
                    ) : (
                        <div className="p-5 text-center">
                            <p className="text-sm text-muted-foreground">No data found</p>
                        </div>
                    )}
                </div>
            </SheetContent>
        </Sheet>
    );
}
