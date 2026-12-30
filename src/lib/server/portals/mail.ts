import { queryOne } from "@/lib/db/query";
import { placesOf } from "@/lib/portals/document";
import { packOf } from "@/lib/portals/packs";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { logEvent } from "@/lib/server/logger";
import type { AccountRow, SiteContext } from "./site";
import { endOfLink, firstNameOf, NEWS_KINDS, type NewsKind } from "@/lib/portals/news";
import { sendPhoneNews } from "./news";
import { standIn } from "./people";

// Emails of a portal: codes, news about somebody's own application or request, receipts. They go out the way every
// other email of the workspace does. On staging only testers get anything, and it says that it is a test.

export type PortalMail = { tenantId: string; portal: { id: string; name: string }; isTest: boolean; senderId?: string | null; to: string; subject: string; text: string; key: string; kind: "PORTAL_CODE" | "PORTAL_MESSAGE" | "PORTAL_RECEIPT"; leadId?: string | null };

export async function sendPortalMail(mail: PortalMail): Promise<boolean> {
  const { tenantId, portal } = mail;
  if (mail.isTest && !(await queryOne(`select id from "PortalTester" where "tenantId" = $1 and "portalId" = $2 and email = $3`, [tenantId, portal.id, mail.to]))) return false;
  const aboutLead = !!mail.leadId && mail.kind !== "PORTAL_CODE" && !mail.isTest;
  // The same news twice, for example after a round that stopped half way, goes out once. The email service sees to that by its key; a workspace's own mail server doesn't.
  if (aboutLead && await queryOne(`select id from "CommunicationOutbox" where "tenantId" = $1 and channel = 'EMAIL' and "entityType" = 'LEAD' and "entityId" = $2 and "sourceType" = $3 and payload->>'portalKey' = $4 limit 1`, [tenantId, mail.leadId, mail.kind, mail.key])) return true;
  const send = async (senderId: string | null) => queueCommunicationForTenant(await standIn(tenantId, portal, []) as never, {
    channel: "EMAIL", recipient: mail.to, subject: `${mail.isTest ? "[Test] " : ""}${mail.subject}`.slice(0, 250), body: mail.text, sourceType: mail.kind, sourceId: portal.id,
    // A code isn't news about the lead, so it makes no entry on the timeline.
    ...(aboutLead ? { entityType: "LEAD", entityId: mail.leadId, payload: { portalKey: mail.key } } : {}),
    // Merged from what the person themselves wrote, never from a field of a CRM record.
    mergedFields: [], idempotencyKey: `${mail.kind === "PORTAL_CODE" ? "portal-code" : "portal"}.${mail.key}`.slice(0, 180), commSenderId: senderId,
  });
  try {
    let result: { status?: string } | null;
    try { result = await send(mail.senderId ?? null); } catch (error) {
      if (!mail.senderId) throw error;
      result = await send(null); // The chosen sender can't be used any more: the workspace's usual one.
    }
    return result?.status !== "SUPPRESSED";
  } catch (error) {
    logEvent("error", "portal_email_failed", { tenantId, portalId: portal.id, kind: mail.kind, code: (error as { code?: string })?.code ?? (error instanceof Error ? error.message.slice(0, 80) : "ERROR") });
    return false;
  }
}

type Parts = Pick<SiteContext, "tenantId" | "portal" | "isTest" | "settings" | "document">;
export type News = {
  subject: string; lines: string[]; link?: string | null; key: string; kind?: PortalMail["kind"];
  /** Which switch and which templates it goes by. `always`: the email goes even when the switch for its kind is off, because the person has to do something. */
  news: NewsKind; always?: boolean;
  /** In a word or two, for an SMS or a WhatsApp message: the stage, the amount, the day. */
  detail: string;
  submission?: { id: string; number: number; title?: string | null; opportunityId?: string | null } | null;
};
/** News for the person: by email when they have an address and the portal sends it, and on the phone where a template is chosen. */
export async function tellPerson(site: Parts, account: Pick<AccountRow, "id" | "email" | "emailVerifiedAt" | "phone" | "phoneVerifiedAt" | "name" | "leadId">, message: News): Promise<boolean> {
  const byEmail = NEWS_KINDS[message.news].email, wantsEmail = !byEmail || message.always || site.settings.messages[byEmail];
  const emailed = wantsEmail ? await writeEmail(site, account, message) : false;
  const { submission } = message, link = message.link ?? "", phone = await sendPhoneNews(site, account, {
    kind: message.news, key: message.key, submission,
    values: { firstName: firstNameOf(account.name) || "there", name: account.name || "there", portal: site.document.site.title, number: submission ? String(submission.number) : "", title: submission?.title || site.document.site.title, detail: message.detail, link, linkEnd: endOfLink(link) },
  });
  return emailed || Object.values(phone).some((outcome) => outcome.sent);
}
/** What somebody has to act on, or be there for: that also goes to an address nobody has proven yet, without saying what it is. */
const MUST_REACH: ReadonlySet<NewsKind> = new Set(["DOCUMENT", "REOPENED", "FEE_DUE", "INTERVIEW_BOOKED", "INTERVIEW_CANCELLED", "INTERVIEW_REMINDER"]);
const unsaid = (site: Parts, { submission, link, ...message }: News): News => {
  const about = submission ? `your ${packOf(site.portal.packKey).words.one} no. ${submission.number}` : "you";
  return { ...message, submission, link, subject: `There is news about ${about}`, lines: [`There is something new about ${about}. Sign in with this email address to see it:`] };
};
type Reader = Pick<AccountRow, "email" | "emailVerifiedAt" | "name" | "leadId">;
const writeEmail = (site: Parts, account: Reader, message: News) =>
  account.email && !account.emailVerifiedAt ? (message.always || MUST_REACH.has(message.news) ? writeIt(site, { ...account, emailVerifiedAt: new Date() }, unsaid(site, message)) : Promise.resolve(false)) : writeIt(site, account, message);
const writeIt = (site: Parts, account: Reader, message: News) =>
  account.email && account.emailVerifiedAt ? sendPortalMail({
    tenantId: site.tenantId, portal: site.portal, isTest: site.isTest, senderId: site.settings.messages.senderId, to: account.email, subject: message.subject, key: message.key, kind: message.kind ?? "PORTAL_MESSAGE", leadId: account.leadId,
    text: [account.name ? `Hello ${account.name},` : "Hello,", ...message.lines, ...(message.link ? [message.link] : []), site.document.site.title].join("\n\n"),
  }) : Promise.resolve(false);

/** Where the person finds one of theirs on this portal: its own page when there is one, else the page of all of them. */
export function accountPageLink(site: Pick<SiteContext, "document" | "origin">, submissionId?: string | null): string {
  const { pages } = site.document, journey = placesOf(site.document).journey, one = pages.find((page) => (journey ? page.id === journey : page.param === "submission")), all = pages.find((page) => page.kind === "SIGNED_IN" && !page.param);
  if (one && submissionId) return `${site.origin}/${one.path}/${submissionId}`;
  return `${site.origin}/${all?.path ?? ""}`;
}
