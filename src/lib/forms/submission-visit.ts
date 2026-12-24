// What is kept about the visit behind a public form submission (owner decision, 23 Dec 2026): the
// kind of device, and the page the person came from. Never the browser's full description, the IP
// address, or anything after "?" in the address, which can hold personal details.

export type VisitDevice = "phone" | "tablet" | "computer";

/** From the browser's User-Agent header. `touch` is the page saying the screen takes touches: an
 *  iPad calls itself a Mac, and only that tells them apart. Null when it isn't a browser we know. */
export function visitDevice(userAgent: string | null | undefined, touch = false): VisitDevice | null {
  const text = userAgent ?? "";
  if (/iPad|Tablet|PlayBook|Kindle|Silk(?!.*Mobile)|Android(?!.*Mobile)/i.test(text)) return "tablet";
  if (/Mobi|iPhone|iPod|Android/i.test(text)) return "phone";
  if (/Macintosh/i.test(text)) return touch ? "tablet" : "computer";
  return /Windows NT|X11|CrOS/i.test(text) ? "computer" : null;
}

// Parts of a path that may identify someone: an email, a phone number, a one-time code.
const PERSONAL = /@|%40|\d{9,}|[A-Za-z0-9]{24,}/i;
const place = (url: URL) => `${url.host.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}`;

/** "example.com/courses/mba": the page the person came from, or the page the form is embedded in.
 *  Only the website when the path may identify someone. Null when there is none, or it is the form itself. */
export function visitedFrom(referrer: unknown, formUrl?: unknown): string | null {
  const read = (value: unknown) => {
    if (typeof value !== "string" || !value || value.length > 4000 || !URL.canParse(value)) return null;
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  };
  const [from, form] = [read(referrer), read(formUrl)];
  if (!from || (form && place(from) === place(form))) return null;
  const page = place(from);
  return PERSONAL.test(from.pathname) || page.length > 300 ? from.host.replace(/^www\./, "").slice(0, 300) : page;
}
