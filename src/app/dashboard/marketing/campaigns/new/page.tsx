import { CampaignComposerPage } from "@/components/marketing/campaign-composer-page";
import type { Channel } from "@/components/marketing/campaign-shared";

export default async function NewCampaignPage({ searchParams }: { searchParams: Promise<{ channel?: string | string[] }> }) {
    const { channel } = await searchParams;
    const known = channel === "EMAIL" || channel === "WHATSAPP" || channel === "SMS" ? channel as Channel : null;
    return <CampaignComposerPage key={known ?? "choose"} campaignId={null} channel={known} />;
}
