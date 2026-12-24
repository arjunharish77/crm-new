import { MessageCampaignPage } from "@/components/marketing/message-campaign-page";

export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    return <MessageCampaignPage key={id} campaignId={id} />;
}
