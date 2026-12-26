// Which screens and requests a busy person's traffic came from (26 Dec 2026). The rate-limit alert
// used to name only the person, and nothing else records single requests, so its cause could not be
// found afterwards. rate-limit.ts counts these two fields for about a minute once someone is busy.

export type RequestActivity = {
  /** How many requests were counted (the first few hundred of a minute are not). */
  counted: number;
  pages: Array<{ page: string; label: string; requests: number; share: number; different: number }>;
  actions: Array<{ action: string; requests: number; share: number }>;
};

const TOP = 3;
const MAX_LENGTH = 200;
const PAGE = "p:";
const ACTION = "a:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;
const WORD = /^[a-z][a-z0-9-]*$/i;

// Only plain words from the app's own addresses are kept. Record ids, phone numbers, email
// addresses and tokens all become ":id", so none of them can reach an alert.
function isWord(segment: string) {
  if (!WORD.test(segment) || UUID.test(segment)) return false;
  return !(segment.length >= 16 && /\d/.test(segment));
}

function template(pathname: string) {
  return pathname.split("/").map((segment) => (!segment || isWord(segment) ? segment : ":id")).join("/");
}

function pathOf(url: string | null) {
  if (!url) return null;
  try {
    return new URL(url).pathname.slice(0, MAX_LENGTH);
  } catch {
    return null;
  }
}

/** The screen's own address keeps its record id here, only so different records can be counted. */
export function activityFields(request: Request): { page: string | null; action: string | null } {
  const path = pathOf(request.url);
  return { page: pathOf(request.headers.get("referer")), action: path ? `${request.method} ${template(path)}` : null };
}

/** The counter names for one request, as summariseActivity reads them back. */
export function activityCounters(request: Request) {
  const { page, action } = activityFields(request);
  return [page ? PAGE + page : null, action ? ACTION + action : null].filter((field): field is string => field !== null);
}

function pageLabel(page: string) {
  const words = page.split("/").filter((segment) => segment && segment !== "dashboard" && segment !== ":id")
    .map((segment) => segment.replace(/-/g, " ").replace(/^./, (letter) => letter.toUpperCase()));
  if (!words.length) return page.includes(":id") ? "Record pages" : "Home";
  return words.join(" › ") + (page.includes(":id") ? " record pages" : "");
}

export function summariseActivity(counters: Record<string, string> | null | undefined): RequestActivity | null {
  const pages = new Map<string, { requests: number; different: number }>();
  const actions: Array<{ action: string; requests: number }> = [];
  let counted = 0;
  for (const [field, raw] of Object.entries(counters ?? {})) {
    const requests = Number(raw);
    if (!Number.isFinite(requests) || requests <= 0) continue;
    if (field.startsWith(PAGE)) {
      const page = template(field.slice(PAGE.length));
      const entry = pages.get(page) ?? { requests: 0, different: 0 };
      pages.set(page, { requests: entry.requests + requests, different: entry.different + 1 });
    } else if (field.startsWith(ACTION)) {
      actions.push({ action: field.slice(ACTION.length), requests });
      counted += requests;
    }
  }
  if (!counted) return null;
  const share = (requests: number) => Math.min(100, Math.round((requests / counted) * 100));
  return {
    counted,
    pages: [...pages.entries()].sort((a, b) => b[1].requests - a[1].requests).slice(0, TOP)
      .map(([page, entry]) => ({ page, label: pageLabel(page), requests: entry.requests, share: share(entry.requests), different: entry.different })),
    actions: actions.sort((a, b) => b.requests - a.requests).slice(0, TOP).map((entry) => ({ ...entry, share: share(entry.requests) })),
  };
}

/** The alert's own sentences, e.g. "Busiest screens: Leads record pages (92%, 40 different records)." */
export function describeActivity(activity: RequestActivity | null | undefined) {
  if (!activity) return "";
  const pages = activity.pages.map((page) => `${page.label} (${page.share}%${page.different > 1 ? `, ${page.different} different records` : ""})`);
  const actions = activity.actions.map((entry) => `${entry.action} (${entry.share}%)`);
  return [
    pages.length ? ` Busiest screens: ${pages.join(", ")}.` : "",
    actions.length ? ` Busiest requests: ${actions.join(", ")}.` : "",
  ].join("");
}
