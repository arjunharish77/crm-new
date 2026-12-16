"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { CampaignComposer } from "@/components/communications/campaigns/campaign-composer";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { CAMPAIGNS_PATH, apiProblem, type CampaignView } from "@/components/communications/campaigns/types";

// Communications › Campaigns › Edit (P3 WP-3O): the composer on a saved campaign. A material change to a
// submitted, approved or scheduled campaign sends it back to draft (its approval is dropped, WP-3H).
export default function EditEmailCampaignPage() {
  const params = useParams<{ id: string }>();
  const id = String(params?.id ?? "");
  const [campaign, setCampaign] = useState<CampaignView | null>(null);
  const [failed, setFailed] = useState<{ kind: "error" | "permission"; message: string } | null>(null);
  const load = useCallback(async () => {
    setFailed(null);
    try {
      setCampaign((await apiFetch<{ campaign: CampaignView }>(`/communications/campaigns/${encodeURIComponent(id)}`)).campaign);
    } catch (error) {
      setFailed({ kind: (error as { status?: number })?.status === 403 ? "permission" : "error", message: apiProblem(error, "The campaign couldn't be loaded.").message });
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);
  const back = `${CAMPAIGNS_PATH}/${encodeURIComponent(id)}`;
  const header = <PageHeader title={campaign ? `Edit: ${campaign.name}` : "Edit email campaign"} backHref={back} backLabel="Campaign" />;
  if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState kind={failed.kind} description={failed.message} onRetry={failed.kind === "error" ? load : undefined} /></div>;
  if (!campaign) return <div className="min-w-0 space-y-4">{header}<FormSkeleton rows={5} /></div>;
  return (
    <div className="min-w-0 space-y-4">
      {header}
      <CampaignComposer key={campaign.id} campaign={campaign} />
    </div>
  );
}
