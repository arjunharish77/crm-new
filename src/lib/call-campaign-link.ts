// A lead or opportunity opened from a call campaign keeps the campaign in its address, so the record's page
// shows the campaign's own script, as the campaign's page does (also after a reload, and on every tab).
export const CALL_CAMPAIGN_PARAM = "callCampaign";

export function campaignRecordHref(campaignId: string, member: { leadId: string | null; opportunityId: string | null }): string | null {
  const page = member.leadId ? `leads/${member.leadId}` : member.opportunityId ? `opportunities/${member.opportunityId}` : null;
  return page && `/dashboard/${page}?${CALL_CAMPAIGN_PARAM}=${encodeURIComponent(campaignId)}`;
}
