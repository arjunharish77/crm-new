import { PageHeader } from "@/components/layout/page-header";
import { CampaignComposer } from "@/components/communications/campaigns/campaign-composer";
import { CAMPAIGNS_PATH } from "@/components/communications/campaigns/types";

// Communications › Campaigns › New (P3 WP-3O): a new email campaign draft. "Email campaigns: Manage".
export default function NewEmailCampaignPage() {
  return (
    <div className="min-w-0 space-y-4">
      <PageHeader title="New email campaign" backHref={CAMPAIGNS_PATH} backLabel="Email campaigns" description="Nothing is sent until the campaign is submitted, approved where a rule asks for it, and scheduled or sent." />
      <CampaignComposer campaign={null} />
    </div>
  );
}
