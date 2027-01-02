// How fast pages open for the people who use them (FE-15, audit of January 2027). Numbers only: which page (without
// its ids), how long it took, how much it jumped and how many calls it made. Nothing about a record and nothing typed.

export type PageSpeed = {
  page: string;
  /** Milliseconds: first answer of the server, first content, largest content, slowest reaction to a press. */
  ttfb?: number; fcp?: number; lcp?: number; inp?: number;
  /** Layout shift, 0 is none. */
  cls?: number;
  /** Calls to our server and script kilobytes of this page's own opening. */
  calls?: number; scriptKb?: number;
  phone?: boolean;
};

const WORD = /^(?:[a-z]+(?:-[a-z]+)*\d?|v\d)$/;

/** "/dashboard/leads/3f2…" as "/dashboard/leads/[id]": only parts that look like words of ours stay. */
export function pagePattern(pathname: string): string {
  const parts = pathname.split("?")[0].split("/").filter(Boolean).slice(0, 8);
  return `/${parts.map((part) => (part.length <= 40 && WORD.test(part) ? part : "[id]")).join("/")}`;
}

const LIMITS = { ttfb: 600_000, fcp: 600_000, lcp: 600_000, inp: 600_000, cls: 100, calls: 10_000, scriptKb: 100_000 } as const;

/** What a browser sent, or null when it isn't one of ours. Anything that isn't a plain number in range is left out. */
export function readPageSpeed(body: unknown): PageSpeed | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const sent = body as Record<string, unknown>;
  if (typeof sent.page !== "string" || !/^\/(dashboard|platform-admin)(\/|$)/.test(sent.page) || sent.page.length > 400) return null;
  const speed: PageSpeed = { page: pagePattern(sent.page) };
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const value = sent[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= LIMITS[key]) speed[key] = key === "cls" ? Math.round(value * 1000) / 1000 : Math.round(value);
  }
  if (sent.phone === true) speed.phone = true;
  return Object.keys(speed).length > 1 ? speed : null;
}
