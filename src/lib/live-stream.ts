const FIRST_WAIT_MS = 4_000;
const LONGEST_WAIT_MS = 60_000;

/**
 * A live connection (server-sent events) that comes back. The browser reconnects by itself when a connection
 * drops, but takes any answer other than 200 as final: the 503 the web server gives while the CRM restarts
 * ended it until the page was loaded again. Then a new connection is opened: after about 4 seconds, and after
 * twice as long each further time, up to a minute, with a random part so that all tabs don't return at once.
 * Returns the function that ends it.
 */
export function openLiveStream(url: string, onMessage: (event: MessageEvent) => void): () => void {
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let refused = 0;
  let ended = false;

  const open = () => {
    timer = null;
    if (ended) return;
    const current = new EventSource(url);
    source = current;
    current.onmessage = onMessage;
    current.onopen = () => { refused = 0; };
    current.onerror = () => {
      // 2 is EventSource.CLOSED: refused for good. Otherwise the browser is already connecting again.
      if (ended || timer || current.readyState !== 2) return;
      const wait = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** refused);
      refused += 1;
      timer = setTimeout(open, wait * (0.8 + Math.random() * 0.4));
    };
  };
  open();

  return () => {
    ended = true;
    if (timer) clearTimeout(timer);
    source?.close();
  };
}
