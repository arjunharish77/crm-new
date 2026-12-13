// Where a public form sends the visitor after submitting. Public forms are served from the CRM's
// own origin, so anything but a plain https:// address (javascript:, data:, a relative path) would
// run in, or navigate within, the signed-in CRM. Used by the server when a redirect is saved or
// published, and again by the public renderer before it navigates.
export function normalizeFormRedirectUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("FORM_REDIRECT_URL_INVALID");
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("FORM_REDIRECT_URL_INVALID");
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new Error("FORM_REDIRECT_URL_INVALID");
  return url.toString();
}

export function safeFormRedirectUrl(value: unknown): string | null {
  try {
    return normalizeFormRedirectUrl(value);
  } catch {
    return null;
  }
}
