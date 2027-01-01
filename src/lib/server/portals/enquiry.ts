import { randomBytes } from "node:crypto";
import { z } from "zod";
import { enquiryCheck, enquiryQuestions } from "@/lib/portals/enquiry-code";
import { checkAnswers, type PortalForm } from "@/lib/portals/forms";
import { connectionOf } from "@/lib/server/client-ip";
import { countEntry, isFlooded, type EntryPlace } from "@/lib/server/entry-flood";
import { checkRateLimit, peekRateLimit, type RateLimitOptions } from "@/lib/server/rate-limit";
import { emailAddress } from "@/lib/email-address";
import { codeNeeded, codeNotNeeded, entryCodes, givenCode, provenEntry, sendEntryCode, waysFor, type Typed } from "@/lib/server/visitor-codes/entry";
import { sendVisitorCodeMail } from "@/lib/server/visitor-codes/mail";
import { PortalError, portalInputError } from "./errors";
import { leadFor, phoneFor, portalSource } from "./people";
import type { SiteContext } from "./site";
import { hashToken, activePartner, todayOf } from "./site";
import { leadAnswers } from "./sync";
import { answersShown, tellStaffOfLead } from "./submissions";

// The enquiry form of a page: anyone can send it, without signing in. It makes a lead or finds the one that is there.
// With a code first when the portal asks for one, always or in a flood (visitor-codes/entry.ts; tests/portal-enquiry-code.test.ts).

const part = z.string().trim().max(200);
const input = z.object({
  formId: z.string().max(64), answers: z.record(z.string().max(80), z.unknown()), consent: z.literal(true, "Please tick this to go on"), marketing: z.boolean().default(false),
  /** Left empty by people; filled in by programs that fill in everything. */
  website: z.string().max(500).default(""), openFor: z.number().min(0).max(1e9).default(0),
  source: z.object({ campaign: z.record(z.string().max(40), part).optional(), landing: z.string().max(300).optional(), referrer: z.string().max(300).optional(), ref: z.string().max(64).optional() }).catch({}).optional(),
});
type Enquiry = z.infer<typeof input> & { form: PortalForm };
function readEnquiry(site: SiteContext, raw: unknown): Enquiry {
  const checked = input.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error, "Check the marked fields.");
  const form = site.document.forms.find((entry) => entry.id === checked.data.formId && entry.purpose === "ENQUIRY");
  if (!form) throw new PortalError("This form isn't here any more. Please load the page again.", 404);
  return { ...checked.data, form };
}
/** Filled in by a program: it gets the same answers as a person, and nothing is kept or sent. */
const byProgram = ({ website, openFor }: Enquiry) => !!website || openFor < 1500;

const limitsOf = (site: SiteContext, ip: string) => [{ key: `portal-enquiry:ip:${site.portalId}:${hashToken(connectionOf(ip))}`, limit: 10, windowSeconds: 600 }, { key: `portal-enquiry:portal:${site.portalId}`, limit: 600, windowSeconds: 600 }];
async function within(limits: RateLimitOptions[], look: typeof checkRateLimit) {
  for (const limit of limits) if (!(await look(limit)).allowed) throw new PortalError("Too many messages were sent from here. Please try again in a few minutes.", 429);
}
/** Tries with a portal that asks for codes don't use up its limits, so they have one of their own. */
const countTry = (site: SiteContext, ip: string) => within([{ key: `portal-enquiry-try:${site.portalId}:${hashToken(connectionOf(ip))}`, limit: 40, windowSeconds: 600 }], checkRateLimit);

const floodPlace = (site: SiteContext): EntryPlace => ({ kind: "PORTAL", tenantId: site.tenantId, id: site.portalId, name: site.portal.name });
const codePlace = (site: SiteContext) => ({ kind: "PORTAL" as const, tenantId: site.tenantId, id: site.portalId });
/** Whether an enquiry needs a code now: always, or because of a flood. Never on staging. A form that can't ask takes enquiries without one. */
async function codesNow(site: SiteContext, form: PortalForm) {
  const check = enquiryCheck(site.settings), always = !site.isTest && check.mode === "ALWAYS", flooded = !site.isTest && !always && (await isFlooded(floodPlace(site)));
  const find = () => entryCodes(site.tenantId, check, enquiryQuestions(form)), codes = always || flooded ? await find() : null;
  return { flooded, codes, asks: !!codes?.ways.length, cannotAsk: async () => (codes ?? (await find())).cannot };
}
function checkedAnswers(site: SiteContext, { form, answers: given }: Enquiry) {
  const { answers, errors } = checkAnswers(form, given, { today: todayOf(site) });
  if (Object.keys(errors).length) throw new PortalError("Check the marked fields.", 422, { code: "INCOMPLETE", fields: errors });
  return answers;
}
type Said = ReturnType<typeof leadAnswers>;
const typedOf = async (site: SiteContext, said: Said): Promise<Typed> => ({ email: emailAddress(said.email), phone: said.phone ? await phoneFor(site.tenantId, said.phone) : null });

export async function sendEnquiry(site: SiteContext, raw: unknown, ip: string): Promise<{ title: string; text: string }> {
  const enquiry = readEnquiry(site, raw), { form } = enquiry, limits = limitsOf(site, ip), { flooded, asks, codes, cannotAsk } = await codesNow(site, form);
  const thanks = { title: form.successTitle, text: form.successText };
  if (asks) {
    // Counted once the code was right: somebody who still has to type it uses up nothing.
    await countTry(site, ip);
    await within(limits, peekRateLimit);
  } else await within(limits, checkRateLimit);
  const answers = checkedAnswers(site, enquiry);
  // A program gets the same thanks as a person, and nothing is kept.
  if (byProgram(enquiry) || site.isTest) return thanks;
  const said = leadAnswers({ form, answers });
  if (!said.email && !said.phone) throw new PortalError("Leave an email address or a phone number, so that we can answer.", 422);
  const given = givenCode(raw as Record<string, unknown>), typed = given || asks ? await typedOf(site, said) : null;
  if (asks && !given) {
    if (flooded) await countEntry(floodPlace(site), cannotAsk);
    throw codeNeeded(await waysFor(site.tenantId, codes!, typed!));
  }
  // The flood may be over by now: then a code that is no good doesn't hold the enquiry back.
  const proof = given ? await provenEntry(codePlace(site), given, typed!).catch((error) => { if (asks) throw error; return null; }) : null;
  if (asks) await within(limits, checkRateLimit);
  // This one still goes through; if it is the one that makes it a flood, the next is asked.
  else await countEntry(floodPlace(site), cannotAsk);
  const byEmail = proof?.channel === "EMAIL", byPhone = !!proof && !byEmail;
  const lines = answersShown(form, answers).flatMap((step) => step.fields.map(({ field, value }) => (value === undefined || value === null || value === "" ? null : `${field.label}: ${typeof value === "object" ? JSON.stringify(value).replace(/[{}"[\]]/g, " ").trim() : value === true ? "Yes" : value === false ? "No" : String(value)}`))).filter(Boolean);
  const { ref, campaign = {} } = enquiry.source ?? {}, partner = ref && site.settings.partners.mode !== "OFF" ? await activePartner(site.tenantId, ref) : null;
  const lead = await leadFor(site.tenantId, site.portal, site.settings, { name: said.name ?? "", email: byEmail ? proof.destination : said.email, phone: byPhone ? proof.destination : said.phone, company: said.company, emailProven: byEmail, phoneProven: byPhone, matchSaid: true, enquiry: { proof }, custom: said.custom, campaign, partnerUserId: partner?.userId ?? null },
    [`Sent "${form.name}" on the portal "${site.portal.name}".`, ...lines, ...(enquiry.marketing ? ["Agreed to news and offers."] : [])].join("\n"));
  await tellStaffOfLead(site.tenantId, lead.ownerId, lead.leadId, form.name, (who) => `${who} sent it on the portal "${site.portal.name}".`);
  return thanks;
}

/**
 * The code for an enquiry that needs one. `raw` is the enquiry itself and the way to send the code: checked the same way
 * first, so nobody gets a code for an enquiry that would be refused. The answer is the browser's half; it comes back with
 * the enquiry and never says whether the address is known here.
 */
export async function sendEnquiryCode(site: SiteContext, raw: unknown, ip: string): Promise<{ challenge: string }> {
  const enquiry = readEnquiry(site, raw);
  await countTry(site, ip);
  await within(limitsOf(site, ip), peekRateLimit);
  if (byProgram(enquiry)) return { challenge: randomBytes(32).toString("base64url") };
  const { asks, codes } = await codesNow(site, enquiry.form);
  if (!asks) throw codeNotNeeded();
  const typed = await typedOf(site, leadAnswers({ form: enquiry.form, answers: checkedAnswers(site, enquiry) })), { signIn, messages } = site.settings;
  return { challenge: await sendEntryCode(codePlace(site), codes!, { way: (raw as { way?: unknown }).way, typed, connection: connectionOf(ip) }, {
    smsTemplateId: signIn.smsTemplateId, whatsappTemplateId: signIn.whatsappTemplateId,
    email: (id, to, code) => sendVisitorCodeMail({ tenantId: site.tenantId, workspace: site.document.site.title || site.portal.name, senderId: messages.senderId, source: portalSource(site.portal), sourceId: site.portalId, id, to, code, log: "visitor" }),
  }) };
}
