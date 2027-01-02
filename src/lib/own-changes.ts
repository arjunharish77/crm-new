import { QueryClient } from "@tanstack/react-query";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";
import { dropSharedLists, sharedListAccess } from "@/lib/shared-list-store";

// What this tab has read, kept in memory so that going back shows it at once (FE-06, audit of January 2027). Read it
// through useKeptAnswer and useKeptList (hooks/use-kept-answer.ts). The rules:
//   1. what is kept is shown while the server is asked again, never instead of asking (only the workspace's setup may
//      wait a little: `freshMs`);
//   2. it belongs to one person, in one workspace, with the access they have now, and is gone on sign-out, sign-in and
//      impersonation. Nothing is written to the computer;
//   3. a change made here is never shown as it was before: the rows it touched wait for the new answer, and an answer
//      that was on its way during the change is asked for again (readUntouched).
const KEPT_MS = 10 * 60_000;

const makeClient = () => new QueryClient({
  // apiFetch already waits, repeats and ends requests by itself; a page decides when it asks again.
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, networkMode: "always", gcTime: KEPT_MS } },
});
let client: QueryClient | null = null;
/** On the server memory is shared by everybody: nothing is kept there. */
export const keptAnswers = () => (typeof window === "undefined" ? makeClient() : (client ??= makeClient()));

/** Under which name something is kept for this person. `kind`: "answer" (the address) or a name of its own. */
export const keptKey = (kind: string, name: string) => [sessionCacheScope(), sharedListAccess(), kind, name];

// Addresses whose changes concern records, not the workspace's setup: fields, types, statuses, people and teams stay
// as they are. Anything that isn't named here drops what is kept of the setup, so a forgotten address only costs a call.
const ABOUT_RECORDS = /^\/(leads|opportunities|tasks|activities|cases|notes|bookings|notifications|first-calls|dedupe\/(matches|merge|unmerge)|lead-lists\/[^/]+\/members|call-queues\/[^/]+\/(claim|release)|task-queues\/[^/]+\/auto-assign|agent-availability|communications\/(compose|whatsapp\/chats|outbox)|integrations\/telephony\/(click-to-call|call-logs)|applications(?!\/numbering)|saved-views\/[^/]+\/open|ai\/(assist|draft-communication))(?=[/?]|$)/;
// List or board, row height, the menu: a person's own choices, saved while they work. People and types stay as they are.
const OWN_CHOICES = "/settings/personalization";
// Another person, or the same one afresh: the page is opened anew right after, so nothing is asked again on this one.
const CHANGES_WHO = /^\/(auth\/(login|logout|mfa\/verify)|platform-admin\/(impersonate|exit-impersonation))(?=[/?]|$)/;
export const isAboutRecords = (endpoint: string) => ABOUT_RECORDS.test(endpoint);
// Changes records without saying which: an approval, an undo, a restore, records shared out. Then any may be changed.
const CHANGES_ANY = /^\/(approvals|ai-requests|assignment\/reassign|recycle-bin|dedupe\/(merge|unmerge)|next-best-action\/(approvals|recommendations)|(leads|opportunities)\/bulk\/field\/changes|task-queues\/[^/]+\/auto-assign)(?=[/?]|$)/;

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MOST_CHANGES = 20_000;
// The records a change sent from this tab named, and when it was done.
const changed = new Map<string, number>();
const ANY = "any";
type Change = { named: string[]; done: Promise<void> };
/** Those that are being saved right now. */
const saving = new Set<Change>();

// Never the same moment twice: what was asked for right after a save is newer than the save.
let last = 0;
export const moment = () => (last = Math.max(Date.now(), last + 1));

// The record whose page is open is meant too, when the change doesn't name it (a task ticked on a lead's page).
function namedIn(endpoint: string, body: unknown): string[] {
  const page = typeof window === "undefined" ? "" : window.location.pathname;
  const ids = (`${endpoint} ${typeof body === "string" ? body : ""} ${page}`.match(ID) ?? []).map((id) => id.toLowerCase());
  return CHANGES_ANY.test(endpoint) ? [...ids, ANY] : ids;
}

/** apiFetch calls this before every change it sends, and what it returns when it is over. */
export function startOwnChange(endpoint: string, body?: unknown): () => void {
  let over = () => {};
  const change: Change = { named: namedIn(endpoint, body), done: new Promise((resolve) => { over = resolve; }) };
  saving.add(change);
  return () => {
    saving.delete(change);
    noteOwnChange(endpoint, body, change.named);
    over();
  };
}

/** A change is over, also one that failed: it may have been done all the same. */
export function noteOwnChange(endpoint: string, body?: unknown, named = namedIn(endpoint, body)) {
  const at = moment();
  if (endpoint === OWN_CHOICES || CHANGES_WHO.test(endpoint)) dropSharedLists();
  else if (!isAboutRecords(endpoint)) {
    dropSharedLists();
    const setup = { predicate: (query: { meta?: Record<string, unknown> }) => query.meta?.setup === true };
    // What is on the screen stays there and is asked again; the rest is gone.
    keptAnswers().removeQueries({ ...setup, type: "inactive" });
    void keptAnswers().invalidateQueries(setup);
  }
  if (!named.length) return;
  // Forgetting which were changed means that any may be.
  if (changed.size + named.length > MOST_CHANGES) { changed.clear(); changed.set(ANY, at); }
  for (const id of named) changed.set(id, at);
}

type Row = { id?: unknown; leadId?: unknown; opportunityId?: unknown };
const idsOf = (row: Row) => [row.id, row.leadId, row.opportunityId].flatMap((id) => (typeof id === "string" ? [id.toLowerCase()] : []));
/** Was this record, or the lead or opportunity it belongs to, changed here since `askedAt`? */
export function changedHereSince(row: Row, askedAt: number): boolean {
  return [ANY, ...idsOf(row)].some((id) => (changed.get(id) ?? -1) >= askedAt);
}

const MOST_TURNS = 4;
/**
 * Asks, and asks again when one of the `records` in the answer was changed here in the meantime: such an answer may have
 * left the server before the change, and would put the old value back on the screen.
 */
export async function readUntouched<T>(ask: () => Promise<T>, records: (answer: T) => Row[]): Promise<Kept<T>> {
  for (let turn = 1; ; turn += 1) {
    const askedAt = moment();
    const answer = await ask();
    const rows = records(answer);
    const ids = new Set(rows.flatMap(idsOf));
    // While a change is being saved nobody can say which value an answer has.
    const running = rows.length ? [...saving].filter((change) => change.named.some((id) => id === ANY || ids.has(id))) : [];
    await Promise.all(running.map((change) => change.done));
    if (turn === MOST_TURNS || !rows.some((row) => changedHereSince(row, askedAt))) return { askedAt, answer };
  }
}

export type Kept<T> = { askedAt: number; answer: T };
/** For a screen that puts together what it shows by itself (a record's page, the board): keeps it... */
export function keep<T>(kind: string, name: string, answer: T, askedAt: number) {
  keptAnswers().setQueryData<Kept<T>>(keptKey(kind, name), { askedAt, answer });
}
/** ...and gives it back, unless one of the `records` in it was changed here since. */
export function keptUnchanged<T>(kind: string, name: string, records: (answer: T) => Row[]): T | null {
  const kept = keptAnswers().getQueryData<Kept<T>>(keptKey(kind, name));
  return kept && !records(kept.answer).some((row) => changedHereSince(row, kept.askedAt)) ? kept.answer : null;
}

registerSessionCache(() => {
  client?.clear();
  changed.clear();
  last = 0;
});
