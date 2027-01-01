// What is set up with something an admin is about to delete: a custom field (lib/custom-field-usage.ts),
// a team, a playbook, an app … Told in the delete window. Pure: the kinds and the words. The reads are
// in lib/server/used-by.ts and lib/server/custom-field-usage.ts.

export type UseKind =
  | "form" | "automation" | "view" | "list" | "report" | "dashboardCard" | "metric" | "target"
  | "journey" | "campaign" | "callCampaign" | "template" | "whatsappTemplate" | "whatsappNumber"
  | "stage" | "outcome" | "assignmentRule" | "scoringRule" | "recommendedAction" | "pointsRule" | "dependentField"
  | "permissionTemplate" | "role" | "salesGroup" | "team" | "person" | "agent"
  | "exportRule" | "importTemplate" | "exportTemplate" | "integration" | "voiceBot" | "layout" | "ticketCategory" | "portal" | "captureRules" | "leadSource" | "firstCallRule" | "bookingPage" | "callScript" | "commissionRule" | "senderRule";

/** One entry per kind. `names`: a few of them, without the ones only their owner may see. */
export type UsedBy = Array<{ kind: UseKind; count: number; names: string[] }>;

/** The things whose delete window tells what uses them. */
export const DELETABLE_THINGS = [
  "team", "salesGroup", "permissionTemplate", "callScript", "outcomeGroup", "outcome", "playbook", "activityType", "integration", "snippet", "app",
] as const;
export type DeletableThing = (typeof DELETABLE_THINGS)[number];

const NAMES_SHOWN = 4;

const NOUNS: Record<UseKind, [string, string]> = {
  form: ["form", "forms"],
  automation: ["automation", "automations"],
  view: ["view", "views"],
  list: ["lead list", "lead lists"],
  report: ["saved report", "saved reports"],
  dashboardCard: ["dashboard card", "dashboard cards"],
  metric: ["metric", "metrics"],
  target: ["target", "targets"],
  journey: ["journey", "journeys"],
  campaign: ["campaign", "campaigns"],
  callCampaign: ["call campaign", "call campaigns"],
  template: ["message template", "message templates"],
  whatsappTemplate: ["WhatsApp template", "WhatsApp templates"],
  whatsappNumber: ["WhatsApp number", "WhatsApp numbers"],
  stage: ["stage that asks for it", "stages that ask for it"],
  outcome: ["call outcome question", "call outcome questions"],
  assignmentRule: ["assignment rule", "assignment rules"],
  scoringRule: ["scoring rule", "scoring rules"],
  recommendedAction: ["recommended action", "recommended actions"],
  pointsRule: ["points rule", "points rules"],
  dependentField: ["dropdown that depends on it", "dropdowns that depend on it"],
  permissionTemplate: ["permission template", "permission templates"],
  role: ["role", "roles"],
  salesGroup: ["sales group", "sales groups"],
  team: ["team", "teams"],
  person: ["person", "people"],
  agent: ["AI agent", "AI agents"],
  exportRule: ["export rule", "export rules"],
  importTemplate: ["import template", "import templates"],
  exportTemplate: ["export template", "export templates"],
  integration: ["integration", "integrations"],
  voiceBot: ["voice bot", "voice bots"],
  ticketCategory: ["category of internal tickets", "categories of internal tickets"],
  portal: ["portal", "portals"],
  captureRules: ["set of capture rules", "sets of capture rules"],
  leadSource: ["lead source", "lead sources"],
  firstCallRule: ["first call rule", "first call rules"],
  bookingPage: ["booking page", "booking pages"],
  callScript: ["call script", "call scripts"],
  commissionRule: ["commission rule", "commission rules"],
  senderRule: ["email sender rule", "email sender rules"],
  layout: ["list of fields on screen", "lists of fields on screen"],
};

/** What was found (a name, or null for one that isn't told), counted, with a few names. */
export const usedBy = (found: Map<UseKind, Array<string | null>>): UsedBy =>
  [...found].map(([kind, names]) => ({ kind, count: names.length, names: names.filter((name): name is string => !!name).slice(0, NAMES_SHOWN) }));

/** One line per kind of thing: "2 forms: Enquiry form, Walk-in form". */
export function usedByLines(uses: UsedBy): string[] {
  return uses.filter((use) => use.count > 0).map(({ kind, count, names }) => {
    const rest = count - names.length;
    const shown = names.length ? `: ${names.join(", ")}${rest > 0 ? ` and ${rest.toLocaleString("en-IN")} more` : ""}` : "";
    return `${count.toLocaleString("en-IN")} ${NOUNS[kind][count === 1 ? 0 : 1]}${shown}`;
  });
}
