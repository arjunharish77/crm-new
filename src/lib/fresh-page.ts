import { resetSessionCaches } from "@/lib/session-cache-registry";

// Another person from here on: after signing in or out, and when a Super Admin's visit starts or ends. The browser loads
// the page from the start, so nothing that ran or was kept for the person before goes on (FE-03, audit of January 2027).

const NOTICE_KEY = "crm.sign-in-notice";

/** Replaces the page that was open: Back doesn't return to it. */
export function openAfresh(path: string) {
  resetSessionCaches();
  window.location.replace(path);
}

/** Words for the sign-in page that opens next. */
export function leaveNotice(words: string) {
  try { sessionStorage.setItem(NOTICE_KEY, words); } catch { /* It isn't shown, then. */ }
}

export function takeNotice(): string | null {
  try {
    const words = sessionStorage.getItem(NOTICE_KEY);
    sessionStorage.removeItem(NOTICE_KEY);
    return words;
  } catch { return null; }
}
