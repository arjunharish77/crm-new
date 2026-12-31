// Shows the CRM's alerts when it isn't open (src/lib/server/push/). Nothing else: it keeps no pages and handles no requests.
const HOME = "/dashboard";

/** Only a page of the CRM itself. */
function pageOf(link) {
  try {
    const url = new URL(String(link || HOME), self.location.origin);
    if (url.origin === self.location.origin && (url.pathname === HOME || url.pathname.startsWith(`${HOME}/`))) return url;
  } catch { /* not an address */ }
  return new URL(HOME, self.location.origin);
}
const windowsOf = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });

async function show(event) {
  let message = {};
  try { message = event.data ? event.data.json() : {}; } catch { /* shown without words of its own */ }
  // The CRM is in front of the person: it shows the new lead itself. Browsers want an alert for every push, so a quiet one.
  const quiet = message.kind === "FIRST_CALL" && (await windowsOf()).some((page) => page.visibilityState === "visible" && page.focused);
  const tag = message.tag ? String(message.tag) : quiet ? "quiet" : "";
  await self.registration.showNotification(String(message.title || "News in the CRM"), {
    body: message.body ? String(message.body) : "", icon: "/brand/icon-192.png", data: { link: pageOf(message.link).href },
    ...(tag ? { tag, renotify: !quiet } : {}), ...(quiet ? { silent: true } : {}),
  });
  if (!quiet) return;
  await new Promise((resolve) => setTimeout(resolve, 4000));
  for (const shown of await self.registration.getNotifications({ tag })) shown.close();
}
self.addEventListener("push", (event) => event.waitUntil(show(event)));

async function open(link) {
  const url = pageOf(link);
  // A window that is on another page isn't moved: something may be half typed there.
  const there = (await windowsOf()).find((page) => { const at = new URL(page.url); return at.pathname === url.pathname && at.search === url.search; });
  if (there) return there.focus();
  return self.clients.openWindow(url.href);
}
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(open(event.notification.data && event.notification.data.link));
});

/** The browser gave this device a new address: the CRM is told, and keeps what was chosen. */
async function renew(event) {
  const old = event.oldSubscription, key = old && old.options && old.options.applicationServerKey;
  const next = event.newSubscription || (key ? await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }) : null);
  if (!next || !old) return;
  await fetch("/api/account/alerts/devices", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subscription: { endpoint: next.endpoint, keys: next.toJSON().keys }, oldEndpoint: old.endpoint }) });
}
self.addEventListener("pushsubscriptionchange", (event) => event.waitUntil(renew(event).catch(() => undefined)));
