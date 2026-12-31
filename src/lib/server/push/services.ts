// The push services of the browser makers: Chrome and Edge on Android, Firefox, Edge on Windows, Safari. An alert goes
// nowhere else, so a made-up device can't turn the CRM against another server.
const SERVICES = [/^fcm\.googleapis\.com$/, /^(?:[a-z0-9-]+\.)+push\.services\.mozilla\.com$/, /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/, /^(?:[a-z0-9-]+\.)+push\.apple\.com$/];

/** The address of a device at its push service, or null when it isn't one. */
export function pushAddress(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  return SERVICES.some((service) => service.test(url.hostname)) ? url : null;
}
