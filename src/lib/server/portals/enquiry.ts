import { z } from "zod";
import { checkAnswers } from "@/lib/portals/forms";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { PortalError, portalInputError } from "./errors";
import { leadFor } from "./people";
import type { SiteContext } from "./site";
import { hashToken, activePartner } from "./site";
import { leadAnswers } from "./sync";
import { answersShown, tellStaffOfLead } from "./submissions";

// The enquiry form of a page: anyone can send it, without signing in. It makes a lead or finds the one that is there.

const part = z.string().trim().max(200);
const input = z.object({
  formId: z.string().max(64), answers: z.record(z.string().max(80), z.unknown()), consent: z.literal(true, "Please tick this to go on"), marketing: z.boolean().default(false),
  /** Left empty by people; filled in by programs that fill in everything. */
  website: z.string().max(500).default(""), openFor: z.number().min(0).max(1e9).default(0),
  source: z.object({ campaign: z.record(z.string().max(40), part).optional(), landing: z.string().max(300).optional(), referrer: z.string().max(300).optional(), ref: z.string().max(64).optional() }).catch({}).optional(),
});
export async function sendEnquiry(site: SiteContext, raw: unknown, ip: string): Promise<{ title: string; text: string }> {
  const checked = input.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error, "Check the marked fields.");
  const form = site.document.forms.find((entry) => entry.id === checked.data.formId && entry.purpose === "ENQUIRY");
  if (!form) throw new PortalError("This form isn't here any more. Please load the page again.", 404);
  const thanks = { title: form.successTitle, text: form.successText };
  for (const limit of [{ key: `portal-enquiry:ip:${site.portalId}:${hashToken(ip)}`, limit: 10, windowSeconds: 600 }, { key: `portal-enquiry:portal:${site.portalId}`, limit: 600, windowSeconds: 600 }]) {
    if (!(await checkRateLimit(limit)).allowed) throw new PortalError("Too many messages were sent from here. Please try again in a few minutes.", 429);
  }
  const { answers, errors } = checkAnswers(form, checked.data.answers);
  if (Object.keys(errors).length) throw new PortalError("Check the marked fields.", 422, { code: "INCOMPLETE", fields: errors });
  // A program gets the same thanks as a person, and nothing is kept.
  if (checked.data.website || checked.data.openFor < 1500 || site.isTest) return thanks;
  const said = leadAnswers({ form, answers });
  if (!said.email && !said.phone) throw new PortalError("Leave an email address or a phone number, so that we can answer.", 422);
  const lines = answersShown(form, answers).flatMap((step) => step.fields.map(({ field, value }) => (value === undefined || value === null || value === "" ? null : `${field.label}: ${typeof value === "object" ? JSON.stringify(value).replace(/[{}"[\]]/g, " ").trim() : value === true ? "Yes" : value === false ? "No" : String(value)}`))).filter(Boolean);
  const { ref, campaign = {} } = checked.data.source ?? {}, partner = ref && site.settings.partners.mode !== "OFF" ? await activePartner(site.tenantId, ref) : null;
  const lead = await leadFor(site.tenantId, site.portal, site.settings, { name: said.name ?? "", email: said.email, phone: said.phone, company: said.company, emailProven: false, phoneProven: false, matchSaid: true, custom: said.custom, campaign, partnerUserId: partner?.userId ?? null },
    [`Sent "${form.name}" on the portal "${site.portal.name}".`, ...lines, ...(checked.data.marketing ? ["Agreed to news and offers."] : [])].join("\n"));
  await tellStaffOfLead(site.tenantId, lead.ownerId, lead.leadId, form.name, (who) => `${who} sent it on the portal "${site.portal.name}".`);
  return thanks;
}
