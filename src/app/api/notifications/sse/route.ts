import { requireCurrentUser } from "@/lib/server/auth";
import { unauthorized } from "@/lib/server/http";
import { watchLiveStream } from "@/lib/server/live-stream-checks";
import { comeBackAfterMs, registerLiveStream } from "@/lib/server/live-streams";
import { subscribeToNotifications } from "@/lib/server/realtime-notifications";
import { readUnreadNotificationSnapshot, type NotificationRow } from "@/lib/server/notification-reader";
import { maskNotificationsForUser } from "@/lib/server/notification-privacy";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { RateLimitExceededError } from "@/lib/server/rate-limit";

export const runtime = "nodejs";

// 22 Dec 2026: a person over the general request limit used to get a 401 here. EventSource treats
// any non-200 answer as final, so that tab stopped getting live notifications (inbound-call popups
// included) until it was reloaded. Instead the stream answers with only an SSE `retry:` line and
// closes: the browser reconnects by itself once the window has reset. The spread stops a window
// full of tabs from all coming back in the same second.
const RATE_LIMIT_RETRY_SPREAD_MS = 10_000;

// A page whose stream is paused, because this person has ten newer ones (live-stream-checks.ts), opens it again when
// somebody looks at it (live-stream.ts). A browser that still runs an older page doesn't know the event `paused` and
// comes back by itself, but only after this long, so that its tabs don't push each other out all the time.
const PAUSED_RETRY_FROM_MS = 10 * 60_000;
const PAUSED_RETRY_SPREAD_MS = 10 * 60_000;

function comeBackLater(error: RateLimitExceededError) {
  const delayMs = error.retryAfterSeconds * 1000 + Math.floor(Math.random() * RATE_LIMIT_RETRY_SPREAD_MS);
  return new Response(`retry: ${delayMs}\n\n`, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Retry-After": String(error.retryAfterSeconds),
    },
  });
}

export async function GET(request: Request) {
  // F06 fix (WP05): a session token in a URL query string ends up in server/proxy access logs,
  // browser history and Referer headers -- this route previously accepted one as a fallback
  // (needed only because EventSource can't set a custom Authorization header). Now that
  // sessions are an HttpOnly cookie the browser attaches automatically, EventSource carries it
  // like any other same-origin request, so the token-in-URL path is removed rather than left as
  // still-working-but-deprecated: a stale bookmark or logged URL should not remain a live
  // credential.
  let user: Awaited<ReturnType<typeof requireCurrentUser>>;
  try {
    user = await requireCurrentUser(request);
    if (!user) return unauthorized();
  } catch (error) {
    if (error instanceof RateLimitExceededError) return comeBackLater(error);
    return unauthorized();
  }

  const encoder = new TextEncoder();
  const shown = (rows: NotificationRow[]) => maskNotificationsForUser(user as any, rows);
  let cleanup: (() => void) | null = null;

  const stream = new ReadableStream({
    async start(controller) {
      let unsubscribe: (() => void) | null = null;
      let forgetStream: (() => void) | null = null;
      let forgetWatch: (() => void) | null = null;
      let streamClosed = false;
      let cleanedUp = false;
      const send = (payload: unknown) => {
        if (streamClosed) return false;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          return true;
        } catch {
          streamClosed = true;
          cleanup?.();
          return false;
        }
      };
      const heartbeat = setInterval(() => send({ type: "heartbeat" }), 25_000);

      const closeUnauthorized = () => {
        send({ type: "error", message: "Session no longer valid" });
        streamClosed = true;
        cleanup?.();
        try {
          controller.close();
        } catch {
          // The browser may already have closed the stream.
        }
      };

      const closeForResync = () => {
        streamClosed = true;
        cleanup?.();
        try { controller.close(); } catch { /* Already disconnected. */ }
      };
      cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        streamClosed = true;
        cleanup = null;
        clearInterval(heartbeat);
        forgetWatch?.();
        unsubscribe?.();
        forgetStream?.();
        request.signal.removeEventListener("abort", closeForResync);
      };
      request.signal.addEventListener("abort", closeForResync, { once: true });
      if (request.signal.aborted) { closeForResync(); return; }
      // A restart closes every open stream before it waits for the running requests (web-shutdown.ts).
      forgetStream = registerLiveStream((retryMs) => {
        if (!streamClosed) controller.enqueue(encoder.encode(`retry: ${retryMs}\n\n`));
        closeForResync();
      });
      if (streamClosed) return;
      // A connection that drops (a network change, a lost LISTEN connection) comes back after this long.
      controller.enqueue(encoder.encode(`retry: ${comeBackAfterMs()}\n\n`));
      forgetWatch = watchLiveStream({
        user,
        ip: clientIpFromHeaders(request.headers),
        refuse: closeUnauthorized,
        pause: () => {
          const comeBack = PAUSED_RETRY_FROM_MS + Math.floor(Math.random() * PAUSED_RETRY_SPREAD_MS);
          try { controller.enqueue(encoder.encode(`retry: ${comeBack}\nevent: paused\ndata: {}\n\n`)); } catch { /* Already disconnected. */ }
          closeForResync();
        },
      });

      try {
        // F10 fix: one shared LISTEN connection per web process (see realtime-notifications.ts),
        // not one dedicated connection per browser stream -- this stays bounded regardless of
        // how many streams are open, instead of exhausting the (default max-3) realtime pool.
        unsubscribe = await subscribeToNotifications({ userId: user.id, tenantId: user.tenantId, isPlatformAdmin: user.isPlatformAdmin, shown, send, onResync: closeForResync });
        // An abort can arrive while the shared LISTEN connection is being established.
        if (streamClosed) { unsubscribe(); return; }
      } catch {
        closeForResync();
        return;
      }

      try {
        const unread = await readUnreadNotificationSnapshot({ userId: user.id, tenantId: user.tenantId, isPlatformAdmin: user.isPlatformAdmin, shown });
        send({ type: "snapshot", notifications: unread });
        send({ type: "heartbeat" });
      } catch { closeForResync(); }
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
