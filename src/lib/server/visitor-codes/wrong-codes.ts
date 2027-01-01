import { sha256Hex } from "@comm/contracts/recipient-hash";
import { PortalError } from "@/lib/server/portals/errors";
import { checkRateLimit, giveBackRateLimit, peekRateLimit } from "@/lib/server/rate-limit";

// Wrong codes, counted for the address they were typed for and not only for one code (audit of January 2027, AUTH-19):
// with a new code after every five tries, one address could be guessed two hundred times a day.
//
// 15 wrong ones in a day end it for that address at that place, whatever number of codes, browsers and networks was used:
// the right code is then refused as well, before it is compared and with the same words, so nobody learns that it was
// right. Nobody looks up whether the address is known, so the answers don't say that either.
//
// A stranger could use that to keep somebody out for a day. So it holds for one place only (a portal, a form, a booking
// page), and where a portal knows the browser, because this address was proven in it before, its tries have a count of
// their own (`browser`), which nobody else can use up.

const DAY = 86_400;
export const WRONG_CODES_A_DAY = 15;
/** One connection that types wrong codes for many addresses. High, because it may be a whole college. */
const WRONG_FROM_ONE_CONNECTION = { limit: 50, windowSeconds: 3600 };

export type CodeTyper = {
  /** Where the code is good: its kind and id. */
  place: string; destination: string;
  /** As limits count it (connectionOf); left out where it isn't counted. */
  connection?: string | null;
  /** The proof that this browser proved this address before. Checked by the caller. */
  browser?: string | null;
};
const countsOf = (typer: CodeTyper) => typer.browser ? [{ key: `code-wrong:browser:${sha256Hex(`${typer.place}:${typer.browser}`)}`, limit: WRONG_CODES_A_DAY, windowSeconds: DAY }] : [
  { key: `code-wrong:to:${sha256Hex(`${typer.place}:${typer.destination}`)}`, limit: WRONG_CODES_A_DAY, windowSeconds: DAY },
  ...(typer.connection ? [{ key: `code-wrong:from:${sha256Hex(`${typer.place}:${typer.connection}`)}`, ...WRONG_FROM_ONE_CONNECTION }] : []),
];
const stopped = ({ windowSeconds }: { windowSeconds: number }, retryAfter: number) => windowSeconds === DAY
  ? new PortalError("Too many wrong codes were typed for this email address or phone number. Please try again tomorrow.", 429, { code: "TOO_MANY_WRONG", extra: { retryAfter } })
  : new PortalError("Too many wrong codes were typed from this connection. Please try again in an hour.", 429, { code: "TOO_MANY_WRONG", extra: { retryAfter } });

/** Before a code is sent: none goes out that couldn't be used. */
export async function assertCodesOpen(typer: CodeTyper): Promise<void> {
  for (const count of countsOf(typer)) { const { allowed, resetSeconds } = await peekRateLimit(count); if (!allowed) throw stopped(count, resetSeconds); }
}

/**
 * Before a code is compared: counted first and taken back when it was right, so that many tries at the same moment can't
 * get past the limit. Throws when there are no tries left. `wrong(left)`: what to say, where the code itself has `left` more.
 */
export async function countCodeTry(typer: CodeTyper): Promise<{ right: () => Promise<void>; wrong: (left: number) => PortalError }> {
  const taken: string[] = [], giveBack = async () => { await Promise.all(taken.map((key) => giveBackRateLimit(key))); };
  let most = Infinity, last: PortalError | null = null;
  for (const count of countsOf(typer)) {
    const { allowed, remaining, resetSeconds } = await checkRateLimit(count);
    taken.push(count.key);
    if (!allowed) { await giveBack(); throw stopped(count, resetSeconds); }
    if (remaining === 0) last ??= stopped(count, resetSeconds);
    most = Math.min(most, remaining);
  }
  return {
    right: giveBack,
    wrong: (ofCode) => {
      const left = Math.min(ofCode, most);
      if (last) return last;
      return left > 0 ? new PortalError(`This isn't the right code. You can try ${left === 1 ? "once more" : `${left} more times`}.`, 400, { code: "CODE_WRONG", fields: { code: "Not the right code" } }) : codeEnded();
    },
  };
}
export const codeEnded = () => new PortalError("This code has ended. Ask for a new one.", 400, { code: "CODE_ENDED" });
