import { query } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { peekRateLimit } from "@/lib/server/rate-limit";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import {
  ACCOUNT_LOCKED_ACTION, ACTIVITY_COUNT_LIMIT, FAILED_SIGN_IN_ACTIONS, LOCKOUT_STAGES, REPEATED_FAILURES, SIGN_IN_ENTITY_TYPES,
  activityPaging, lockoutMoments, mergeLockouts, signInAuditMatch, signInIncludesSessions, signInKind, signInReasonKey, tallyLockouts,
  type ActivityRange, type SignInView,
} from "@/lib/security-activity";

// Settings › Security & compliance › Sign-in activity (old checklist #38 / #121): is someone trying to
// get into our accounts, and is anyone locked out? Read-only, for workspace admins (the route checks).
//
// What a workspace may see: only what is saved under its own workspace. A failed sign-in is saved
// (login/route.ts) only when the email belongs to a user, and then in that user's workspace, so an
// attempt on another workspace's account or on an address nobody has is never in these answers. The
// email shown is the saved address of this workspace's own user, never what somebody typed.
//
// Sources: "AuditLog" (failed sign-ins, two-factor failures, lockouts, password and two-factor changes) and
// "UserSession" (sign-ins that worked). A lockout is its own audit line, ACCOUNT_LOCKED, written by the
// sign-in route when the limit is reached (owner decision 10, 25 Dec 2026). For the time before a
// workspace's first such line, lockouts are still worked out from the failures and the workspace's own
// limit, as they were before. "Locked out now" is read from the live counter.

export type SqlQuery = { text: string; values: unknown[] };
export type SignInFilters = { view: SignInView; reason?: string | null; userId?: string | null };
type Admin = { id: string; tenantId: string | null };

/** The newest password failures looked at when lockouts are worked out. */
export const LOCKOUT_SCAN_LIMIT = 20_000;
/** Accounts shown beside the chart. */
const TOP_ACCOUNTS = 8;
/** Accounts whose live counter is read for "locked out now". */
const LOCKED_NOW_CANDIDATES = 100;

// Each part of the list: its own rows in the range, newest first, cut to what the page can need.
// $1 workspace, $2 from, $3 before.
function listBranches(tenantId: string, range: ActivityRange, filters: SignInFilters, take: number | null) {
  const values: unknown[] = [tenantId, range.from, range.before];
  const add = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const cut = take === null ? "" : ` limit ${add(take)}`;
  const branches: string[] = [];
  const match = signInAuditMatch(filters.view, filters.reason);
  if (match) {
    const where = [
      `a."tenantId" = $1`,
      `a."entityType" = any(${add([...SIGN_IN_ENTITY_TYPES])}::text[])`,
      `a.action = any(${add(match.actions)}::text[])`,
      `a."createdAt" >= $2`, `a."createdAt" < $3`,
    ];
    if (match.stage) where.push(`a.diff->>'stage' = ${add(match.stage)}`);
    if (filters.userId) where.push(`a."entityId" = ${add(filters.userId)}`);
    branches.push(
      `(select 'a:' || a.id as id, a."createdAt" as "at", a.action, a."entityId" as "accountId", a."userId" as "actorId",
               a.diff->>'stage' as stage, a.diff->>'ip' as ip, null::text as "userAgent", (a.metadata->>'impersonatedBy') is not null as support
        from "AuditLog" a where ${where.join(" and ")}
        order by a."createdAt" desc, a.id desc${cut})`,
    );
  }
  if (signInIncludesSessions(filters.view, filters.reason)) {
    const where = [`s."tenantId" = $1`, `s."isImpersonation" = false`, `s."createdAt" >= $2`, `s."createdAt" < $3`];
    if (filters.userId) where.push(`s."userId" = ${add(filters.userId)}`);
    branches.push(
      `(select 's:' || s.id as id, s."createdAt" as "at", 'SIGNED_IN'::text as action, s."userId" as "accountId", s."userId" as "actorId",
               null::text as stage, s."ipAddress" as ip, s."userAgent", false as support
        from "UserSession" s where ${where.join(" and ")}
        order by s."createdAt" desc, s.id desc${cut})`,
    );
  }
  return { branches, values, add };
}

/** One page of the list, with the names of this workspace's own people. */
export function signInListSql(tenantId: string, range: ActivityRange, filters: SignInFilters, paging: { pageSize: number; offset: number }): SqlQuery | null {
  const { branches, values, add } = listBranches(tenantId, range, filters, paging.offset + paging.pageSize);
  if (!branches.length) return null;
  const text = `select p.*, account.name as "accountName", account.email as "accountEmail", actor.name as "actorName", actor.email as "actorEmail",
       -- A sign-in from an address this person never used before gets its own audit line just before the session.
       (p.action = 'SIGNED_IN' and exists (
          select 1 from "AuditLog" n
          where n."tenantId" = $1 and n."userId" = p."accountId" and n.action = 'SUSPICIOUS_LOGIN_NEW_IP'
            and n."createdAt" >= p."at" - interval '1 minute' and n."createdAt" <= p."at" + interval '5 seconds')) as "newAddress"
     from (
       select * from (${branches.join(" union all ")}) u
       order by u."at" desc, u.id desc
       limit ${add(paging.pageSize)} offset ${add(paging.offset)}
     ) p
     left join "User" account on account.id = p."accountId" and account."tenantId" = $1
     left join "User" actor on actor.id = p."actorId" and actor."tenantId" = $1
     order by p."at" desc, p.id desc`;
  return { text, values };
}

/** How many rows the list has, counted up to ACTIVITY_COUNT_LIMIT. */
export function signInCountSql(tenantId: string, range: ActivityRange, filters: SignInFilters): SqlQuery | null {
  const { branches, values } = listBranches(tenantId, range, filters, ACTIVITY_COUNT_LIMIT);
  if (!branches.length) return null;
  return { text: `select count(*)::int as count from (select 1 from (${branches.join(" union all ")}) u limit ${ACTIVITY_COUNT_LIMIT}) c`, values };
}

const FAILED_WHERE = `a."tenantId" = $1 and a."entityType" = any($4::text[]) and a.action = any($5::text[]) and a."createdAt" >= $2 and a."createdAt" < $3`;
const failedValues = (tenantId: string, range: ActivityRange) => [tenantId, range.from, range.before, [...SIGN_IN_ENTITY_TYPES], FAILED_SIGN_IN_ACTIONS];

/** Failed sign-ins and sign-ins for each day of the range, in the workspace's time zone, empty days included. */
export function signInDaysSql(tenantId: string, range: ActivityRange, timeZone: string): SqlQuery {
  return {
    text: `with days as (
         select generate_series(($2::timestamptz at time zone $6::text)::date, (($3::timestamptz - interval '1 millisecond') at time zone $6::text)::date, interval '1 day')::date as day
       ), failed as (
         select (a."createdAt" at time zone $6::text)::date as day, count(*)::int as n from "AuditLog" a where ${FAILED_WHERE} group by 1
       ), signed as (
         select (s."createdAt" at time zone $6::text)::date as day, count(*)::int as n from "UserSession" s
         where s."tenantId" = $1 and s."isImpersonation" = false and s."createdAt" >= $2 and s."createdAt" < $3 group by 1
       )
       select to_char(d.day, 'YYYY-MM-DD') as day, coalesce(f.n, 0) as failed, coalesce(g.n, 0) as "signedIn"
       from days d left join failed f on f.day = d.day left join signed g on g.day = d.day
       order by d.day`,
    values: [...failedValues(tenantId, range), timeZone],
  };
}

/** The totals of the range and the accounts with the most failed sign-ins. No rows when nothing failed. */
export function signInTopSql(tenantId: string, range: ActivityRange): SqlQuery {
  return {
    text: `with f as (
         select a."entityId" as "accountId", count(*)::int as failed, max(a."createdAt") as "lastFailedAt", count(distinct a.diff->>'ip')::int as addresses
         from "AuditLog" a where ${FAILED_WHERE} group by a."entityId"
       )
       select t.*, u.name, u.email,
              (select coalesce(sum(f.failed), 0)::int from f) as "failedTotal",
              (select count(*)::int from f where f.failed >= $6) as repeated
       from (select * from f order by f.failed desc, f."lastFailedAt" desc limit ${TOP_ACCOUNTS}) t
       left join "User" u on u.id = t."accountId" and u."tenantId" = $1
       order by t.failed desc, t."lastFailedAt" desc`,
    values: [...failedValues(tenantId, range), REPEATED_FAILURES],
  };
}

export function signedInCountSql(tenantId: string, range: ActivityRange): SqlQuery {
  return {
    text: `select count(*)::int as count from "UserSession" s where s."tenantId" = $1 and s."isImpersonation" = false and s."createdAt" >= $2 and s."createdAt" < $3`,
    values: [tenantId, range.from, range.before],
  };
}

const FIRST_SAVED_LOCKOUT = `(select min(l."createdAt") from "AuditLog" l where l."tenantId" = $1 and l."entityType" = 'AUTH' and l.action = '${ACCOUNT_LOCKED_ACTION}')`;

/**
 * The password failures of the range (the ones that count towards a lockout), newest first: only those from
 * before the workspace's first saved lockout. From that line on, lockouts are counted from their own lines.
 */
export function lockoutFailuresSql(tenantId: string, range: ActivityRange): SqlQuery {
  return {
    text: `select a."entityId" as "userId", a."createdAt" as "at" from "AuditLog" a
       where a."tenantId" = $1 and a."entityType" = 'AUTH' and a.action = 'LOGIN_FAILED' and a."createdAt" >= $2 and a."createdAt" < $3
         and a.diff->>'stage' = any($4::text[])
         and a."createdAt" < coalesce(${FIRST_SAVED_LOCKOUT}, 'infinity'::timestamptz)
       order by a."createdAt" desc limit ${LOCKOUT_SCAN_LIMIT + 1}`,
    values: [tenantId, range.from, range.before, [...LOCKOUT_STAGES]],
  };
}

/** The lockouts saved in the range, newest first. */
export function savedLockoutsSql(tenantId: string, range: ActivityRange): SqlQuery {
  return {
    text: `select a."entityId" as "userId", a."createdAt" as "at" from "AuditLog" a
       where a."tenantId" = $1 and a."entityType" = 'AUTH' and a.action = '${ACCOUNT_LOCKED_ACTION}' and a."createdAt" >= $2 and a."createdAt" < $3
       order by a."createdAt" desc limit ${LOCKOUT_SCAN_LIMIT + 1}`,
    values: [tenantId, range.from, range.before],
  };
}

/** Since when this workspace's lockouts are saved, and whether that covers the whole range (compared in the database). */
export function lockoutsSavedSinceSql(tenantId: string, range: ActivityRange): SqlQuery {
  return {
    text: `select f.since, coalesce(f.since <= $2::timestamptz, false) as "coversRange" from (select ${FIRST_SAVED_LOCKOUT} as since) f`,
    values: [tenantId, range.from],
  };
}

/** Accounts with a password failure inside the lockout time: the only ones that can be locked right now. */
export function lockedNowCandidatesSql(tenantId: string, windowMinutes: number): SqlQuery {
  return {
    text: `select c."accountId", u.name, u.email from (
         select distinct a."entityId" as "accountId" from "AuditLog" a
         where a."tenantId" = $1 and a."entityType" = 'AUTH' and a.action = 'LOGIN_FAILED' and a."createdAt" >= now() - make_interval(mins => $2::int)
         limit ${LOCKED_NOW_CANDIDATES}
       ) c join "User" u on u.id = c."accountId" and u."tenantId" = $1`,
    values: [tenantId, Math.max(1, Math.trunc(windowMinutes))],
  };
}

const person = (id: string | null, name: string | null, email: string | null) => (id ? { id, name: name || email || "A removed account", email: email ?? "" } : null);

export async function listSignInActivity(user: Admin, range: ActivityRange, filters: SignInFilters, pageInput: { page?: unknown; pageSize?: unknown } = {}) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const paging = activityPaging(pageInput);
  const list = signInListSql(user.tenantId, range, filters, paging);
  const count = signInCountSql(user.tenantId, range, filters);
  if (!list || !count) return { data: [], total: 0, totalIsCapped: false, page: paging.page, pageSize: paging.pageSize };
  const [rows, counted] = await Promise.all([query<any>(list.text, list.values), query<{ count: number }>(count.text, count.values)]);
  const total = Number(counted[0]?.count ?? 0);
  return {
    data: rows.map((row) => {
      const reason = signInReasonKey(row.action, row.stage);
      return {
        id: row.id as string,
        at: row.at as string,
        kind: signInKind(reason),
        reason,
        newAddress: !!row.newAddress,
        account: person(row.accountId, row.accountName, row.accountEmail),
        // Someone else did it for the account (an admin made a reset link).
        by: row.actorId && row.actorId !== row.accountId ? person(row.actorId, row.actorName, row.actorEmail) : null,
        ip: (row.ip as string | null) || null,
        userAgent: (row.userAgent as string | null) || null,
        support: !!row.support,
      };
    }),
    total,
    totalIsCapped: total >= ACTIVITY_COUNT_LIMIT,
    page: paging.page,
    pageSize: paging.pageSize,
  };
}

export async function getSignInSummary(user: Admin, range: ActivityRange) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const tenantId = user.tenantId;
  const [timeZone, policy] = await Promise.all([getTenantTimeZone(tenantId), getEffectiveSecurityPolicy(tenantId)]);
  const maxAttempts = Number(policy.maxLoginAttempts) || 0;
  const minutes = Number(policy.lockoutDurationMinutes) || 0;
  const run = <T extends Record<string, any>>(sql: SqlQuery) => query<T>(sql.text, sql.values);
  const [days, top, signedIn, failures, saved, savedSince, candidates] = await Promise.all([
    run<{ day: string; failed: number; signedIn: number }>(signInDaysSql(tenantId, range, timeZone)),
    run<any>(signInTopSql(tenantId, range)),
    run<{ count: number }>(signedInCountSql(tenantId, range)),
    run<{ userId: string; at: string }>(lockoutFailuresSql(tenantId, range)),
    run<{ userId: string; at: string }>(savedLockoutsSql(tenantId, range)),
    run<{ since: string | null; coversRange: boolean }>(lockoutsSavedSinceSql(tenantId, range)),
    minutes > 0 && maxAttempts > 0 ? run<{ accountId: string; name: string | null; email: string }>(lockedNowCandidatesSql(tenantId, minutes)) : Promise.resolve([]),
  ]);
  const lockoutsCapped = failures.length > LOCKOUT_SCAN_LIMIT || saved.length > LOCKOUT_SCAN_LIMIT;
  // Saved lockouts, and for the time before the first saved one, those worked out from the failures.
  const lockouts = tallyLockouts(mergeLockouts(saved.slice(0, LOCKOUT_SCAN_LIMIT), lockoutMoments(failures.slice(0, LOCKOUT_SCAN_LIMIT), maxAttempts, minutes)));

  // The live counter of each account that failed lately (the same key login/route.ts counts on). Reading it changes nothing.
  const lockedNow = (await Promise.all(candidates.map(async (candidate) => {
    const peek = await peekRateLimit({ key: `login-lockout:user:${candidate.accountId}`, limit: maxAttempts, windowSeconds: minutes * 60 }).catch(() => null);
    if (!peek || peek.allowed) return null;
    return { id: candidate.accountId, name: candidate.name || candidate.email, email: candidate.email, minutesLeft: Math.max(1, Math.ceil(peek.resetSeconds / 60)) };
  }))).filter((entry): entry is NonNullable<typeof entry> => entry !== null).sort((a, b) => b.minutesLeft - a.minutesLeft);

  return {
    range,
    totals: {
      failed: Number(top[0]?.failedTotal ?? 0),
      repeated: Number(top[0]?.repeated ?? 0),
      signedIn: Number(signedIn[0]?.count ?? 0),
      lockouts: lockouts.total,
      lockoutsCapped,
      lockedNow: lockedNow.length,
    },
    // The workspace's own limit, so the screen can say what "locked out" means here; and since when a
    // lockout is saved as it happens (null: none yet), so the screen can say how far back the figure is exact.
    lockout: {
      maxAttempts, minutes, repeatedFrom: REPEATED_FAILURES,
      savedSince: savedSince[0]?.since ? new Date(savedSince[0].since).toISOString() : null,
      savedForWholeRange: !!savedSince[0]?.coversRange,
    },
    lockedNow,
    days: days.map((row) => ({ day: row.day, failed: Number(row.failed), signedIn: Number(row.signedIn) })),
    top: top.map((row) => ({
      id: row.accountId as string,
      name: (row.name || row.email || "A removed account") as string,
      email: (row.email ?? "") as string,
      failed: Number(row.failed),
      lastFailedAt: row.lastFailedAt as string,
      addresses: Number(row.addresses),
      lockouts: lockouts.byUser.get(row.accountId)?.count ?? 0,
    })),
  };
}
