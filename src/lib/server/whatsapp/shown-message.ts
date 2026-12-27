import { canUseModule } from "@/lib/module-access";
import { HIDDEN_NAME, hideLeadInText, isFieldHidden } from "@/lib/server/record-privacy";
import type { ClosedLead, WhatsAppUser } from "@/lib/server/whatsapp/access";
import { closedLeadSources, hiddenSources } from "@/lib/server/whatsapp/blanks";
import { messageCampaignTest } from "@/lib/whatsapp/campaigns";
import { blankSources, hiddenBlanksOf, messageForViewer, valuesForViewer } from "@/lib/whatsapp/hidden-merge";
import { shownTemplate, type ShownTemplate } from "@/lib/whatsapp/templates";

// A message as one person may read it (owner, 26 Dec 2026): the one place that decides what of a stored
// message's text reaches a person. Everything that shows or exports a message goes through `shownMessage`:
// the chat and the inbox, their lists' preview line, the lead's Activity entry and "View message", the
// WhatsApp log, its opened message and its file. Two rules, in this order:
// 1. A template's blank that was filled from a field this person may not see is the placeholder (the rules:
//    src/lib/whatsapp/hidden-merge.ts). "May not see" is asked of `hiddenSources`, which asks the functions
//    every record page enforces with: `isFieldHidden`, `isLeadPhoneHiddenFor`, and for an opportunity's
//    field the permissions of that opportunity's type. A permission template applies to whoever has it,
//    workspace admins included.
//    `closed`: the reader has the chat through an opportunity and can't open its lead; the lead's own fields
//    (not the student's name, phone and email), its owner's and those of an opportunity they can't open are then hidden too.
// 2. On top of that, by pattern, as before: phone numbers and email addresses in any text, and the lead's
//    name (`shownText`), which also covers what a person typed.

/**
 * Message text for this person: without numbers and addresses they may not see, and without the lead's
 * name where names are hidden. A template says "Hi Asha", so the first name is taken out as well as the
 * whole one (as a word of its own, never from inside another word).
 */
export function shownText<T extends string | null | undefined>(user: WhatsAppUser, text: T, leadName: string | null | undefined): T {
  const shown = hideLeadInText(user as never, text, leadName);
  const first = leadName?.trim().split(/\s+/)[0] ?? "";
  if (!shown || first.length < 2 || !isFieldHidden(user as never, "leads", "name")) return shown;
  return shown.replace(new RegExp(`(?<![\\p{L}\\p{N}])${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu"), HIDDEN_NAME) as T;
}

/**
 * In a query that reads messages (alias `alias`): the type of the opportunity a message's opportunity
 * blanks were read from, as "opportunityTypeId". An opportunity's fields are hidden per type.
 */
export const opportunityTypeSql = (alias: string) =>
  `(select o."opportunityTypeId" from "Opportunity" o where o."tenantId" = ${alias}."tenantId" and o.id = ${alias}."templateSnapshot" ->> 'opportunityId')`;

/**
 * What `shownMessage` reads of a stored message. `source`: the message's own ("USER", "AUTOMATION").
 * `opportunityTypeId`: from `opportunityTypeSql`; left out or null, a field hidden for any opportunity type
 * counts as hidden.
 */
export type StoredMessage = { body: string | null; templateSnapshot: unknown; source: string | null; opportunityTypeId?: string | null };

/** Whether the blanks were filled as a campaign or an automation fills them: "the sender" is then the lead's owner. */
const systemFilled = (row: Pick<StoredMessage, "templateSnapshot" | "source">) => row.source !== "USER" || !!messageCampaignTest(row.templateSnapshot);

/**
 * The sources this person may not see: field permissions (`hiddenSources`), and every opportunity field for
 * someone whose role doesn't reach opportunities at all (the template form gives such a person no
 * opportunity either). `noOpportunity`: the message was about none, so an opportunity blank holds its
 * fixed fallback, which the form showed that person before they sent it.
 */
function sourcesHiddenFrom(user: WhatsAppUser, sources: Iterable<string>, opportunityTypeId?: string | null, noOpportunity = false): Set<string> {
  const all = [...new Set(sources)];
  const hidden = hiddenSources(user, all, opportunityTypeId);
  if (!noOpportunity && all.some((source) => source.startsWith("opportunity.")) && !canUseModule(user as never, "opportunities", "read")) for (const source of all) if (source.startsWith("opportunity.")) hidden.add(source);
  return hidden;
}

/** The blanks of this message whose value this person may not see. Empty for a message that isn't a template, and for one from before sources were kept. */
export function hiddenBlanksFor(user: WhatsAppUser, row: Pick<StoredMessage, "templateSnapshot" | "source" | "opportunityTypeId">, closed?: ClosedLead): Set<string> {
  if (!row.templateSnapshot) return new Set();
  const filledBySystem = systemFilled(row);
  const sources = blankSources(row.templateSnapshot, filledBySystem);
  // A person's own message always keeps the opportunity it was about. A campaign's and an automation's may
  // not say which one they read, so there a missing id proves nothing.
  const about = (row.templateSnapshot as { opportunityId?: string | null }).opportunityId ?? null;
  const noOpportunity = !filledBySystem && !about;
  const hidden = sourcesHiddenFrom(user, Object.values(sources), row.opportunityTypeId, noOpportunity);
  if (closed) for (const source of closedLeadSources(Object.values(sources), noOpportunity || (!!about && closed.opportunityIds.has(about)))) hidden.add(source);
  return hiddenBlanksOf(sources, hidden);
}

/**
 * A stored message for this person: its text, what its template shows besides the text, and whether a
 * part was hidden (the chat says so under the message). The real value of a hidden blank is not in the
 * result at all.
 */
export function shownMessage(user: WhatsAppUser, row: StoredMessage, leadName: string | null | undefined, closed?: ClosedLead): { body: string | null; template: ShownTemplate | null; hiddenPart: boolean } {
  const viewed = messageForViewer(row.body, row.templateSnapshot, hiddenBlanksFor(user, row, closed));
  return { body: shownText(user, viewed.body, leadName), template: shownTemplate(viewed.snapshot, (text) => shownText(user, text, leadName)), hiddenPart: viewed.hiddenPart };
}

/**
 * The values of a campaign's message that isn't sent yet, for this person: a blank from a field they may
 * not see holds the placeholder. `sources`: each blank's own source (a campaign fills every blank from its
 * default, and its "sender" is the lead's owner). The opportunity differs from lead to lead, so a field
 * hidden for any opportunity type counts as hidden.
 */
export function campaignValuesFor<T>(user: WhatsAppUser, values: Record<string, T>, sources: Record<string, string>): { values: Record<string, T | string>; hiddenPart: boolean } {
  const counted = blankSources({ sources }, true);
  return valuesForViewer(values, hiddenBlanksOf(counted, sourcesHiddenFrom(user, Object.values(counted))));
}
