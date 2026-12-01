// "Check source now" (plan Q2): fetch one official university page for a side-by-side check.
// Only HTTPS pages on the official hosts are fetched, redirects are followed only within them,
// and the download is capped, so an admin-entered URL can never reach other servers.

export const OFFICIAL_SOURCE_HOSTS = new Set(["onlinemanipal.com", "www.onlinemanipal.com", "amityonline.com", "www.amityonline.com", "deb.ugc.ac.in"]);
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 3;
export const SOURCE_USER_AGENT = "UnnatiVidyaSourceReviewBot/1.0 (+https://unnatividya.com)";

export class SourceFetchError extends Error {}

export function isOfficialSourceUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && OFFICIAL_SOURCE_HOSTS.has(url.hostname) && !url.username && !url.password && !url.port;
  } catch { return false; }
}

async function readLimited(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new SourceFetchError("The page was empty.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new SourceFetchError("The page is larger than 3 MB; open it by hand.");
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

export type FetchedSource = { url: string; html: string; text: string };

export function readableText(html: string) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/&#8377;|&#x20b9;/gi, "₹").replace(/&quot;/gi, "\"").replace(/&#39;|&#x27;/gi, "'")
    .replace(/\s+/g, " ").trim();
}

export async function fetchOfficialSource(start: string, fetcher: typeof fetch = fetch): Promise<FetchedSource> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isOfficialSourceUrl(url)) throw new SourceFetchError("Only official university pages (onlinemanipal.com, amityonline.com) and the UGC-DEB site can be checked automatically.");
    let response: Response;
    try {
      response = await fetcher(url, { headers: { "User-Agent": SOURCE_USER_AGENT, Accept: "text/html,text/plain" }, redirect: "manual", signal: AbortSignal.timeout(15000) });
    } catch {
      throw new SourceFetchError("The university site didn't respond. It may be blocking automatic checks; open the page and check it by hand.");
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new SourceFetchError("The page redirected without an address.");
      url = new URL(location, url).href;
      continue;
    }
    if (response.status === 403 || response.status === 429) throw new SourceFetchError(`The university site refused the automatic check (HTTP ${response.status}). Open the page and check it by hand.`);
    if (!response.ok) throw new SourceFetchError(`The page returned HTTP ${response.status}. Check that the source link is still right.`);
    const type = response.headers.get("content-type") || "";
    if (!/html|text\/plain/i.test(type)) throw new SourceFetchError("The source isn't a web page (it may be a PDF); open it and check it by hand.");
    const html = await readLimited(response);
    return { url, html, text: readableText(html) };
  }
  throw new SourceFetchError("The page redirected too many times.");
}

// Amount formats as universities print them: Indian grouping (1,44,000), Western grouping
// (144,000) and plain digits.
export function amountFormats(value: number) {
  const plain = String(Math.round(value));
  return [...new Set([value.toLocaleString("en-IN"), value.toLocaleString("en-US"), plain])];
}

export function amountOnPage(page: Pick<FetchedSource, "html" | "text">, value: number) {
  return amountFormats(value).some(format => {
    const pattern = new RegExp(`(?<![\\d,.])${format.replace(/[,.]/g, "\\$&")}(?![\\d]|,\\d)`);
    return pattern.test(page.text) || pattern.test(page.html);
  });
}

// Rupee amounts printed in the readable text, for showing what the page says when ours is missing.
export function rupeeAmountsOnPage(text: string, limit = 12) {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:₹|INR|Rs\.?)\s?(\d{1,3}(?:,\d{2,3})+|\d{4,})/g)) {
    const amount = `₹${match[1]}`;
    if (!found.includes(amount)) found.push(amount);
    if (found.length >= limit) break;
  }
  return found;
}

export function excerptAround(text: string, words: RegExp, length = 600) {
  const match = words.exec(text);
  if (!match) return "";
  return text.slice(match.index, match.index + length).trim();
}
