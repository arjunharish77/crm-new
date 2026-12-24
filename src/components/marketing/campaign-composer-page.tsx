"use client";

import { useState } from "react";
import { ErrorState } from "@/components/common/error-state";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { NewCampaignChoices } from "@/components/communications/campaigns/new-campaign-dialog";
import { CAMPAIGNS_PATH } from "@/components/communications/campaigns/types";
import { CAMPAIGN_ACCESS_HELP, useCampaignAccess } from "@/components/communications/campaigns/use-campaign-access";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_NARROW } from "@/components/layout/page-width";
import { CampaignComposer } from "@/components/marketing/campaign-composer";
import type { Channel } from "@/components/marketing/campaign-shared";
import { CAMPAIGN_CHANNEL_LABELS } from "@/lib/campaign-directory";
import { newCampaignOptions } from "@/lib/navigation-access";

// Writing a WhatsApp, SMS or older email campaign: a new one (campaignId null) or an existing one. A new
// one needs its channel (owner decision Q3, 23 Dec 2026); without it the channel is asked for first.
export function CampaignComposerPage({ campaignId, channel = null }: { campaignId: string | null; channel?: Channel | null }) {
    const { access, loaded } = useCampaignAccess();
    // A new campaign gets an id once it is saved; Back then goes to its page.
    const [savedId, setSavedId] = useState<string | null>(campaignId);
    const messageChannels = newCampaignOptions(access).filter((option) => option.href.startsWith("/dashboard/marketing/")).map((option) => option.channel);
    const canWrite = !!campaignId || (!!channel && messageChannels.includes(channel));
    return (
        <div className="@container/marketing min-w-0 space-y-4">
            <PageHeader
                title={campaignId ? "Edit campaign" : channel ? `New ${channel === "EMAIL" ? "email" : CAMPAIGN_CHANNEL_LABELS[channel]} campaign` : "New campaign"}
                description="A draft saves itself. Nothing is sent until it's approved and launched."
                backHref={savedId ? `/dashboard/marketing/campaigns/${encodeURIComponent(savedId)}` : CAMPAIGNS_PATH}
                backLabel={savedId ? "Campaign" : "Campaigns"}
            />
            {!loaded ? <FormSkeleton rows={5} />
                : !access.messages ? <ErrorState kind="permission" description={CAMPAIGN_ACCESS_HELP.createMessages} />
                    : canWrite ? <CampaignComposer key={campaignId ?? "new"} campaignId={campaignId} channel={channel} onSaved={setSavedId} />
                        : <section aria-labelledby="choose-channel" className={PAGE_NARROW}><h2 id="choose-channel" className="mb-3 text-base font-semibold">Which channel is it for?</h2><NewCampaignChoices access={access} /></section>}
        </div>
    );
}
