// Where a visitor came from: kept in this browser until they sign up or send an enquiry, and sent along then. Only the
// campaign words of the address, the first page, the site before it and a partner's code; nothing about the person.

type Arrival = { campaign?: Record<string, string>; landing?: string; referrer?: string; ref?: string };
const keyOf = (portalId: string) => `portal-arrival:${portalId}`;
const CAMPAIGN = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid"];

export function rememberArrival(portalId: string) {
  try {
    const search = new URLSearchParams(window.location.search), campaign = Object.fromEntries(CAMPAIGN.flatMap((key) => { const value = search.get(key)?.slice(0, 200); return value ? [[key, value]] : []; })), ref = search.get("ref")?.slice(0, 64);
    const known = readArrival(portalId), isNew = Object.keys(campaign).length > 0;
    if (known && !isNew && !ref) return;
    let referrer: string | undefined;
    try { const from = new URL(document.referrer); if (from.host !== window.location.host) referrer = from.host; } catch { /* None. */ }
    const next: Arrival = isNew || !known ? { ...known, campaign, landing: window.location.pathname.slice(0, 300), ...(referrer ? { referrer } : {}) } : { ...known };
    if (ref && /^[A-Za-z0-9_-]+$/.test(ref) && !window.location.pathname.startsWith("/pay/")) next.ref = ref;
    window.localStorage.setItem(keyOf(portalId), JSON.stringify(next));
  } catch { /* Storage is off: nothing is remembered. */ }
}
export function readArrival(portalId: string): Arrival | null {
  try { const value = JSON.parse(window.localStorage.getItem(keyOf(portalId)) ?? "null"); return value && typeof value === "object" ? value : null; } catch { return null; }
}
