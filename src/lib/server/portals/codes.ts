import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { connectionOf } from "@/lib/server/client-ip";
import { isCommunicationEmergencyStopActive } from "@/lib/server/comm-emergency-stop";
import { isSuppressed } from "@/lib/server/communications";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { sendSmsCode } from "@/lib/server/sms/code";
import { reserveMonthlyMessage } from "@/lib/server/usage-limits";
import { codeCountryRefusal, countPaidCode } from "@/lib/server/visitor-codes/paid-codes";
import { assertCodesOpen, codeEnded, countCodeTry, type CodeTyper } from "@/lib/server/visitor-codes/wrong-codes";
import { whatsAppState } from "@/lib/server/whatsapp/access";
import { loadConnection, openConnectionSecrets } from "@/lib/server/whatsapp/connections";
import { metaSendMessage } from "@/lib/server/whatsapp/meta-client";
import { loadTemplate, TEMPLATE_ON_NUMBER_SQL } from "@/lib/server/whatsapp/templates";
import { isLoginCodeTemplate, metaTemplateParameters, type TemplateComponent } from "@/lib/whatsapp/templates";
import { PortalError } from "./errors";
import { sendPortalMail } from "./mail";
import { hashToken, isTester, type SiteContext } from "./site";

// One-time codes: six numbers, ten minutes, five tries, and good only in the browser that asked for it. The database
// holds a keyed hash, never the code; no log, answer or error does either.

export type CodeChannel = "EMAIL" | "WHATSAPP" | "SMS";
export type CodePurpose = "SIGN_IN" | "ADD_CONTACT" | "CONFIRM";
export type CodeRow = { id: string; purpose: CodePurpose; channel: CodeChannel; destination: string; accountId: string | null; context: Record<string, unknown> };
/** Who asks for a code or types one. `browser`: what its cookie says it has proven before (KNOWN_COOKIE). */
export type Visit = { ip: string; browser?: string | null };
const TRIES = 5;

function codeSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("PORTAL_CODE_SECRET_MISSING");
  return secret;
}
const codeHash = (challenge: string, code: string) => createHmac("sha256", codeSecret()).update(`portal-code\n${challenge}\n${code}`).digest("hex");

type At = Pick<SiteContext, "portalId" | "isTest">;
const KEY_LENGTH = 22;
const knownMark = (site: At, destination: string, key: string) => key + createHmac("sha256", codeSecret()).update(`portal-known\n${site.portalId}\n${site.isTest}\n${destination}\n${key}`).digest("base64url");
/**
 * For the cookie of a browser in which this address was just proven: wrong codes that others type for the address don't
 * stop this browser (visitor-codes/wrong-codes.ts). It signs nobody in, and nothing about the person can be read from it.
 */
export const knownBrowser = (site: At, destination: string): string => knownMark(site, destination, randomBytes(16).toString("base64url"));
function isKnown(site: At, destination: string, mark: string | null | undefined): mark is string {
  if (!mark) return false;
  const given = Buffer.from(mark), right = Buffer.from(knownMark(site, destination, mark.slice(0, KEY_LENGTH)));
  return given.length === right.length && timingSafeEqual(given, right);
}
const typerOf = (site: At, destination: string, visit: Visit): CodeTyper => ({ place: `portal:${site.portalId}`, destination, connection: visit.ip === "unknown" ? null : connectionOf(visit.ip), browser: isKnown(site, destination, visit.browser) ? visit.browser : null });

/**
 * How often codes may be asked for. Counted for an address together with the connection it is asked from, so that a
 * stranger who asks again and again uses up their own turns and not those of the person; the higher limits for the
 * address alone keep its inbox in bounds. A refusal says the same for everybody. One connection may be a hall full of people who
 * all sign in; for codes that cost money the workspace's own budget is the smaller one (countPaidCode).
 */
async function mayAsk(site: SiteContext, channel: CodeChannel, destination: string, ip: string) {
  const to = hashToken(`${site.portalId}:${destination}`), from = hashToken(connectionOf(ip)), pair = hashToken(`${to}:${from}`);
  const limits = [
    { key: `portal-code:ip:${site.portalId}:${from}`, limit: channel === "EMAIL" ? 200 : 20, windowSeconds: 3600 }, { key: `portal-code:pair:${pair}`, limit: 1, windowSeconds: 30 },
    { key: `portal-code:pair-hour:${pair}`, limit: 6, windowSeconds: 3600 }, { key: `portal-code:pair-day:${pair}`, limit: 12, windowSeconds: 86400 },
    { key: `portal-code:to-hour:${to}`, limit: 20, windowSeconds: 3600 }, { key: `portal-code:to-day:${to}`, limit: 40, windowSeconds: 86400 }, { key: `portal-code:portal:${site.portalId}`, limit: 3000, windowSeconds: 3600 },
  ];
  for (const limit of limits) {
    const answer = await checkRateLimit(limit);
    if (!answer.allowed) throw new PortalError(limit.windowSeconds === 30 ? "Wait a moment before you ask for another code." : "Too many codes were asked for. Please try again later.", 429, { code: "TOO_MANY", extra: { retryAfter: answer.resetSeconds } });
  }
}

/** "Choose for me": the first approved sign-in template that a connected number can send. */
export async function signInTemplateId(tx: Queryable, tenantId: string): Promise<string | null> {
  const templates = await query<{ id: string; category: string; components: TemplateComponent[] | null }>(
    `select t.id, t.category, t.components from "WhatsAppTemplate" t where t."tenantId" = $1 and t.status = 'APPROVED' and not t."isHidden"
        and exists (select 1 from "WhatsAppNumber" n join "WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId" and c.status = 'ACTIVE' where n."tenantId" = t."tenantId" and n."isActive" and ${TEMPLATE_ON_NUMBER_SQL})
      order by t.name, t.language`, [tenantId], tx);
  return templates.find((row) => isLoginCodeTemplate({ category: row.category, components: row.components ?? [] }))?.id ?? null;
}

/** Also for the codes of booking pages. */
export async function sendWhatsAppCode(tenantId: string, chosenId: string | null | undefined, to: string, code: string): Promise<boolean> {
  const ready = await withTransaction({ id: "", tenantId }, async (tx) => {
    if ((await whatsAppState(tx, tenantId)) !== "ON" || (await isCommunicationEmergencyStopActive(tx))) return null;
    // The person asked for it: a lead's Do not WhatsApp and the monthly limit don't hold it back, a blocked number does.
    if (await isSuppressed(tenantId, "WHATSAPP", to, tx)) return null;
    const templateId = chosenId || await signInTemplateId(tx, tenantId);
    if (!templateId) return null;
    const template = await loadTemplate(tx, tenantId, templateId).catch(() => null);
    if (!template || template.status !== "APPROVED" || !isLoginCodeTemplate(template)) return null;
    const number = await queryOne<{ externalId: string; connectionId: string }>(
      `select n."externalId", n."connectionId" from "WhatsAppNumber" n join "WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId" and c.status = 'ACTIVE'
         join "WhatsAppTemplate" t on t."tenantId" = n."tenantId" and t.id = $2 and ${TEMPLATE_ON_NUMBER_SQL}
        where n."tenantId" = $1 and n."isActive" order by n."isDefault" desc, n."createdAt" limit 1`, [tenantId, templateId], tx);
    if (!number) return null;
    await reserveMonthlyMessage(tenantId, "PORTAL_CODE", tx);
    return { template, number, connection: await loadConnection(tx, tenantId, number.connectionId) };
  });
  if (!ready) return false;
  const { template, number, connection } = ready;
  const outcome = await metaSendMessage(openConnectionSecrets(connection), number.externalId, {
    to: to.replace(/\D/g, ""), type: "template", template: { name: template.name, language: { code: template.language }, components: metaTemplateParameters(template.components, { code }, template.category) },
  });
  return outcome.kind === "ACCEPTED" || outcome.kind === "UNKNOWN";
}

/**
 * Makes a code and sends it. The answer is the browser's half (for its cookie). It never says whether the address is
 * known here. On staging, somebody who isn't a tester gets no code and is told that staging is for testers.
 */
export async function askForCode(site: SiteContext, input: { channel: CodeChannel; destination: string; purpose: CodePurpose; accountId?: string | null; context?: Record<string, unknown> } & Visit): Promise<{ challenge: string }> {
  const { channel, destination, purpose } = input, isPaid = channel !== "EMAIL", orEmail = purpose !== "ADD_CONTACT";
  // To a phone abroad a code can cost many times as much, and some numbers earn money with each one.
  const refusal = isPaid ? await codeCountryRefusal(site.tenantId, destination) : null;
  if (refusal) throw new PortalError(orEmail ? `${refusal} Use your email address instead.` : refusal, 400, { code: "OTHER_COUNTRY" });
  await assertCodesOpen(typerOf(site, destination, input));
  await mayAsk(site, channel, destination, input.ip);
  if (site.isTest && !(await isTester(site, channel === "EMAIL" ? { email: destination, phone: null } : { email: null, phone: destination }))) {
    throw new PortalError("This is the test version of this page. Only people on its list of testers can sign in.", 403, { code: "TESTERS_ONLY" });
  }
  if (isPaid) await countPaidCode(site.tenantId, orEmail);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0"), challenge = randomBytes(32).toString("base64url"), id = randomUUID();
  await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    // Codes asked for before stay as they are: the one of this browser can't be used any more, because the browser now
    // holds the new half, and one asked for elsewhere isn't this visitor's to end.
    await execute(`insert into "PortalCode" (id, "tenantId", "portalId", "isTest", purpose, channel, destination, "accountId", "codeHash", "challengeHash", context, "expiresAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() + interval '10 minutes')`,
      [id, site.tenantId, site.portalId, site.isTest, purpose, channel, destination, input.accountId ?? null, codeHash(challenge, code), hashToken(challenge), JSON.stringify(input.context ?? {})], tx);
  });
  const { signIn } = site.settings;
  let sent = false;
  if (channel === "EMAIL") {
    sent = await sendPortalMail({
      tenantId: site.tenantId, portal: site.portal, isTest: site.isTest, senderId: site.settings.messages.senderId, to: destination, kind: "PORTAL_CODE", key: id, subject: `Your code for ${site.document.site.title}`,
      text: `Your code is ${code}\n\nIt works for 10 minutes, in the browser where you asked for it.\n\nIf you didn't ask for a code, you can ignore this email. Never give the code to anybody.\n\n${site.document.site.title}`,
    });
  } else if (channel === "SMS") sent = (await sendSmsCode({ tenantId: site.tenantId, to: destination, code, purpose: "PORTAL_CODE", ...(signIn.smsTemplateId ? { templateId: signIn.smsTemplateId } : {}) })).ok;
  else sent = await sendWhatsAppCode(site.tenantId, signIn.whatsappTemplateId, destination, code).catch(() => false);
  if (!sent) {
    await execute(`delete from "PortalCode" where "tenantId" = $1 and id = $2`, [site.tenantId, id]);
    throw new PortalError(channel === "EMAIL" ? "We couldn't send a code to this address. Check it, or use another one." : "We couldn't send a code to this number. Check it, or use your email address.", 422, { code: "NOT_SENT" });
  }
  return { challenge };
}

/** The code somebody typed, checked against the browser's half. A right one works once. */
export async function takeCode(site: Pick<SiteContext, "tenantId" | "portalId" | "isTest">, challenge: string | null, typed: unknown, purposes: CodePurpose[], visit: Visit): Promise<CodeRow> {
  const code = typeof typed === "string" ? typed.replace(/\D/g, "") : "";
  if (!challenge) throw codeEnded();
  if (code.length !== 6) throw new PortalError("Enter the six numbers of the code.", 400, { code: "CODE_WRONG", fields: { code: "Enter the six numbers" } });
  // Each try is counted before it is compared, in one statement: many tries at once can't get past the limit.
  const row = await queryOne<CodeRow & { codeHash: string; attempts: number }>(
    `update "PortalCode" set attempts = attempts + 1 where "tenantId" = $1 and "portalId" = $2 and "isTest" = $3 and "challengeHash" = $4 and purpose = any($5::text[]) and "usedAt" is null and "expiresAt" > now() and attempts < $6
     returning id, purpose, channel, destination, "accountId", context, "codeHash", attempts`, [site.tenantId, site.portalId, site.isTest, hashToken(challenge), purposes, TRIES]);
  if (!row) throw codeEnded();
  // And for the address, over all its codes.
  const tried = await countCodeTry(typerOf(site, row.destination, visit));
  if (!timingSafeEqual(Buffer.from(row.codeHash, "hex"), Buffer.from(codeHash(challenge, code), "hex"))) throw tried.wrong(TRIES - row.attempts);
  await tried.right();
  if (!(await execute(`update "PortalCode" set "usedAt" = now() where "tenantId" = $1 and id = $2 and "usedAt" is null`, [site.tenantId, row.id]))) throw codeEnded();
  const { codeHash: _hash, attempts: _attempts, ...used } = row;
  return used;
}
