import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { ProofWay } from "@/lib/booking/settings";
import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { plainEmail } from "@/lib/server/booking/limits";
import { isCommunicationEmergencyStopActive } from "@/lib/server/comm-emergency-stop";
import { isSuppressed } from "@/lib/server/communications";
import { logEvent } from "@/lib/server/logger";
import { sendWhatsAppCode } from "@/lib/server/portals/codes";
import { PortalError } from "@/lib/server/portals/errors";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { sendSmsCode } from "@/lib/server/sms/code";
import { countPaidCode } from "./paid-codes";
import { assertCodesOpen, codeEnded, countCodeTry, type CodeTyper } from "./wrong-codes";

// The code with which a visitor proves an email address or a phone number, as on the portals (portals/codes.ts): six
// numbers, ten minutes, five tries, good only in the browser that asked. The database holds a keyed hash, never the
// code. A proven address is good for one entry within half an hour, so that an entry that was refused for another
// reason costs no new code. One engine for booking pages ("BookingCode"), forms and the enquiry of a portal ("VisitorCode").

/** What the code is for. A code of one place is good there only. */
export type CodePlace = { kind: "BOOKING" | "FORM" | "PORTAL"; tenantId: string; /** The booking page, form or portal. */ id: string };
export type Proof = { id: string; channel: ProofWay; destination: string };
/** How a code goes out. An email in the name of the page, form or portal; the templates only where somebody chose one. `orEmail`: this visitor could have it by email instead. */
export type CodeSending = { email: (id: string, code: string) => Promise<boolean>; orEmail?: boolean; smsTemplateId?: string | null; whatsappTemplateId?: string | null };

export const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
export const isToken = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const TRIES = 5;
export const codeSecret = () => { const value = process.env.JWT_SECRET; if (!value) throw new Error("BOOKING_CODE_SECRET_MISSING"); return value; };

/** The differences between the two tables, written here and never taken from a request. */
const PLACES = {
  BOOKING: { table: `"BookingCode"`, column: `"pageId"`, scope: "", label: "booking-code", log: "booking" },
  FORM: { table: `"VisitorCode"`, column: `"scopeId"`, scope: "FORM", label: "visitor-code:form", log: "visitor" },
  PORTAL: { table: `"VisitorCode"`, column: `"scopeId"`, scope: "PORTAL", label: "visitor-code:portal", log: "visitor" },
} as const;
const onlyHere = (place: CodePlace) => (PLACES[place.kind].scope ? ` and scope = '${PLACES[place.kind].scope}'` : "");
const codeHash = (place: CodePlace, challenge: string, code: string) => createHmac("sha256", codeSecret()).update(`${PLACES[place.kind].label}\n${challenge}\n${code}`).digest("hex");

/** Counted per connection, per address, per address with its connection, and for the workspace; a refusal says the same for everybody. */
async function mayAsk(place: CodePlace, channel: ProofWay, destination: string, connection: string) {
  const { tenantId } = place, keys = place.kind === "BOOKING" ? "booking-code" : "visitor-code";
  const to = hashOf(`${tenantId}:${plainEmail(destination)}`), from = hashOf(connection), pair = hashOf(`${to}:${from}`);
  const limits = [
    { key: `${keys}:ip:${from}`, limit: 20, windowSeconds: 3600 }, { key: `${keys}:pair:${pair}`, limit: 1, windowSeconds: 30 }, { key: `${keys}:pair-hour:${pair}`, limit: 6, windowSeconds: 3600 }, { key: `${keys}:pair-day:${pair}`, limit: 12, windowSeconds: 86400 },
    { key: `${keys}:to-hour:${to}`, limit: 20, windowSeconds: 3600 }, { key: `${keys}:to-day:${to}`, limit: 40, windowSeconds: 86400 },
    // The workspace pays for each SMS and WhatsApp message: those have a smaller budget of their own (countPaidCode).
    ...(channel === "EMAIL" ? [{ key: `${keys}:workspace:${tenantId}`, limit: 2000, windowSeconds: 3600 }, { key: `${keys}:workspace-day:${tenantId}`, limit: 5000, windowSeconds: 86400 }] : []),
  ];
  for (const limit of limits) {
    const answer = await checkRateLimit(limit);
    if (!answer.allowed) throw new PortalError(limit.windowSeconds === 30 ? "Wait a moment before you ask for another code." : "Too many codes were asked for. Please try again later.", 429, { code: "TOO_MANY", extra: { retryAfter: answer.resetSeconds } });
  }
}

/** Wrong codes count for one address on one form, page or portal. */
const typerOf = (place: CodePlace, destination: string): CodeTyper => ({ place: `${PLACES[place.kind].label}:${place.id}`, destination: plainEmail(destination) });

/** A blocked number gets nothing, and whoever asks doesn't hear that: also not from an answer that comes at once. */
async function isHeldBack(place: CodePlace, channel: "SMS" | "WHATSAPP", to: string) {
  if (!(await isSuppressed(place.tenantId, channel, to)) || (await isCommunicationEmergencyStopActive())) return false;
  logEvent("warn", `${PLACES[place.kind].log}_code_held`, { tenantId: place.tenantId, channel, reason: "SUPPRESSED" });
  await new Promise((done) => setTimeout(done, randomInt(400, 1200)));
  return true;
}

/**
 * Makes a code and sends it. The answer is the browser's half; it never says whether anybody here knows the address.
 * `connection`: who asks, as the limits count them (connectionOf). Ask `codeCountryRefusal` first for a phone number.
 */
export async function sendVisitorCode(place: CodePlace, input: { channel: ProofWay; destination: string; connection: string }, sending: CodeSending): Promise<string> {
  const { tenantId } = place, { channel, destination } = input, { table, column, scope } = PLACES[place.kind];
  await assertCodesOpen(typerOf(place, destination));
  await mayAsk(place, channel, destination, input.connection);
  if (channel !== "EMAIL") await countPaidCode(tenantId, !!sending.orEmail);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0"), challenge = randomBytes(32).toString("base64url"), id = randomUUID();
  await execute(`insert into ${table} (id, "tenantId", ${column}, channel, destination, "codeHash", "challengeHash", "expiresAt"${scope ? ", scope" : ""}) values ($1, $2, $3, $4, $5, $6, $7, now() + interval '10 minutes'${scope ? `, '${scope}'` : ""})`, [id, tenantId, place.id, channel, destination, codeHash(place, challenge, code), hashOf(challenge)]);
  const sent = channel === "EMAIL" ? await sending.email(id, code)
    : (await isHeldBack(place, channel, destination)) ? true
    : channel === "SMS" ? (await sendSmsCode({ tenantId, to: destination, code, purpose: "PORTAL_CODE", ...(sending.smsTemplateId ? { templateId: sending.smsTemplateId } : {}) })).ok
    : await sendWhatsAppCode(tenantId, sending.whatsappTemplateId ?? null, destination, code).catch(() => false);
  if (!sent) {
    await execute(`delete from ${table} where "tenantId" = $1 and id = $2`, [tenantId, id]);
    throw new PortalError(channel === "EMAIL" ? "We couldn't send a code to this address. Check it, or use another one." : "We couldn't send a code to this number. Check it, or choose another way.", 422, { code: "NOT_SENT" });
  }
  return challenge;
}

/** What this browser has proven. The first time with the code; again within half an hour without looking at it. */
export async function checkVisitorCode(place: CodePlace, challenge: string | null | undefined, typed: unknown): Promise<Proof> {
  if (!isToken(challenge)) throw codeEnded();
  const { table, column } = PLACES[place.kind], at = [place.tenantId, place.id, hashOf(challenge)], here = `"tenantId" = $1 and ${column} = $2 and "challengeHash" = $3${onlyHere(place)}`;
  const known = await queryOne<Proof>(`select id, channel, destination from ${table} where ${here} and "usedAt" > now() - interval '30 minutes'`, at);
  if (known) return known;
  const code = typeof typed === "string" ? typed.replace(/\D/g, "") : "";
  if (code.length !== 6) throw new PortalError("Enter the six numbers of the code.", 400, { code: "CODE_WRONG", fields: { code: "Enter the six numbers" } });
  // Each try is counted before it is compared, in one statement: many tries at once can't get past the limit.
  const row = await queryOne<Proof & { codeHash: string; attempts: number }>(
    `update ${table} set attempts = attempts + 1 where ${here} and "usedAt" is null and "expiresAt" > now() and attempts < $4 returning id, channel, destination, "codeHash", attempts`, [...at, TRIES]);
  if (!row) throw codeEnded();
  // And for the address, over all its codes.
  const tried = await countCodeTry(typerOf(place, row.destination));
  if (!timingSafeEqual(Buffer.from(row.codeHash, "hex"), Buffer.from(codeHash(place, challenge, code), "hex"))) throw tried.wrong(TRIES - row.attempts);
  await tried.right();
  await execute(`update ${table} set "usedAt" = now() where "tenantId" = $1 and id = $2 and "usedAt" is null`, [place.tenantId, row.id]);
  return { id: row.id, channel: row.channel, destination: row.destination };
}
/** One proof, one entry. In the transaction that writes it. */
export async function spendVisitorProof(tx: Queryable, place: Pick<CodePlace, "kind" | "tenantId">, proof: Proof): Promise<void> {
  if (!(await execute(`delete from ${PLACES[place.kind].table} where "tenantId" = $1 and id = $2 and "usedAt" is not null`, [place.tenantId, proof.id], tx))) throw codeEnded();
}
