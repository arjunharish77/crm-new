"use client";

import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { PageHeader } from "@/components/layout/page-header";
import { CampaignComposer } from "@/components/communications/campaigns/campaign-composer";
import { CAMPAIGNS_PATH } from "@/components/communications/campaigns/types";
import { CAMPAIGN_ACCESS_HELP, useCampaignAccess } from "@/components/communications/campaigns/use-campaign-access";

// Communications › Campaigns › New (P3 WP-3O): a new email campaign draft. "Email campaigns: Manage".
// People without that right are told before a form is shown (UI review 23 Dec 2026, B5).
export default function NewEmailCampaignPage() {
  const { access, loaded } = useCampaignAccess();
  return (
    <div className="min-w-0 space-y-4">
      <PageHeader title="New email campaign" backHref={CAMPAIGNS_PATH} backLabel="Campaigns" description="Nothing is sent until the campaign is submitted, approved where a rule asks for it, and scheduled or sent." />
      {!loaded ? <TableSkeleton rows={4} columns={2} hasToolbar={false} />
        : access.emailManage ? <CampaignComposer campaign={null} />
          : <ErrorState kind="permission" description={CAMPAIGN_ACCESS_HELP.createEmail} />}
    </div>
  );
}
