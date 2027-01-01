import type { ProofWay } from "@/lib/booking/settings";
import { emailAddress } from "@/lib/email-address";
import { offeredWays, possibleWays, type CodeCheck } from "@/lib/forms/code-check";
import { CODE_NEEDED, CODE_NOT_NEEDED, FORM_CODE_FIELD, type CodeWay } from "@/lib/forms/code-protocol";
import type { CannotAsk } from "@/lib/server/entry-flood";
import { PortalError } from "@/lib/server/portals/errors";
import { checkVisitorCode, sendVisitorCode, type CodePlace, type CodeSending, type Proof } from "./engine";
import { codeCountryRefusal } from "./paid-codes";
import { readyWays } from "./ready";

// The code before an entry: what a public form and the enquiry of a portal have in common (audit of January 2027,
// ATK-03). The code proves what the visitor typed into the form's own email or phone question, and exactly that is saved.

/** The questions a code can prove, by what their messages are kept under. */
export type Questions = { email: string | null; phone: string | null };
/** What these answers would put on the lead: the email in small letters, the phone as the CRM keeps numbers. */
export type Typed = { email: string | null; phone: string | null };
/** The ways an entry can be asked for a code now, and why it can't when there are none. */
export type EntryCodes = { ways: ProofWay[]; questions: Questions; cannot: CannotAsk };

export async function entryCodes(tenantId: string, check: CodeCheck, questions: Questions): Promise<EntryCodes> {
  if (!questions.email && !questions.phone) return { ways: [], questions, cannot: "NO_QUESTION" };
  // Only looked up when a phone matters.
  const onlyEmail = !!questions.email && check.ways.every((way) => way === "EMAIL"), ready = onlyEmail ? { EMAIL: true, SMS: false, WHATSAPP: false } : await readyWays(tenantId), ways = offeredWays(check, possibleWays(questions, ready));
  return { ways, questions, cannot: ways.length ? null : "NO_CHANNEL" };
}

/** Where the code for this entry can go. Nowhere: a refusal that says what is missing, beside its question. */
export async function waysFor(tenantId: string, { ways, questions }: EntryCodes, typed: Typed): Promise<CodeWay[]> {
  const found: CodeWay[] = [], missing: Record<string, string> = {};
  const refused = typed.phone && ways.some((way) => way !== "EMAIL") ? await codeCountryRefusal(tenantId, typed.phone) : null;
  for (const way of ways) {
    if (way === "EMAIL") {
      if (typed.email && emailAddress(typed.email) === typed.email) found.push({ way, to: typed.email });
      else missing[questions.email!] = "Enter your email address. We send a code to it.";
    } else if (typed.phone && !refused) found.push({ way, to: typed.phone });
    else missing[questions.phone!] = refused ?? "Enter your phone number. We send a code to it.";
  }
  if (!found.length) throw new PortalError("We need to send you a code first. Check the marked answer.", 400, { fields: missing });
  return found;
}

/** The answer to an entry that came without a code. The page then shows its code step; a page from before says this. */
export const codeNeeded = (ways: CodeWay[]) => new PortalError("We need to check your email address or phone number with a code before we can take this. If this page doesn't ask for the code, load it again.", 428, { code: CODE_NEEDED, extra: { ways } });
export const codeNotNeeded = () => new PortalError("No code is needed any more. Send the form again.", 409, { code: CODE_NOT_NEEDED });

/** Sends the code to what was typed. The answer is the browser's half. */
export async function sendEntryCode(place: CodePlace, codes: EntryCodes, input: { way: unknown; typed: Typed; connection: string }, sending: Omit<CodeSending, "email"> & { email: (id: string, to: string, code: string) => Promise<boolean> }): Promise<string> {
  const ways = await waysFor(place.tenantId, codes, input.typed), chosen = ways.find(({ way }) => way === input.way);
  if (!chosen) throw new PortalError("Choose another way to get your code.", 400);
  return sendVisitorCode(place, { channel: chosen.way, destination: chosen.to, connection: input.connection }, { ...sending, orEmail: ways.some(({ way }) => way === "EMAIL"), email: (id, code) => sending.email(id, chosen.to, code) });
}

export type GivenCode = { challenge: string | null; code: unknown };
/** What came along with an entry; null when nothing did. */
export function givenCode(payload: Record<string, unknown>): GivenCode | null {
  const given = payload[FORM_CODE_FIELD] as { challenge?: unknown; code?: unknown } | null | undefined;
  return given && typeof given === "object" ? { challenge: typeof given.challenge === "string" ? given.challenge : null, code: given.code } : null;
}
/** What the visitor proved: refused when it isn't what this entry says. */
export async function provenEntry(place: CodePlace, given: GivenCode, typed: Typed): Promise<Proof> {
  const proof = await checkVisitorCode(place, given.challenge, given.code);
  if (proof.destination !== (proof.channel === "EMAIL" ? typed.email : typed.phone)) throw new PortalError("The code belongs to another address. Ask for a new one.", 400, { code: "CODE_ENDED" });
  return proof;
}
