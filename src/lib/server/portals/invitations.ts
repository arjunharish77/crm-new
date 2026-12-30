import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryOne } from "@/lib/db/query";
import { endOfLink, firstNameOf, PHONE_CHANNELS } from "@/lib/portals/news";
import { packOf } from "@/lib/portals/packs";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { smsReady } from "@/lib/server/sms/code";
import { canUseModule } from "@/lib/module-access";
import { assertPortals, findPortal, type PortalUser } from "./access";
import type { CodeChannel } from "./codes";
import { PortalError, portalInputError } from "./errors";
import { sendPortalMail } from "./mail";
import { sendPhoneNews } from "./news";
import { currentLead, phoneFor } from "./people";
import { hashToken, siteForPortal, type SiteContext } from "./site";
import { logPortal } from "./store";

// The portal's link, sent to a lead. Whoever opens it asks for a code at the address the CRM has for that lead; the
// page shows only a part of that address. So a link that ends up with somebody else, or is opened by a colleague who
// may not see the lead's phone number, gives nothing away.

const DAYS = 30;
type LeadRow = { id: string; name: string | null; email: string | null; phone: string | null; doNotEmail: boolean | null; doNotSms: boolean | null; doNotWhatsapp: boolean | null };
const leadRow = (tenantId: string, id: string) => queryOne<LeadRow>(`select id, name, email, phone, "doNotEmail", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, id]);

/** The person may open the lead and work on leads; the answer has nothing of the lead in it. */
async function openLead(user: PortalUser, leadId: string): Promise<{ tenantId: string; lead: LeadRow }> {
  const tenantId = await assertPortals(user, "read");
  const seen = canUseModule(user as never, "leads", "write") ? await getLeadForTenant(user as never, leadId) : null, lead = seen ? await leadRow(tenantId, leadId) : null;
  if (!lead) throw new PortalError("This lead isn't there, or you can't change it.", 404);
  return { tenantId, lead };
}

export type InviteWay = { channel: CodeChannel; ready: boolean; /** Why not. */ note?: string };
/** The portals whose link can be sent to this lead, and the ways it can go. */
export async function inviteChoices(user: PortalUser, leadId: string) {
  const { tenantId, lead } = await openLead(user, leadId);
  const rows = await query<{ id: string; name: string; packKey: string }>(`select p.id, p.name, p."packKey" from "Portal" p where p."tenantId" = $1 and p.status = 'ACTIVE' and p."liveVersionId" is not null and exists (select 1 from "PortalDomain" d where d."tenantId" = p."tenantId" and d."portalId" = p.id and d.environment = 'LIVE' and d.status = 'CONNECTED') order by p.name limit 100`, [tenantId]);
  const portals = [];
  for (const row of rows) { const site = await siteForPortal(tenantId, row.id, false); if (site) portals.push({ id: row.id, name: row.name, ways: await waysFor(site, lead) }); }
  const sent = await query<{ id: string; portalName: string; channels: string[]; createdAt: Date; createdByName: string | null; usedAt: Date | null; openedAt: Date | null }>(
    `select i.id, p.name as "portalName", i.channels, i."createdAt", i."createdByName", i."openedAt", i."usedAt" from "PortalInvitation" i join "Portal" p on p."tenantId" = i."tenantId" and p.id = i."portalId" where i."tenantId" = $1 and i."leadId" = $2 order by i."createdAt" desc limit 3`, [tenantId, leadId]);
  return { portals, sent };
}
async function waysFor(site: SiteContext, lead: LeadRow): Promise<InviteWay[]> {
  const chosen = site.settings.messages.phone.LINK, phone = lead.phone?.trim(), way = (channel: CodeChannel, note: string | null | false | undefined): InviteWay => note ? { channel, ready: false, note } : { channel, ready: true };
  return [
    way("EMAIL", !lead.email?.trim() ? "The lead has no email address." : lead.doNotEmail && "The lead is marked Do not Email."),
    way("SMS", !chosen?.sms ? "No template is chosen in the portal's settings, under Messages." : !phone ? "The lead has no phone number." : lead.doNotSms ? "The lead is marked Do not SMS." : !(await smsReady(site.tenantId).catch(() => false)) && "SMS isn't set up."),
    way("WHATSAPP", !chosen?.whatsapp ? "No template is chosen in the portal's settings, under Messages." : !phone ? "The lead has no phone number." : lead.doNotWhatsapp && "The lead is marked Do not WhatsApp."),
  ];
}

const input = z.object({ leadId: z.string().min(1).max(64), portalId: z.string().min(1).max(64), channels: z.array(z.enum(["EMAIL", "SMS", "WHATSAPP"])).min(1, "Choose how to send it").max(3) }).strict();
export async function sendInvitation(user: PortalUser, raw: unknown) {
  const checked = input.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error, "Choose a portal and how to send its link.");
  const { leadId, portalId } = checked.data, channels = [...new Set(checked.data.channels)], { tenantId, lead } = await openLead(user, leadId);
  const portal = await findPortal(tenantId, portalId), site = portal.status === "ACTIVE" ? await siteForPortal(tenantId, portalId, false) : null;
  if (!site) throw new PortalError("This portal has no live address at the moment.", 409);
  const ways = await waysFor(site, lead), held = ways.find((way) => channels.includes(way.channel) && !way.ready);
  if (held) throw new PortalError(held.note!, 409, { fields: { channels: held.note! } });
  for (const limit of [{ key: `portal-invite:lead:${tenantId}:${leadId}:${portalId}`, limit: 1, windowSeconds: 60 }, { key: `portal-invite:lead-day:${tenantId}:${leadId}`, limit: 10, windowSeconds: 86400 }, { key: `portal-invite:user:${user.id}`, limit: 100, windowSeconds: 3600 }]) {
    if (!(await checkRateLimit(limit)).allowed) throw new PortalError(limit.windowSeconds === 60 ? "The link was just sent. Wait a minute before you send it again." : "That's a lot of links. Try again later.", 429);
  }
  const token = randomBytes(18).toString("base64url"), id = randomUUID(), page = site.document.pages.find((entry) => entry.kind === "SIGN_IN"), link = `${site.origin}/${page?.path ?? ""}#invite=${token}`;
  await execute(`insert into "PortalInvitation" (id, "tenantId", "portalId", "leadId", "tokenHash", channels, "createdBy", "createdByName", "expiresAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(days => $9))`, [id, tenantId, portalId, leadId, hashToken(token), channels, user.id, user.name ?? user.email ?? null, DAYS]);
  const words = packOf(portal.packKey).words, sent: CodeChannel[] = [], failed: Array<{ channel: CodeChannel; reason: string }> = [], name = firstNameOf(lead.name);
  if (channels.includes("EMAIL")) {
    const ok = await sendPortalMail({ tenantId, portal: site.portal, isTest: false, senderId: site.settings.messages.senderId, to: lead.email!.trim().toLowerCase(), subject: `Your link to ${site.document.site.title}`, key: `invite.${id}`, kind: "PORTAL_MESSAGE", leadId,
      text: [name ? `Hello ${name},` : "Hello,", `Here you can start your ${words.one}, go on with it and see where it stands:`, link, `Ask for a code on that page to sign in. The link works for ${DAYS} days.`, site.document.site.title].join("\n\n") });
    if (ok) sent.push("EMAIL"); else failed.push({ channel: "EMAIL", reason: "The email couldn't be sent. The address may be blocked." });
  }
  for (const channel of ["SMS", "WHATSAPP"] as const) if (channels.includes(channel)) {
    const outcome = (await sendPhoneNews(site, { leadId, isLead: true }, { kind: "LINK", key: `invite.${id}`, values: { firstName: name || "there", name: lead.name?.trim() || "there", portal: site.document.site.title, number: "", title: site.document.site.title, detail: site.document.site.title, link, linkEnd: endOfLink(link) } }, channel))[channel];
    if (outcome?.sent) sent.push(channel); else failed.push({ channel, reason: outcome?.reason ?? `The ${PHONE_CHANNELS[channel]} message couldn't be sent.` });
  }
  if (!sent.length) await execute(`delete from "PortalInvitation" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  else {
    if (failed.length) await execute(`update "PortalInvitation" set channels = $3 where "tenantId" = $1 and id = $2`, [tenantId, id, sent]);
    await logPortal(undefined, user, tenantId, portalId, "LINK_SENT", null, { leadId, channels: sent });
  }
  return { sent, failed };
}

// ---- On the portal ------------------------------------------------------------------------------------------------
/** "asha@example.com" → "a•••@example.com", "+919812345678" → "•••678". */
export const partOf = (channel: CodeChannel, address: string) => channel === "EMAIL" ? `${address[0]}•••${address.slice(address.indexOf("@"))}` : `•••${address.slice(-3)}`;
type Invited = { id: string; lead: LeadRow; channel: CodeChannel; destination: string };
/** The lead behind a link and where its code goes; null when the link has ended or there is no address to use here. */
export async function invited(site: SiteContext, token: unknown): Promise<Invited | null> {
  if (site.isTest || typeof token !== "string" || !/^[A-Za-z0-9_-]{20,40}$/.test(token)) return null;
  const row = await queryOne<{ id: string; leadId: string }>(`select id, "leadId" from "PortalInvitation" where "tenantId" = $1 and "portalId" = $2 and "tokenHash" = $3 and "expiresAt" > now()`, [site.tenantId, site.portalId, hashToken(token)]);
  const now = row ? await currentLead(site.tenantId, row.leadId) : null, lead = now ? await leadRow(site.tenantId, now.id) : null, { signIn } = site.settings;
  if (!row || !lead) return null;
  const email = lead.email?.trim().toLowerCase();
  if (email) return { id: row.id, lead, channel: "EMAIL", destination: email };
  const phone = signIn.mode === "EITHER" && lead.phone ? await phoneFor(site.tenantId, lead.phone) : null;
  return phone ? { id: row.id, lead, channel: signIn.phoneChannel, destination: phone } : null;
}
/** What the page may say about it: where a code would go, in part. */
export async function openInvitation(site: SiteContext, token: unknown): Promise<{ to: string; byPhone: boolean } | { to: null }> {
  const found = await invited(site, token);
  if (!found) return { to: null };
  await execute(`update "PortalInvitation" set "openedAt" = coalesce("openedAt", now()) where "tenantId" = $1 and id = $2`, [site.tenantId, found.id]);
  return { to: partOf(found.channel, found.destination), byPhone: found.channel !== "EMAIL" };
}
/** The person proved the address of the lead: which lead it is, and what they needn't type again. */
export async function provenInvitation(site: SiteContext, code: { channel: CodeChannel; destination: string; context: Record<string, unknown> }): Promise<{ id: string; leadId: string; name: string; phone: string } | null> {
  const id = typeof code.context.invitationId === "string" ? code.context.invitationId : null;
  const row = id ? await queryOne<{ leadId: string }>(`select "leadId" from "PortalInvitation" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [site.tenantId, site.portalId, id]) : null;
  const now = row ? await currentLead(site.tenantId, row.leadId) : null, lead = now ? await leadRow(site.tenantId, now.id) : null;
  // Changed in the CRM since the code was sent: what was proven isn't this lead's address any more.
  if (!lead || (code.channel === "EMAIL" ? lead.email?.trim().toLowerCase() : await phoneFor(site.tenantId, lead.phone)) !== code.destination) return null;
  return { id: id!, leadId: lead.id, name: lead.name?.trim() ?? "", phone: lead.phone?.trim() ?? "" };
}
export const markInvitationUsed = (tenantId: string, id: string) => execute(`update "PortalInvitation" set "usedAt" = coalesce("usedAt", now()) where "tenantId" = $1 and id = $2`, [tenantId, id]);
