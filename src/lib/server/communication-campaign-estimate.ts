import { withTransaction } from "@/lib/db/transaction";
import { CampaignServiceError, getCampaign, type CampaignUser } from "@/lib/server/communication-campaigns";
import { previewAudience } from "@/lib/server/communication-audiences";
import { findPriceVersion, loadCreditAccount } from "@/lib/server/comm-credits";
import { getAvailableCreditsNow } from "@/lib/server/comm-credit-admin";
import { buildCampaignEstimate, type CampaignEstimate } from "@/lib/communication-campaigns/estimate";
import type { CampaignAudienceInput } from "@/lib/communication-campaigns/schemas";

// Communications P3 WP-3G (built with WP-3O; no API existed): the dry run and cost estimate for one engine
// email campaign, from its current draft. READ-ONLY: it writes nothing, reserves no credit, freezes nothing
// and sends nothing.
//
//   1. the campaign, through WP-3A's read (feature keys, an email campaign right, MARKETING, this workspace);
//   2. eligibility through WP-3D's audience preview (exact record count under the caller's record scope,
//      the breakdown over the first records, field permissions checked; "Email campaigns: Manage" and its
//      rate limit apply, so approvers get FORBIDDEN here);
//   3. the credit account, the price version in force now (WP-I findPriceVersion) and the balance
//      available now (WP-L getAvailableCreditsNow), in the person's workspace transaction;
//   4. the pure calculation (estimate.ts): credits = 1 per recipient, the amount at the current price, the
//      balance check, cap and budget problems, the A/B allocation.
//
// Amounts and the balance number are shown to workspace admins only (the credits views are Tenant Admin
// views); everyone with the right sees whether the balance is enough.

export type CampaignEstimateResponse = CampaignEstimate & { campaignId: string; lockVersion: number; generatedAt: string };

/** At most four templates are field-checked by the preview (its schema); variant A's comes first. */
function templatesOf(campaign: { templateId: string | null; abTest: { variants?: Array<{ templateId: string | null }> } | null }): string[] {
  const ids = [campaign.templateId, ...(campaign.abTest?.variants ?? []).map(variant => variant.templateId)].filter((value): value is string => !!value);
  return [...new Set(ids)].slice(0, 4);
}

export async function estimateCampaign(user: CampaignUser, campaignId: string, now = new Date()): Promise<CampaignEstimateResponse> {
  const { campaign } = await getCampaign(user, campaignId);
  const audience = campaign.audience as CampaignAudienceInput | null;
  if (!audience) throw new CampaignServiceError("VALIDATION_FAILED", { errors: ["AUDIENCE_REQUIRED"] });
  const preview = await previewAudience(user, {
    source: audience,
    templateIds: templatesOf(campaign),
    ...(campaign.subject ? { subject: campaign.subject } : {}),
    ...(campaign.body ? { body: campaign.body } : {}),
    ...(campaign.purposeKey ? { purposeKey: campaign.purposeKey } : {}),
    samples: 0,
  }, now);
  const tenantId = user.tenantId!;
  const credits = await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async tx => {
    const account = await loadCreditAccount(tx, tenantId);
    const price = account ? await findPriceVersion(tx, tenantId, account.currency, now) : null;
    const availableNow = account ? await getAvailableCreditsNow(tx, tenantId) : null;
    return {
      accountConfigured: !!account,
      currency: account?.currency ?? null,
      price: price ? { id: price.id, unitPriceMinor: String(price.unitPriceMinor), unitCredits: Number(price.unitCredits), scope: price.scope } : null,
      availableNow,
    };
  });
  const estimate = buildCampaignEstimate({
    preview,
    campaign: {
      audiencePolicy: campaign.audiencePolicy ?? null,
      maxRecipients: campaign.maxRecipients ?? null,
      budgetCredits: campaign.budgetCredits ?? null,
      abTest: campaign.abTest ? { testPercent: campaign.abTest.testPercent, variantCount: (campaign.abTest.variants?.length ?? 0) + 1 } : null,
    },
    credits,
    showMoney: user.isTenantAdmin === true,
  });
  return { ...estimate, campaignId: campaign.id, lockVersion: campaign.lockVersion, generatedAt: now.toISOString() };
}
