import { query, queryAsSystem } from "@/lib/db/query";
import { ACCOUNT_LOCKED_ACTION } from "@/lib/security-activity";
import { connectionOf } from "@/lib/server/client-ip";
import { checkRateLimit, connectionFromRequest, giveBackRateLimit, peekRateLimit, type RateLimitOptions, type RateLimitResult } from "@/lib/server/rate-limit";
import { emailKeyPart } from "@/lib/server/sign-in-input";
import { reachedLockout } from "@/lib/server/sign-in-audit";

// What stops guessing at sign-in (audit of January 2027, AUTH-05, AUTH-06 and AUTH-15; owner's answer 6).
//
// Passwords. Only wrong ones count, in three places:
//   - one connection and one account: the workspace's own limit (usually 5 wrong, 30 minutes). This is the lock. It
//     holds only where the wrong passwords come from, so nobody can keep a person out by typing theirs wrong.
//   - one connection, all accounts: 50 wrong in 15 minutes, for somebody who tries one password on many accounts.
//   - one account, all connections: 50 wrong in a day (or ten times the workspace's limit). From then on one try a
//     minute, which is a wait and not a lock. A place the person has signed in from before doesn't wait.
// Two-factor codes: 5 wrong in 15 minutes; after the tenth wrong one in a day a wait of 30 minutes, which doubles with
// each further one, up to 12 hours.
//
// A try is counted before the password or code is compared and taken back when it was right: counting afterwards would
// let many tries sent at the same moment all through. An email nobody has goes through the same steps, so the answers,
// the counts and the time taken don't say whether an account exists.
//
// Every key of an account holds the number of times its locks were ended. Ending them (a completed password reset, or
// "Unlock") adds one, and with that no count of any connection is read any more.

const MINUTE = 60, DAY = 24 * 60 * 60;
export const WRONG_PER_CONNECTION: Omit<RateLimitOptions, "key"> = { limit: 50, windowSeconds: 15 * MINUTE };
export const WRONG_PER_ACCOUNT = 50;
const WAIT_ONE_MINUTE = { limit: 1, windowSeconds: MINUTE };
const WRONG_CODES = { limit: 5, windowSeconds: 15 * MINUTE };
/** The wrong code of a day after which the waits begin. */
const WAITS_FROM = 10;
/** The wrong code of a day after which the person is told. */
const TELL_AT = 5;
const FIRST_WAIT = { limit: 1, windowSeconds: 30 * MINUTE };
const LONGEST_WAIT_SECONDS = 12 * 60 * MINUTE;
/** A count that is only read, never a limit. */
const COUNT_ONLY = 1_000_000;

type Policy = { maxLoginAttempts: number; lockoutDurationMinutes: number };
export type Refused = { allowed: false; message: string; waitSeconds: number };
/** Call exactly one of the two, whatever happens: `right()` also for a try that ended in an error. */
type Counted<Wrong> = { allowed: true; right: () => Promise<void>; wrong: () => Promise<Wrong> };

/** "a minute", "20 minutes", "2 hours": never less than what is left. */
export function waitInWords(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes === 1) return "a minute";
  return minutes < 120 ? `${minutes} minutes` : `${Math.ceil(minutes / 60)} hours`;
}

const accountPart = (userId: string) => `user:${userId}`;
const endedKey = (accountKey: string) => ({ key: `sign-in-locks-ended:${accountKey}`, limit: COUNT_ONLY, windowSeconds: 30 * DAY });
async function timesEnded(accountKey: string): Promise<number> {
  return COUNT_ONLY - (await peekRateLimit(endedKey(accountKey))).remaining;
}
const lockKey = (accountKey: string, ended: number, connection: string) => `login-lockout:${accountKey}:${ended}:${connection}`;
const codesKey = (accountKey: string, ended: number) => `mfa-verify:${accountKey}:${ended}`;
const codeWaitKey = (accountKey: string, ended: number) => `mfa-verify-wait:${accountKey}:${ended}`;

/** Ends every lock and wait of this account, for every connection. */
export async function endSignInLocks(userId: string): Promise<void> {
  await checkRateLimit(endedKey(accountPart(userId)));
}

/** Counts that are taken together and given back together. */
function counters() {
  const taken: string[] = [];
  return {
    take: async (limit: RateLimitOptions): Promise<RateLimitResult> => { const count = await checkRateLimit(limit); taken.push(limit.key); return count; },
    giveBack: async () => { await Promise.all(taken.splice(0).map((key) => giveBackRateLimit(key))); },
  };
}

/** Has this person signed in from this connection before? Asked only once strangers have used up the account's tries. */
async function signedInFromHere(userId: string | null, connection: string): Promise<boolean> {
  const rows = await queryAsSystem<{ ipAddress: string }>(
    `select distinct "ipAddress" from (select "ipAddress" from "UserSession" where "userId" = $1 and "isImpersonation" = false and "ipAddress" is not null order by "createdAt" desc limit 200) s`,
    [userId ?? ""],
  );
  return rows.some((row) => connectionOf(row.ipAddress) === connection);
}

/**
 * Before a password is compared. `userId` is null for an email nobody has, which is then counted under what was typed.
 * `wrong()` answers whether this wrong password started a lock.
 */
export async function countPasswordTry(
  { userId, email, request, policy }: { userId: string | null; email: string; request: Request; policy: Policy },
): Promise<Refused | Counted<{ locked: boolean }>> {
  const accountKey = userId ? accountPart(userId) : `unknown:${emailKeyPart(email)}`, connection = connectionFromRequest(request);
  const attempts = Math.max(1, policy.maxLoginAttempts), lockSeconds = Math.max(1, policy.lockoutDurationMinutes) * MINUTE;
  const ended = await timesEnded(accountKey);
  const counts = counters();
  const refuse = async (message: string, waitSeconds: number): Promise<Refused> => { await counts.giveBack(); return { allowed: false, message, waitSeconds }; };

  const here = await counts.take({ key: `login-wrong:${connection}`, ...WRONG_PER_CONNECTION });
  if (!here.allowed) return refuse(`Too many wrong passwords from this network. Wait ${waitInWords(here.resetSeconds)} and try again.`, here.resetSeconds);

  const lock = { key: lockKey(accountKey, ended, connection), limit: attempts, windowSeconds: lockSeconds };
  const tries = await counts.take(lock);
  if (!tries.allowed) return refuse(`Too many wrong passwords. Wait ${waitInWords(tries.resetSeconds)}, choose a new password with "Forgot password?", or ask an admin to unlock your account.`, tries.resetSeconds);

  const everywhere = await counts.take({ key: `login-account:${accountKey}:${ended}`, limit: Math.max(WRONG_PER_ACCOUNT, 10 * attempts), windowSeconds: DAY });
  if (!everywhere.allowed && !(await signedInFromHere(userId, connection))) {
    const turn = await counts.take({ key: `login-account-wait:${accountKey}:${ended}`, ...WAIT_ONE_MINUTE });
    if (!turn.allowed) return refuse("Too many wrong passwords for this account. Wait a minute and try again.", turn.resetSeconds);
  }
  return {
    allowed: true,
    right: counts.giveBack,
    // The last place in the count, and the count is still full: a right password sent at the same moment gives its own back.
    wrong: async () => ({ locked: reachedLockout(tries, attempts) && !(await peekRateLimit(lock)).allowed }),
  };
}

/** Before a two-factor code is compared at sign-in. `wrong()` answers whether the person should be told now. */
export async function countCodeTry(userId: string): Promise<Refused | Counted<{ tell: boolean }>> {
  const accountKey = accountPart(userId);
  const ended = await timesEnded(accountKey);
  const counts = counters();
  const refuse = async (waitSeconds: number): Promise<Refused> => {
    await counts.giveBack();
    return { allowed: false, message: `Too many wrong codes. Wait ${waitInWords(waitSeconds)}, choose a new password with "Forgot password?", or ask an admin to unlock your account.`, waitSeconds };
  };
  const wait = await peekRateLimit({ key: codeWaitKey(accountKey, ended), ...FIRST_WAIT });
  if (!wait.allowed) return refuse(wait.resetSeconds);
  const tries = await counts.take({ key: codesKey(accountKey, ended), ...WRONG_CODES });
  if (!tries.allowed) return refuse(tries.resetSeconds);
  // Ending the locks doesn't start the day's count again: somebody with the person's mailbox could end them for ever.
  const today = await counts.take({ key: `mfa-wrong-today:${accountKey}`, limit: COUNT_ONLY, windowSeconds: DAY });
  const wrongToday = COUNT_ONLY - today.remaining;
  if (wrongToday >= WAITS_FROM) {
    const windowSeconds = Math.min(LONGEST_WAIT_SECONDS, FIRST_WAIT.windowSeconds * 2 ** Math.min(10, wrongToday - WAITS_FROM));
    const turn = await counts.take({ key: codeWaitKey(accountKey, ended), limit: 1, windowSeconds });
    if (!turn.allowed) return refuse(turn.resetSeconds);
  }
  return { allowed: true, right: counts.giveBack, wrong: async () => ({ tell: wrongToday === TELL_AT }) };
}

// Who is locked at present. The audit log names the few who can be (a lock writes a line with the place and the limit,
// a wrong code writes one too), and only their counts are read: no list asks for a count per row.

export type SignInLock = { userId: string; until: string; kind: "PASSWORD" | "CODE" };
type Line = { userId: string; action: string; ip: string | null; attempts: string | null; minutes: string | null };
const CODE_ACTIONS = ["MFA_VERIFICATION_FAILED", "MFA_CODE_REPLAYED"];
const MOST_LINES = 500;

async function lockOf(userId: string, lines: Line[]): Promise<SignInLock | null> {
  const ended = await timesEnded(accountPart(userId)), counts: Array<[SignInLock["kind"], Promise<RateLimitResult>]> = [];
  const places = new Map(lines.filter((line) => line.action.endsWith(ACCOUNT_LOCKED_ACTION)).map((line) => [line.ip, line]));
  for (const { ip, attempts, minutes } of places.values()) {
    counts.push(["PASSWORD", peekRateLimit({ key: lockKey(accountPart(userId), ended, connectionOf(ip || "unknown")), limit: Math.max(1, Number(attempts) || 1), windowSeconds: Math.max(1, Number(minutes) || 1) * MINUTE })]);
  }
  if (lines.some((line) => !line.action.endsWith(ACCOUNT_LOCKED_ACTION))) {
    counts.push(["CODE", peekRateLimit({ key: codesKey(accountPart(userId), ended), ...WRONG_CODES })]);
    counts.push(["CODE", peekRateLimit({ key: codeWaitKey(accountPart(userId), ended), ...FIRST_WAIT })]);
  }
  let longest: { kind: SignInLock["kind"]; seconds: number } | null = null;
  for (const [kind, counted] of counts) {
    const { allowed, resetSeconds } = await counted;
    if (!allowed && resetSeconds > (longest?.seconds ?? 0)) longest = { kind, seconds: resetSeconds };
  }
  return longest && { userId, kind: longest.kind, until: new Date(Date.now() + longest.seconds * 1000).toISOString() };
}

async function locksOf(lines: Line[]): Promise<SignInLock[]> {
  const byPerson = new Map<string, Line[]>();
  for (const line of lines) byPerson.set(line.userId, [...(byPerson.get(line.userId) ?? []), line]);
  return (await Promise.all([...byPerson].map(([userId, own]) => lockOf(userId, own)))).filter((lock) => lock !== null);
}

const LINE = `a."entityId" as "userId", a.action, a.diff->>'ip' as ip, a.diff->>'maxAttempts' as attempts, a.diff->>'minutes' as minutes`;

/** The audit lines of one workspace's people who can be locked at present. */
export const lockLinesSql = (tenantId: string, lockMinutes: number) => ({
  text: `(select ${LINE} from "AuditLog" a where a."tenantId" = $1 and a.action = $2 and a."createdAt" >= now() - make_interval(mins => $3::int) order by a."createdAt" desc limit ${MOST_LINES})
     union all
     (select distinct a."entityId", 'CODE', null, null, null from "AuditLog" a where a."tenantId" = $1 and a.action = any($4::text[]) and a."createdAt" >= now() - interval '12 hours' limit ${MOST_LINES})`,
  values: [tenantId, ACCOUNT_LOCKED_ACTION, Math.max(1, Math.trunc(lockMinutes)), CODE_ACTIONS] as unknown[],
});

/** The people of one workspace who can't sign in at some place at present. */
export async function lockedInWorkspace(tenantId: string, lockMinutes: number): Promise<SignInLock[]> {
  const { text, values } = lockLinesSql(tenantId, lockMinutes);
  return locksOf(await query<Line>(text, values));
}

/** The same for people found across workspaces (Super Admin › People only), accounts without a workspace included. */
export async function lockedAmong(people: Array<{ id: string; tenantId: string | null }>): Promise<SignInLock[]> {
  const ids = people.map((person) => person.id), tenants = [...new Set(people.flatMap((person) => (person.tenantId ? [person.tenantId] : [])))];
  if (!ids.length) return [];
  return locksOf(await queryAsSystem<Line>(
    `(select ${LINE} from "AuditLog" a where a."tenantId" = any($1::text[]) and a."entityId" = any($2::text[]) and a.action = any($3::text[]) and a."createdAt" >= now() - interval '7 days' order by a."createdAt" desc limit ${MOST_LINES})
     union all
     (select p."targetId", p.action, p."sourceIp", p.metadata->>'maxAttempts', p.metadata->>'minutes' from "PlatformAuditLog" p
      where p.action = any($4::text[]) and p."targetId" = any($2::text[]) and p."occurredAt" >= now() - interval '7 days' order by p."occurredAt" desc limit ${MOST_LINES})`,
    [tenants, ids, [ACCOUNT_LOCKED_ACTION, ...CODE_ACTIONS], [ACCOUNT_LOCKED_ACTION, ...CODE_ACTIONS].map((action) => `PLATFORM_${action}`)],
  ));
}
