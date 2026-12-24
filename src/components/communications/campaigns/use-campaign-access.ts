"use client";

import { useMemo } from "react";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useCommunicationsAccess } from "@/hooks/use-communications-access";
import { campaignAreaAccess, type CampaignAreaAccess } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";

// What this person can do in the Campaigns area, for the pages that must say no before they show a
// form (UI review 23 Dec 2026, B5). `loaded` is false until the email rights are known.
export function useCampaignAccess(): { access: CampaignAreaAccess; loaded: boolean } {
  const { user } = useAuth();
  const marketingEnabled = useModuleEnabled("MARKETING");
  const { access: email, loaded } = useCommunicationsAccess();
  const access = useMemo(() => campaignAreaAccess(user as any, { marketingEnabled, email }), [user, marketingEnabled, email]);
  return { access, loaded: loaded && !!user };
}

/** Who can give access to campaigns, in the words every campaign page uses. */
export const CAMPAIGN_ACCESS_HELP = {
  view: "A workspace admin can give you “Email campaigns: Manage” or “Approve” in Settings › Roles & permissions. WhatsApp and SMS campaigns are for workspace admins.",
  createEmail: "Creating email campaigns needs “Email campaigns: Manage”. A workspace admin can give it in Settings › Roles & permissions.",
  createMessages: "WhatsApp and SMS campaigns are for workspace admins. Ask one to create the campaign or to make you an admin.",
} as const;
