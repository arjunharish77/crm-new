const FIRST_WAIT_MS = 4_000;
const LONGEST_WAIT_MS = 60_000;
const FIRST_PAUSE_MS = 1_000;
// The CRM says something at least every 25 seconds. After a minute of silence nobody knows whether the connection still
// stands: a laptop that slept finds it open and dead.
const SILENT_MS = 60_000;

let heardAt: number | null = null;
/** What changes now is being told to this tab: then a page that is looked at again needn't ask what it missed. */
export const isLiveNow = () => heardAt !== null && Date.now() - heardAt < SILENT_MS;

/**
 * A live connection (server-sent events) that comes back. The browser reconnects by itself when a connection
 * drops, but takes any answer other than 200 as final: the 503 the web server gives while the CRM restarts
 * ended it until the page was loaded again. Then a new connection is opened: after about 4 seconds, and after
 * twice as long each further time, up to a minute, with a random part so that all tabs don't return at once.
 *
 * A person keeps ten of these. The CRM pauses the oldest when there is an eleventh (the event `paused`): that tab
 * then waits until somebody looks at it, so that the tabs don't push each other out in turns. What came in
 * meanwhile arrives with the snapshot every new connection starts with.
 * Returns the function that ends it.
 */
export function openLiveStream(url: string, onMessage: (event: MessageEvent) => void): () => void {
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let refused = 0;
  let paused = 0;
  let waiting = false;
  let ended = false;

  const inUse = () => document.visibilityState === "visible" && document.hasFocus();
  const stopWaiting = () => {
    if (!waiting) return;
    waiting = false;
    document.removeEventListener("visibilitychange", lookedAt);
    window.removeEventListener("focus", lookedAt);
  };
  const lookedAt = () => {
    if (document.visibilityState !== "visible") return;
    stopWaiting();
    open();
  };

  const open = () => {
    timer = null;
    if (ended) return;
    const current = new EventSource(url);
    source = current;
    const openedAt = Date.now();
    current.onmessage = (event) => { heardAt = Date.now(); onMessage(event); };
    current.onopen = () => { refused = 0; };
    current.onerror = () => {
      heardAt = null;
      // 2 is EventSource.CLOSED: refused for good. Otherwise the browser is already connecting again.
      if (ended || timer || current.readyState !== 2) return;
      const wait = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** refused);
      refused += 1;
      timer = setTimeout(open, wait * (0.8 + Math.random() * 0.4));
    };
    current.addEventListener("paused", () => {
      current.close();
      heardAt = null;
      if (ended || timer || waiting) return;
      if (Date.now() - openedAt > LONGEST_WAIT_MS) paused = 0;
      if (inUse()) {
        timer = setTimeout(open, Math.min(LONGEST_WAIT_MS, FIRST_PAUSE_MS * 2 ** paused));
        paused += 1;
        return;
      }
      waiting = true;
      document.addEventListener("visibilitychange", lookedAt);
      window.addEventListener("focus", lookedAt);
    });
  };
  open();

  return () => {
    ended = true;
    heardAt = null;
    if (timer) clearTimeout(timer);
    stopWaiting();
    source?.close();
  };
}
