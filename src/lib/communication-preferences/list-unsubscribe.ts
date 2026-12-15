// Communications P2 WP-H (spec §6, §11; RFC 2369 + RFC 8058): the List-Unsubscribe headers and the
// visible preference link for a tenant email. PURE: WP-J calls it with the base URL and the opaque
// token it minted (comm-preference-token.ts) while building the message. No address, tenant id or
// record id ever appears in these URLs: the token is encrypted.
//
//   List-Unsubscribe:      <https://<app>/api/public/comm/unsubscribe/<token>>
//   List-Unsubscribe-Post: List-Unsubscribe=One-Click
//
// RFC 8058 §3.1: the List-Unsubscribe URI must be HTTPS for one-click, and the POST body a mail
// provider sends is exactly "List-Unsubscribe=One-Click". The same URL answers GET with a redirect
// to the preference page (no change on GET: link scanners must not unsubscribe anyone).

export const ONE_CLICK_POST_VALUE = "List-Unsubscribe=One-Click";
export const PREFERENCE_TOKEN_PATTERN = /^pt1\.[a-z0-9]{2,16}\.[A-Za-z0-9_-]{40,1200}$/;

export type PreferenceLinks = {
  /** The page a person opens (footer link): shows and changes their choices. */
  preferencePageUrl: string;
  /** The RFC 8058 endpoint. */
  oneClickUrl: string;
  headers: { "List-Unsubscribe": string; "List-Unsubscribe-Post": string };
};

export class PreferenceLinkError extends Error {
  constructor(code: "PREFERENCE_BASE_URL_INVALID" | "PREFERENCE_TOKEN_INVALID") {
    super(code);
    this.name = "PreferenceLinkError";
  }
}

/**
 * Builds the links and headers. `allowInsecureBase` exists only for local development and tests
 * (http://localhost); production callers never pass it, and a non-HTTPS base is refused.
 */
export function buildPreferenceLinks(input: { baseUrl: string; token: string; allowInsecureBase?: boolean }): PreferenceLinks {
  let base: URL;
  try {
    base = new URL(input.baseUrl);
  } catch {
    throw new PreferenceLinkError("PREFERENCE_BASE_URL_INVALID");
  }
  const insecureOk = input.allowInsecureBase === true && base.protocol === "http:";
  if ((base.protocol !== "https:" && !insecureOk) || base.username || base.password || base.search || base.hash) {
    throw new PreferenceLinkError("PREFERENCE_BASE_URL_INVALID");
  }
  if (!PREFERENCE_TOKEN_PATTERN.test(input.token)) throw new PreferenceLinkError("PREFERENCE_TOKEN_INVALID");
  const root = base.toString().replace(/\/+$/, "");
  const preferencePageUrl = `${root}/preferences/${input.token}`;
  const oneClickUrl = `${root}/api/public/comm/unsubscribe/${input.token}`;
  return {
    preferencePageUrl,
    oneClickUrl,
    headers: { "List-Unsubscribe": `<${oneClickUrl}>`, "List-Unsubscribe-Post": ONE_CLICK_POST_VALUE },
  };
}

/** True when a request body is the RFC 8058 one-click form value (tolerating surrounding space). */
export function isOneClickBody(body: string): boolean {
  const params = new URLSearchParams(body.trim());
  return params.get("List-Unsubscribe") === "One-Click";
}
