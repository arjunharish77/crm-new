import { canUseModule } from "@/lib/module-access";

type UserLike = Parameters<typeof canUseModule>[0] & { id?: string | null };

/** What the server lets this person do with a list itself: like a saved report, only its creator or an admin changes it. */
export function leadListRights(user: UserLike | null | undefined, list?: { createdBy?: string | null } | null) {
  const mine = !!user && !!list && (!!user.isTenantAdmin || !!user.isPlatformAdmin || (!!user.id && list.createdBy === user.id));
  return { rename: mine && canUseModule(user, "leads", "write"), remove: mine && canUseModule(user, "leads", "full") };
}

export type LeadListUse = "campaign" | "journey" | "callCampaign" | "automation" | "recommendedAction";
/** `names` only for an admin: others may not open what uses the list. */
export type LeadListUsage = Array<{ kind: LeadListUse; count: number; names: string[] }>;

const NOUNS: Record<LeadListUse, [string, string]> = {
  campaign: ["campaign", "campaigns"],
  journey: ["journey", "journeys"],
  callCampaign: ["call campaign", "call campaigns"],
  automation: ["automation", "automations"],
  recommendedAction: ["recommended action", "recommended actions"],
};

/** "2 campaigns (Diwali offer, Open day) and 1 automation". Null when nothing uses the list. */
export function describeLeadListUsage(usage: LeadListUsage): string | null {
  const parts = usage.filter((item) => item.count > 0).map(({ kind, count, names }) => {
    const rest = count - names.length;
    const shown = names.length ? ` (${names.join(", ")}${rest > 0 ? ` and ${rest} more` : ""})` : "";
    return `${count.toLocaleString("en-IN")} ${NOUNS[kind][count === 1 ? 0 : 1]}${shown}`;
  });
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

export const leadListInUseMessage = (usage: LeadListUsage) =>
  `This list can't be deleted. It's used by ${describeLeadListUsage(usage) ?? "something else"}. Choose another list there first.`;
