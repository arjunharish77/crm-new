"use client";

import Link from "next/link";
import { CLOSED_LEAD, CLOSED_OPPORTUNITY } from "@/lib/closed-links";
import type { RunPerson } from "@/lib/campaign-dialler";
import { PhoneText } from "@/components/common/phone-text";
import { Badge } from "@/components/ui/badge";

export type CampaignRecord = {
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

/** Whom a campaign's call is for: the name, the number as this agent may see it, and which attempt it is. */
export function CampaignPerson({ next: { member, record }, href, newTab }: { next: RunPerson<CampaignRecord>; href: string | null; /** Where leaving the page would stop something. */ newTab?: boolean }) {
    const label = record?.name || record?.leadName || record?.title || (member.leadId ? CLOSED_LEAD : CLOSED_OPPORTUNITY);
    const phone = record?.phone || record?.lead?.phone;
    const hidden = !record || record.phoneHidden || record.lead?.phoneHidden || record.closedLead?.canBeCalled;
    return (
        <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
                {href ? (
                    <Link href={href} {...(newTab ? { target: "_blank", rel: "noopener" } : {})} className="min-w-0 break-words text-lg font-semibold hover:underline">
                        {label}{newTab ? <span className="sr-only"> (opens in a new tab)</span> : null}
                    </Link>
                ) : (
                    <span className="min-w-0 break-words text-lg font-semibold">{label}</span>
                )}
                <Badge variant="outline">Attempt {member.attempts}</Badge>
            </div>
            <p className="text-sm text-muted-foreground">{phone ? <PhoneText value={phone} /> : hidden ? "Phone number hidden" : "No phone on record"}</p>
        </div>
    );
}
