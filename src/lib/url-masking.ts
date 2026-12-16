// Display masking for URLs that may carry a credential (e.g. LeadSquared's
// `...executebylapptoken?name=..&xapikey=<key>`). Pure and dependency-free, so the settings screen,
// the API routes and the push history can all share it. It only changes what is SHOWN: the real
// URL stays sealed at rest (external_integration.endpoint_url) and is opened server side to send.
//
// Masked: the value of any query (or fragment) parameter whose name is one of SENSITIVE_URL_PARAMS
// (case-insensitive; "-" and "_" are ignored, so api_key, api-key and apikey all match), and the
// whole userinfo part (`https://user:pass@host` -> `https://••••@host`).

export const URL_MASK = "••••";

/** Parameter names whose value is never shown. */
export const SENSITIVE_URL_PARAMS = [
  "key", "apikey", "api_key", "xapikey", "x-api-key", "token", "access_token", "auth", "authorization",
  "secret", "client_secret", "password", "pwd", "signature", "sig", "hash",
] as const;

const normalizeName = (name: string) => name.toLowerCase().replace(/[-_]/g, "");
const SENSITIVE = new Set(SENSITIVE_URL_PARAMS.map(normalizeName));

function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

export function isSensitiveUrlParam(name: string): boolean {
  return SENSITIVE.has(normalizeName(decodeName(name).trim()));
}

/** Masks the values of sensitive `name=value` pairs in a query or fragment string (no leading ?/#). */
function maskPairs(text: string): string {
  return text
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return pair;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      return value && isSensitiveUrlParam(name) ? `${name}=${URL_MASK}` : pair;
    })
    .join("&");
}

/**
 * The URL as it may be shown to a person: sensitive query/fragment values and userinfo replaced
 * by `••••`. Works on the text as typed (no re-encoding), so it also masks a URL that does not
 * parse. Empty or non-string input gives "".
 */
export function maskSensitiveUrl(input: unknown): string {
  if (typeof input !== "string" || !input) return "";
  let rest = input;
  let fragment = "";
  const hashAt = rest.indexOf("#");
  if (hashAt >= 0) {
    fragment = rest.slice(hashAt + 1);
    rest = rest.slice(0, hashAt);
  }
  let queryText: string | null = null;
  const queryAt = rest.indexOf("?");
  if (queryAt >= 0) {
    queryText = rest.slice(queryAt + 1);
    rest = rest.slice(0, queryAt);
  }

  // userinfo: everything between "//" and the last "@" of the authority.
  const authorityStart = rest.indexOf("//");
  if (authorityStart >= 0) {
    const afterSlashes = authorityStart + 2;
    const pathAt = rest.indexOf("/", afterSlashes);
    const authorityEnd = pathAt >= 0 ? pathAt : rest.length;
    const at = rest.lastIndexOf("@", authorityEnd - 1);
    if (at >= afterSlashes) rest = `${rest.slice(0, afterSlashes)}${URL_MASK}${rest.slice(at)}`;
  }

  let out = rest;
  if (queryText !== null) out += `?${maskPairs(queryText)}`;
  if (hashAt >= 0) out += `#${fragment.includes("=") ? maskPairs(fragment) : fragment}`;
  return out;
}

/** True when a URL shown to a person was masked (it contains the mask), e.g. a masked URL pasted back. */
export function containsUrlMask(input: unknown): boolean {
  return typeof input === "string" && input.includes(URL_MASK);
}
