// The answers this web process keeps open for a long time (the live notifications). They never end by
// themselves, so a restart has to close them before it waits for the running requests (web-shutdown.ts).
// On globalThis, like the database pools: Next builds instrumentation.ts and the routes separately.
type CloseStream = (retryMs: number) => void;
type Registry = { open: Set<CloseStream>; stopping: boolean };

const RETRY_FROM_MS = 2_000;
const RETRY_TO_MS = 15_000;

function registry(): Registry {
  const shared = globalThis as typeof globalThis & { __crmLiveStreams?: Registry };
  return (shared.__crmLiveStreams ??= { open: new Set(), stopping: false });
}

/** Each browser gets its own time to come back after its stream ended, so they don't all return in the same second. */
export function comeBackAfterMs() {
  return RETRY_FROM_MS + Math.floor(Math.random() * (RETRY_TO_MS - RETRY_FROM_MS + 1));
}

function closeOne(close: CloseStream) {
  try {
    close(comeBackAfterMs());
  } catch {
    // The browser may already be gone.
  }
}

/** `close` must tell the browser when to come back and end the stream. Returns what to call when the stream ends by itself. */
export function registerLiveStream(close: CloseStream): () => void {
  const streams = registry();
  if (streams.stopping) {
    closeOne(close);
    return () => undefined;
  }
  streams.open.add(close);
  return () => void streams.open.delete(close);
}

export function closeLiveStreams(): number {
  const streams = registry();
  streams.stopping = true;
  const open = [...streams.open];
  streams.open.clear();
  open.forEach(closeOne);
  return open.length;
}

/** Test-only. */
export function resetLiveStreamsForTests() {
  delete (globalThis as { __crmLiveStreams?: Registry }).__crmLiveStreams;
}
