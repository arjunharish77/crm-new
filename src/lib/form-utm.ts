const STANDARD_UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];

// What an advert adds to a link by itself, and the source it stands for when the link has no utm_source.
// Facebook adds its own to every link, paid or not, so no medium is given for it. The click's own id is never kept:
// it stands for one person's visit (owner, 23 Dec 2026: nothing that identifies the visitor).
const CLICK_TAGS: Array<[tags: string[], source: string, medium: string | null]> = [
  [["gclid", "gbraid", "wbraid"], "google", "cpc"],
  [["msclkid"], "bing", "cpc"],
  [["fbclid"], "facebook", null],
  [["ttclid"], "tiktok", "cpc"],
  [["li_fat_id"], "linkedin", "cpc"],
];

// Public payloads are untrusted: keep the standard utm keys first, then a few extras, each value short. An email
// address somebody put in a tag is left out, and so are characters the database refuses (they would lose the enquiry).
export function cleanUtmParams(payload: Record<string, unknown>, maxKeys = 10): Record<string, string> {
  const out: Record<string, string> = {};
  const take = (key: string) => {
    const value = payload[key];
    if (typeof value !== "string" || key in out || Object.keys(out).length >= maxKeys) return;
    const text = Array.from(value.slice(0, 1000).replace(/[\p{Cc}\p{Cs}]/gu, " ").trim()).slice(0, 200).join("");
    if (text && !text.includes("@")) out[key] = text;
  };
  for (const key of STANDARD_UTM) take(key);
  for (const key of Object.keys(payload)) if (/^utm_\w{1,46}$/.test(key)) take(key);
  return out;
}

/** The campaign tags in a web address: its utm tags, and the source an advert's own tag stands for. */
export function campaignTagsOfAddress(address: unknown): Record<string, string> {
  if (typeof address !== "string" || !address || address.length > 8000 || !URL.canParse(address)) return {};
  const params = new URL(address).searchParams;
  const tags = cleanUtmParams(Object.fromEntries(params));
  if (tags.utm_source) return tags;
  const click = CLICK_TAGS.find(([names]) => names.some((name) => params.get(name)));
  if (!click) return tags;
  return { ...tags, utm_source: click[1], ...(click[2] && !tags.utm_medium ? { utm_medium: click[2] } : {}) };
}

/**
 * Where a public form's visitor came from. The form's own link decides; a form inside a website page has its tags on
 * that page's address, not on its own. The tags sent with the answers are the last resort.
 */
export function campaignTags(addresses: unknown[], payload: Record<string, unknown> = {}): Record<string, string> {
  for (const address of addresses) {
    const tags = campaignTagsOfAddress(address);
    if (Object.keys(tags).length) return tags;
  }
  return cleanUtmParams(payload);
}

/** "google · cpc · mba-june", for a list or a file. */
export function campaignWords(tags: unknown): string {
  const read = tags && typeof tags === "object" ? (tags as Record<string, unknown>) : {};
  return ["utm_source", "utm_medium", "utm_campaign"].map((key) => read[key]).filter((value) => typeof value === "string" && value.trim()).join(" · ");
}

// Goes into the code a website pastes: some browsers don't tell a form inside a page the page's full address, so the
// page hands its campaign tags on itself. `target` is the variable that holds the form's address.
export const PASS_TAGS_CODE = `var tags = new URLSearchParams();
    new URLSearchParams(window.location.search).forEach(function (value, name) {
      if (/^(utm_\\w+|gclid|gbraid|wbraid|msclkid|fbclid|ttclid|li_fat_id)$/.test(name)) tags.append(name, value);
    });
    var query = tags.toString() ? '?' + tags.toString() : '';`;
