import { isLiveNow } from "@/lib/live-stream";
import { REALTIME_RESYNC_EVENT, RECORD_INVALIDATED_EVENT } from "@/lib/realtime-events";

/**
 * Calls `run` when the server says something behind `ref` changed, and after a reconnect. The signal carries no content:
 * `run` reads through the normal API. A tab nobody looks at asks nothing (FE-07, audit of January 2027): it remembers
 * that something changed and asks once, when it is looked at again. Then it also asks when the live connection is down,
 * because it may have missed something; with `always`, each time (for what isn't signalled completely).
 * Returns the function that ends it.
 */
export function whenChanged(ref: string | null, run: () => void, { always = false } = {}): () => void {
  let missed = false;
  const seen = () => document.visibilityState === "visible";
  const changed = () => { if (seen()) run(); else missed = true; };
  const onChange = (event: Event) => { if (ref && (event as CustomEvent<{ refs?: string[] }>).detail?.refs?.includes(ref)) changed(); };
  const onLook = () => {
    if (!seen() || (!missed && !always && isLiveNow())) return;
    missed = false;
    run();
  };
  window.addEventListener(RECORD_INVALIDATED_EVENT, onChange);
  window.addEventListener(REALTIME_RESYNC_EVENT, changed);
  document.addEventListener("visibilitychange", onLook);
  return () => {
    window.removeEventListener(RECORD_INVALIDATED_EVENT, onChange);
    window.removeEventListener(REALTIME_RESYNC_EVENT, changed);
    document.removeEventListener("visibilitychange", onLook);
  };
}

/** Calls `run` now, or when this tab is first looked at. Returns the function that ends the wait. */
export function whenLookedAt(run: () => void): () => void {
  if (document.visibilityState === "visible") { run(); return () => undefined; }
  const onLook = () => {
    if (document.visibilityState !== "visible") return;
    end();
    run();
  };
  const end = () => document.removeEventListener("visibilitychange", onLook);
  document.addEventListener("visibilitychange", onLook);
  return end;
}
