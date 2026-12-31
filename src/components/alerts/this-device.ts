import { storageGet, storageRemove, storageSet } from "@/lib/storage";

// Alerts in this browser: what it can do, and which of the person's devices it is. Loaded on every page (the sign-in and
// sign-out use it), so it stays small. Nothing here ever fails a sign-in or sign-out.

export type AlertsState = "unsupported" | "needs-home-screen" | "blocked" | "off" | "on";
type ThisDevice = { id: string; userId: string };
const KEY = "crm-alerts-device";

export function thisDevice(): ThisDevice | null {
  try {
    const saved = JSON.parse(storageGet(KEY) ?? "null");
    return typeof saved?.id === "string" && typeof saved.userId === "string" ? saved : null;
  } catch { return null; }
}
export const rememberDevice = (device: ThisDevice) => { storageSet(KEY, JSON.stringify(device)); };
export const forgetDevice = () => storageRemove(KEY);

/** Why alerts can't be switched on here, or null when they can. */
export function whatStopsAlerts(): Exclude<AlertsState, "off" | "on"> | null {
  const { userAgent, maxTouchPoints } = navigator;
  // An iPad says it is a Mac; a Mac has no touch screen.
  const isApplePhone = /iphone|ipad|ipod/i.test(userAgent) || (/macintosh/i.test(userAgent) && maxTouchPoints > 1);
  const fromHomeScreen = window.matchMedia?.("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
  if (isApplePhone && !fromHomeScreen) return "needs-home-screen";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  return Notification.permission === "denied" ? "blocked" : null;
}

export async function browserSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager?.getSubscription()) ?? null;
}
const endHere = () => browserSubscription().then((subscription) => subscription?.unsubscribe(), () => undefined).catch(() => undefined);

/** Signing out: ends alerts in this browser and says which device the server has to forget. */
export function leaveAlerts(): string | null {
  const device = thisDevice();
  if (!device) return null;
  forgetDevice();
  void endHere();
  return device.id;
}

/** Signed in: the same person's alerts go on under the new sign-in. Somebody else's on a shared computer end. */
export async function alertsAfterSignIn(person: { id?: string; isImpersonating?: boolean } | null): Promise<void> {
  const device = thisDevice();
  if (!device || !person?.id || person.isImpersonating) return;
  try {
    if (device.userId === person.id) {
      const answer = await fetch(`/api/account/alerts/devices/${encodeURIComponent(device.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ here: true }) });
      // Removed from another device, or all sign-ins were ended.
      if (answer.status !== 404) return;
    }
    forgetDevice();
    await endHere();
  } catch { /* the next sign-in tries again */ }
}

