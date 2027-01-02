import { suspendedTenantIds } from "@/lib/repositories/auth-admin-postgres";
import { NetworkNotAllowedError } from "@/lib/server/network-not-allowed-error";
import { validateSessions } from "@/lib/server/sessions";
import { assertWorkspaceNetworkAllowed } from "@/lib/server/workspace-networks";

// The open live streams of this web process, and who may keep theirs (audit January 2027, BE-109).
//
// F05 fix (WP05): the connection-time checks (WP02) confirm the session/tenant are valid when a
// stream OPENS, but a long-lived SSE connection could previously keep delivering notifications
// indefinitely after a mid-connection revocation (logout elsewhere, admin-revoked session,
// tenant suspended) until the browser happened to reconnect on its own. Rechecked on this
// interval instead -- comfortably under the audit's own "auth revocation propagation <=60s"
// target (section 9). One check for all streams together: two statements, however many there are
// (the network rule is kept in memory by workspace-networks.ts).
const CHECK_EVERY_MS = 30_000;
// A check that hangs for this long doesn't keep the next one from starting.
const CHECK_GIVEN_UP_MS = 120_000;

// Each tab keeps one stream. The eleventh pauses the oldest: that page opens its own again when somebody looks at it
// (live-stream.ts), so the tabs of one person don't push each other out in turns.
export const MOST_STREAMS_PER_PERSON = 10;

export type OpenStream = {
  user: { id: string; tenantId: string | null; isPlatformAdmin?: boolean; isPartner?: boolean; isImpersonating?: boolean; impersonatedBy?: string | null; sessionId: string | null };
  ip: string | null;
  /** The person may not go on: says so and ends it. */
  refuse: () => void;
  /** Ends it because this person has newer ones. */
  pause: () => void;
};

const streams = new Set<OpenStream>(); // oldest first
let timer: ReturnType<typeof setInterval> | null = null;
let checkStartedAt: number | null = null;

// An administrator visiting somebody's account has tabs of their own: they never pause that person's.
const holder = ({ user }: OpenStream) => `${user.id} ${user.isImpersonating ? user.impersonatedBy ?? "visit" : ""}`;

/** Returns what to call when the stream ends, for whatever reason. */
export function watchLiveStream(stream: OpenStream): () => void {
  const theirs = [...streams].filter((open) => holder(open) === holder(stream));
  streams.add(stream);
  for (const oldest of theirs.slice(0, Math.max(0, theirs.length + 1 - MOST_STREAMS_PER_PERSON))) {
    streams.delete(oldest);
    oldest.pause();
  }
  timer ??= setInterval(() => void checkLiveStreams(), CHECK_EVERY_MS);
  timer.unref?.();
  return () => {
    streams.delete(stream);
    if (streams.size || !timer) return;
    clearInterval(timer);
    timer = null;
    checkStartedAt = null;
  };
}

async function checkLiveStreams() {
  const startedAt = Date.now();
  if (checkStartedAt !== null && startedAt - checkStartedAt < CHECK_GIVEN_UP_MS) return;
  checkStartedAt = startedAt;
  try {
    await refuseWhoMayNotGoOn([...streams]);
  } catch {
    // A transient DB error during the recheck shouldn't kill otherwise-healthy streams: nothing is
    // closed, and the next time (or the connection's own natural reconnect) tries again.
  } finally {
    if (checkStartedAt === startedAt) checkStartedAt = null;
  }
}

async function refuseWhoMayNotGoOn(open: OpenStream[]) {
  const answers = await validateSessions([...new Set(open.flatMap(({ user }) => user.sessionId ?? []))]);
  const inUse = open.filter((stream) => {
    const answer = stream.user.sessionId ? answers.get(stream.user.sessionId) : null;
    if (answer && answer !== "UNKNOWN" && !answer.valid) stream.refuse();
    // "UNKNOWN": nobody can tell, so nothing is decided about it now.
    return answer === null || (answer !== undefined && answer !== "UNKNOWN" && answer.valid);
  });

  const allowed: OpenStream[] = [];
  const unreadable = new Set<string>();
  for (const stream of inUse) {
    const { user, ip } = stream;
    if (!user.tenantId || user.isPlatformAdmin || unreadable.has(user.tenantId)) continue;
    // A workspace that narrows its networks (or turns partners back in) closes streams that
    // are open from an address it no longer allows.
    try {
      if (!user.isImpersonating) await assertWorkspaceNetworkAllowed({ id: user.id, tenantId: user.tenantId, isPartner: !!user.isPartner }, ip);
      allowed.push(stream);
    } catch (error) {
      if (error instanceof NetworkNotAllowedError) stream.refuse();
      else unreadable.add(user.tenantId);
    }
  }

  const suspended = await suspendedTenantIds([...new Set(allowed.map(({ user }) => user.tenantId!))]);
  for (const stream of allowed) if (suspended.has(stream.user.tenantId!)) stream.refuse();
}
