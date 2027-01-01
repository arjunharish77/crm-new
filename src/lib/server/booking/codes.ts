import { createHmac } from "node:crypto";
import type { ProofWay } from "@/lib/booking/settings";
import type { Queryable } from "@/lib/db/query";
import { checkVisitorCode, codeSecret, sendVisitorCode, spendVisitorProof, type CodePlace, type Proof } from "@/lib/server/visitor-codes/engine";
import { sendCodeMail } from "./mail";
import type { OpenPage, PageRow } from "./pages";

// The codes of booking pages: those of every form without a sign-in (visitor-codes/engine.ts), kept in "BookingCode".
// A proven address is good for one booking within half an hour, so that a time that was just taken costs no new code.

export { hashOf, isToken, type Proof } from "@/lib/server/visitor-codes/engine";
/** The link to move or cancel a booking: always the same for one booking, so that a reminder can carry it again. Only its hash is stored. */
export const manageToken = (bookingId: string) => createHmac("sha256", codeSecret()).update(`booking-manage\n${bookingId}`).digest("base64url");

const placeOf = (page: Pick<PageRow, "tenantId" | "id">): CodePlace => ({ kind: "BOOKING", tenantId: page.tenantId, id: page.id });

/** Makes a code and sends it. The answer is the browser's half; it never says whether anybody here knows the address. */
export const askForCode = (page: OpenPage, input: { channel: ProofWay; destination: string; ip: string; orEmail?: boolean }): Promise<string> =>
  sendVisitorCode(placeOf(page), { channel: input.channel, destination: input.destination, connection: input.ip }, { orEmail: input.orEmail, email: (id, code) => sendCodeMail(page, id, input.destination, code) });
/** What this browser has proven. The first time with the code; again within half an hour without looking at it. */
export const checkCode = (page: Pick<PageRow, "tenantId" | "id">, challenge: string | null | undefined, typed: unknown): Promise<Proof> => checkVisitorCode(placeOf(page), challenge, typed);
/** One proof, one booking. In the transaction that writes it. */
export const spendProof = (tx: Queryable, tenantId: string, proof: Proof): Promise<void> => spendVisitorProof(tx, { kind: "BOOKING", tenantId }, proof);
