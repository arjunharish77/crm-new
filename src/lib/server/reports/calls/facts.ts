import { CALL_LIST_SHOWS, type CallListName } from "@/lib/call-report-keys";
import { countWhere, type CallEnv, type CallSql, type Measures } from "@/lib/server/reports/calls/query";

// What each figure counts, written once. A report's figure is count(rows where condition) and its
// drill-down list is the same rows where the same condition, so the two always agree
// (scripts/call-reports-smoke.ts checks every one).

type Conditions<L extends CallListName> = Record<keyof (typeof CALL_LIST_SHOWS)[L]["shows"], string>;

/** The conditions of every list, on a row of its set (alias f). */
export function listConditions(env: Pick<CallEnv, "settings">): { [L in CallListName]: Conditions<L> } {
  const good = Math.trunc(env.settings.goodConversationSeconds); // a validated whole number
  return {
    calls: { all: "true", made: "not f.incoming", received: "f.incoming", connected: "f.connected", good: `f.connected and f.seconds >= ${good}`, not_connected: "f.finished and not f.connected", without_disposition: "f.connected and not f.disposed" },
    dispositions: { all: "true", linked: "f.call is not null", unlinked: "f.call is null", follow_up: `f."callbackAt" is not null` },
    callbacks: { all: "true", done: "f.state in ('ON_TIME', 'LATE')", on_time: "f.state = 'ON_TIME'", late: "f.state = 'LATE'", missed: "f.state = 'MISSED'", upcoming: "f.state = 'UPCOMING'" },
    coverage: { all: "true", never_called: `f."lastContact" is null`, never_connected: "coalesce(f.attempts, 0) > 0 and f.connected = 0", not_followed_up: "f.overdue", callback_missed: "coalesce(f.missed, false) and not coalesce(f.later, false)" },
    attempts: { all: "true", reached: "f.state = 'REACHED'", given_up: "f.state = 'GIVEN_UP'", trying: "f.state = 'TRYING'" },
    missed: { all: "true", called_back: "f.state = 'CALLED_BACK'", got_through: "f.state = 'GOT_THROUGH'", waiting: "f.state = 'WAITING'" },
    results: { all: "true", moved: `f."movedAt" is not null`, won: `f."wonAt" is not null`, lost: `f."lostAt" is not null` },
  };
}

/** The set a list reads, its order, and how to add it to a query. */
export const LIST_SETS: Record<CallListName, { set: string; order: string; add: (sql: CallSql) => Promise<void> }> = {
  calls: { set: "calls", order: "f.at desc, f.id", add: (sql) => sql.addCalls() },
  dispositions: { set: "dispositions", order: "f.at desc, f.id", add: (sql) => sql.addDispositions() },
  callbacks: { set: "callbacks", order: `f."callbackAt" desc, f.id`, add: (sql) => sql.addCallbacks() },
  coverage: { set: "coverage", order: `f."lastContact" asc nulls first, f."assignedAt" asc, f.id`, add: (sql) => sql.addCoverage() },
  attempts: { set: "attempts", order: "f.at desc, f.id", add: (sql) => sql.addAttempts() },
  missed: { set: "missed", order: "f.at desc, f.id", add: (sql) => sql.addMissed() },
  results: { set: "results", order: "f.at desc, f.id", add: (sql) => sql.addResults() },
};

export function callMeasures(env: Pick<CallEnv, "settings">) {
  const is = listConditions(env).calls;
  return {
    calls: countWhere(is.all),
    made: countWhere(is.made),
    received: countWhere(is.received),
    finished: countWhere("f.finished"),
    connected: countWhere(is.connected),
    good: countWhere(is.good),
    talkSeconds: "coalesce(sum(f.seconds) filter (where f.connected), 0)::float8",
    leadsCalled: "count(distinct f.lead) filter (where not f.incoming)::int",
    undisposed: countWhere(is.without_disposition),
  } satisfies Measures;
}

export function dispositionMeasures(env: Pick<CallEnv, "settings">) {
  const is = listConditions(env).dispositions;
  return { dispositions: countWhere(is.all), linked: countWhere(is.linked), unlinked: countWhere(is.unlinked), followUpsSet: countWhere(is.follow_up) } satisfies Measures;
}

export function callbackMeasures(env: Pick<CallEnv, "settings">) {
  const is = listConditions(env).callbacks;
  return { due: countWhere(is.all), done: countWhere(is.done), onTime: countWhere(is.on_time), late: countWhere(is.late), missed: countWhere(is.missed), upcoming: countWhere(is.upcoming) } satisfies Measures;
}
