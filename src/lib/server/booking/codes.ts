import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { ProofWay } from "@/lib/booking/settings";
import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { isCommunicationEmergencyStopActive } from "@/lib/server/comm-emergency-stop";
import { isSuppressed } from "@/lib/server/communications";
import { logEvent } from "@/lib/server/logger";
import { sendWhatsAppCode } from "@/lib/server/portals/codes";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { sendSmsCode } from "@/lib/server/sms/code";
import { BookingError } from "./errors";
import { plainEmail } from "./limits";
import { sendCodeMail } from "./mail";
import type { OpenPage, PageRow } from "./pages";

// The code with which a visitor proves an email address or a phone number, as on the portals (portals/codes.ts): six
// numbers, ten minutes, five tries, good only in the browser that asked. The database holds a keyed hash, never the
// code. A proven address is good for one booking within half an hour, so that a time that was just taken costs no new code.

export const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
export const isToken = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const TRIES = 5;
const secret = () => { const value = process.env.JWT_SECRET; if (!value) throw new Error("BOOKING_CODE_SECRET_MISSING"); return value; };
const codeHash = (challenge: string, code: string) => createHmac("sha256", secret()).update(`booking-code\n${challenge}\n${code}`).digest("hex");
/** The link to move or cancel a booking: always the same for one booking, so that a reminder can carry it again. Only its hash is stored. */
export const manageToken = (bookingId: string) => createHmac("sha256", secret()).update(`booking-manage\n${bookingId}`).digest("base64url");

/** Counted per connection, per address, per address with its connection, and for the workspace; a refusal says the same for everybody. */
async function mayAsk(page: PageRow, channel: ProofWay, destination: string, ip: string) {
  const to = hashOf(`${page.tenantId}:${plainEmail(destination)}`), from = hashOf(ip), pair = hashOf(`${to}:${from}`);
  const limits = [
    { key: `booking-code:ip:${from}`, limit: 20, windowSeconds: 3600 }, { key: `booking-code:pair:${pair}`, limit: 1, windowSeconds: 30 }, { key: `booking-code:pair-hour:${pair}`, limit: 6, windowSeconds: 3600 }, { key: `booking-code:pair-day:${pair}`, limit: 12, windowSeconds: 86400 },
    { key: `booking-code:to-hour:${to}`, limit: 20, windowSeconds: 3600 }, { key: `booking-code:to-day:${to}`, limit: 40, windowSeconds: 86400 },
    // The workspace pays for each SMS and WhatsApp message: both together, and far fewer than emails.
    ...(channel === "EMAIL" ? [{ key: `booking-code:workspace:${page.tenantId}`, limit: 2000, windowSeconds: 3600 }, { key: `booking-code:workspace-day:${page.tenantId}`, limit: 5000, windowSeconds: 86400 }]
      : [{ key: `booking-code:paid-hour:${page.tenantId}`, limit: 60, windowSeconds: 3600 }, { key: `booking-code:paid-day:${page.tenantId}`, limit: 300, windowSeconds: 86400 }]),
  ];
  for (const limit of limits) {
    const answer = await checkRateLimit(limit);
    if (!answer.allowed) throw new BookingError(limit.windowSeconds === 30 ? "Wait a moment before you ask for another code." : "Too many codes were asked for. Please try again later.", 429, { code: "TOO_MANY", extra: { retryAfter: answer.resetSeconds } });
  }
}

/** A blocked number gets nothing, and whoever asks doesn't hear that: also not from an answer that comes at once. */
async function isHeldBack(tenantId: string, channel: "SMS" | "WHATSAPP", to: string) {
  if (!(await isSuppressed(tenantId, channel, to)) || (await isCommunicationEmergencyStopActive())) return false;
  logEvent("warn", "booking_code_held", { tenantId, channel, reason: "SUPPRESSED" });
  await new Promise((done) => setTimeout(done, randomInt(400, 1200)));
  return true;
}

/** Makes a code and sends it. The answer is the browser's half; it never says whether anybody here knows the address. */
export async function askForCode(page: OpenPage, input: { channel: ProofWay; destination: string; ip: string }): Promise<string> {
  const { tenantId } = page, { channel, destination } = input;
  await mayAsk(page, channel, destination, input.ip);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0"), challenge = randomBytes(32).toString("base64url"), id = randomUUID();
  await execute(`insert into "BookingCode" (id, "tenantId", "pageId", channel, destination, "codeHash", "challengeHash", "expiresAt") values ($1, $2, $3, $4, $5, $6, $7, now() + interval '10 minutes')`, [id, tenantId, page.id, channel, destination, codeHash(challenge, code), hashOf(challenge)]);
  const sent = channel === "EMAIL" ? await sendCodeMail(page, id, destination, code)
    : (await isHeldBack(tenantId, channel, destination)) ? true
    : channel === "SMS" ? (await sendSmsCode({ tenantId, to: destination, code, purpose: "PORTAL_CODE" })).ok
    : await sendWhatsAppCode(tenantId, null, destination, code).catch(() => false);
  if (!sent) {
    await execute(`delete from "BookingCode" where "tenantId" = $1 and id = $2`, [tenantId, id]);
    throw new BookingError(channel === "EMAIL" ? "We couldn't send a code to this address. Check it, or use another one." : "We couldn't send a code to this number. Check it, or choose another way.", 422, { code: "NOT_SENT" });
  }
  return challenge;
}

export type Proof = { id: string; channel: ProofWay; destination: string };
const ended = () => new BookingError("This code has ended. Ask for a new one.", 400, { code: "CODE_ENDED" });
/** What this browser has proven. The first time with the code; again within half an hour without looking at it. */
export async function checkCode(page: Pick<PageRow, "tenantId" | "id">, challenge: string | null | undefined, typed: unknown): Promise<Proof> {
  if (!isToken(challenge)) throw ended();
  const at = [page.tenantId, page.id, hashOf(challenge)];
  const known = await queryOne<Proof>(`select id, channel, destination from "BookingCode" where "tenantId" = $1 and "pageId" = $2 and "challengeHash" = $3 and "usedAt" > now() - interval '30 minutes'`, at);
  if (known) return known;
  const code = typeof typed === "string" ? typed.replace(/\D/g, "") : "";
  if (code.length !== 6) throw new BookingError("Enter the six numbers of the code.", 400, { code: "CODE_WRONG", fields: { code: "Enter the six numbers" } });
  // Each try is counted before it is compared, in one statement: many tries at once can't get past the limit.
  const row = await queryOne<Proof & { codeHash: string; attempts: number }>(
    `update "BookingCode" set attempts = attempts + 1 where "tenantId" = $1 and "pageId" = $2 and "challengeHash" = $3 and "usedAt" is null and "expiresAt" > now() and attempts < $4 returning id, channel, destination, "codeHash", attempts`, [...at, TRIES]);
  if (!row) throw ended();
  if (!timingSafeEqual(Buffer.from(row.codeHash, "hex"), Buffer.from(codeHash(challenge, code), "hex"))) {
    const left = TRIES - row.attempts;
    throw left > 0 ? new BookingError(`This isn't the right code. You can try ${left === 1 ? "once more" : `${left} more times`}.`, 400, { code: "CODE_WRONG", fields: { code: "Not the right code" } }) : ended();
  }
  await execute(`update "BookingCode" set "usedAt" = now() where "tenantId" = $1 and id = $2 and "usedAt" is null`, [page.tenantId, row.id]);
  return { id: row.id, channel: row.channel, destination: row.destination };
}
/** One proof, one booking. In the transaction that writes it. */
export async function spendProof(tx: Queryable, tenantId: string, proof: Proof): Promise<void> {
  if (!(await execute(`delete from "BookingCode" where "tenantId" = $1 and id = $2 and "usedAt" is not null`, [tenantId, proof.id], tx))) throw ended();
}
