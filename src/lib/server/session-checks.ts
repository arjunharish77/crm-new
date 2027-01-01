import { tooManyRequests } from "@/lib/server/http";
import { recordAccountSecurityEvent } from "@/lib/server/password-policy";
import { checkRateLimit, giveBackRateLimit, peekRateLimit } from "@/lib/server/rate-limit";
import { waitInWords } from "@/lib/server/sign-in-locks";

// Passwords and two-factor codes asked for inside a signed-in session: changing the password, two-factor on and off, new
// backup codes, leaving a support visit (audit of January 2027, AUTH-04). They protect against somebody who has only the
// session, so that person mustn't be able to guess: five wrong passwords and five wrong codes in 15 minutes for each
// person, over all those places together. Each wrong one is an audit line, and so is the one that stops further tries.
// Kept apart from sign-in: a stranger there can't use up these tries, and a session here can't lock the sign-in.

type Kind = "PASSWORD" | "CODE";
type Person = { id: string; tenantId: string | null };
type Details = Parameters<typeof recordAccountSecurityEvent>[2];
const WRONG: Record<Kind, string> = { PASSWORD: "INVALID_CURRENT_PASSWORD", CODE: "INVALID_MFA_CODE" };
const countOf = (kind: Kind, userId: string) => ({ key: `session-check:${kind === "PASSWORD" ? "password" : "code"}:${userId}`, limit: 5, windowSeconds: 15 * 60 });

export class TooManyWrongTriesError extends Error {
  constructor(readonly kind: Kind, readonly waitSeconds: number) {
    super("TOO_MANY_WRONG_TRIES");
    this.name = "TooManyWrongTriesError";
  }
}

/**
 * Counts a try before it is checked, so that many at once can't all slip through. Then call `right()`, which gives the
 * try back (also after an error that says nothing about the password or code), or `wrong()`, which says whether that was
 * the last one for now and writes that down. Throws TooManyWrongTriesError when there is none left.
 */
export async function countSessionCheck(user: Person, kind: Kind, details: Details = {}) {
  const count = countOf(kind, user.id);
  const taken = await checkRateLimit(count);
  const right = () => giveBackRateLimit(count.key);
  if (!taken.allowed) {
    await right();
    throw new TooManyWrongTriesError(kind, taken.resetSeconds);
  }
  const wrong = async () => {
    const last = taken.remaining === 0 && !(await peekRateLimit(count)).allowed;
    if (last) await recordAccountSecurityEvent(user, "CHECKS_STOPPED", { ...details, metadata: { ...details?.metadata, check: kind, minutes: 15 }, outcome: "DENIED" });
    return last;
  };
  return { right, wrong };
}

/** Runs something that compares a password or code of this person. `place`: what it was for, for the audit line. */
export async function checkedInSession<T>(user: Person, kind: Kind, place: string, run: () => Promise<T>): Promise<T> {
  const counted = await countSessionCheck(user, kind, { metadata: { place } });
  let answer: T;
  try {
    answer = await run();
  } catch (error) {
    if (!(error instanceof Error && error.message === WRONG[kind])) await counted.right();
    else {
      await recordAccountSecurityEvent(user, kind === "PASSWORD" ? "PASSWORD_CHECK_FAILED" : "CODE_CHECK_FAILED", { metadata: { place }, outcome: "DENIED" });
      await counted.wrong();
    }
    throw error;
  }
  await counted.right();
  return answer;
}

/** The answer for a route's catch, or null for any other error. */
export function tooManyWrongTries(error: unknown) {
  if (!(error instanceof TooManyWrongTriesError)) return null;
  return tooManyRequests(`Too many wrong ${error.kind === "PASSWORD" ? "passwords" : "codes"}. Wait ${waitInWords(error.waitSeconds)} and try again.`, error.waitSeconds);
}
