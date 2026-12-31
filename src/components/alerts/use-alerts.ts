"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import type { AlertKind } from "@/lib/alerts/kinds";
import { useAuth } from "@/providers/auth-provider";
import { browserSubscription, forgetDevice, rememberDevice, thisDevice, whatStopsAlerts, type AlertsState } from "@/components/alerts/this-device";

export type { AlertsState } from "@/components/alerts/this-device";
export type AlertDevice = { id: string; name: string; kinds: AlertKind[]; createdAt: string; lastSentAt: string | null };
type Mine = { available: false } | { available: true; publicKey: string; devices: AlertDevice[] };

const bytesOf = (key: string) => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(key.length / 4) * 4, "=")), (letter) => letter.charCodeAt(0));
const sameKey = (one: ArrayBuffer | null | undefined, other: Uint8Array) => !!one && one.byteLength === other.length && new Uint8Array(one).every((byte, at) => byte === other[at]);

/**
 * Alerts in this browser. `state` is null while it is being looked up. Without `list` the server is asked only when the
 * browser has alerts on, so a page can use this for free. `turnOn` belongs in a click: the browser asks for permission.
 */
export function useAlerts({ list = false, enabled = true }: { list?: boolean; enabled?: boolean } = {}) {
  const { user, isImpersonating } = useAuth();
  const userId = user?.id, usable = enabled && !!userId && !!user?.tenantId && !isImpersonating;
  const [state, setState] = useState<AlertsState | null>(null);
  const [devices, setDevices] = useState<AlertDevice[] | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    if (!usable) return;
    const turn = ++latest.current;
    setFailed(false);
    try {
      const stopped = whatStopsAlerts(), here = thisDevice();
      const subscription = stopped ? null : await browserSubscription().catch(() => null);
      const mine = list || (subscription && here) ? await apiFetch<Mine>("/account/alerts") : null;
      if (turn !== latest.current) return;
      const known = mine?.available ? mine.devices : [];
      setDevices(known);
      setState(stopped ?? (subscription && here?.userId === userId && known.some((device) => device.id === here!.id) ? "on" : "off"));
    } catch {
      if (turn === latest.current) setFailed(true);
    }
  }, [usable, list, userId]);
  useEffect(() => { void reload(); }, [reload]);

  /** Answers how it is afterwards: "blocked" or "off" when the person or the browser said no. */
  const turnOn = async (kinds: AlertKind[]): Promise<AlertsState> => {
    const stopped = whatStopsAlerts();
    if (stopped) { setState(stopped); return stopped; }
    // First, while the browser still knows that this is a click.
    const allowed = await Notification.requestPermission();
    if (allowed !== "granted") {
      const now = allowed === "denied" ? "blocked" : "off";
      setState(now);
      return now;
    }
    const mine = await apiFetch<Mine>("/account/alerts");
    if (!mine.available) throw new Error("Alerts aren't available for your account.");
    const key = bytesOf(mine.publicKey);
    let subscription: PushSubscription;
    try {
      await navigator.serviceWorker.register("/push-sw.js", { scope: "/", updateViaCache: "none" });
      const { pushManager } = await navigator.serviceWorker.ready, before = await pushManager.getSubscription();
      const fits = sameKey(before?.options.applicationServerKey, key);
      if (before && !fits) await before.unsubscribe();
      subscription = before && fits ? before : await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    } catch { throw new Error("Your browser couldn't switch alerts on. Check that notifications are allowed in its settings, then try again."); }
    const { endpoint, keys } = subscription.toJSON();
    const { id } = await apiFetch<{ id: string }>("/account/alerts/devices", { method: "POST", body: JSON.stringify({ subscription: { endpoint, keys }, kinds }) });
    rememberDevice({ id, userId: userId! });
    setState("on");
    await reload();
    return "on";
  };

  const turnOff = async () => {
    const here = thisDevice();
    if (here) await apiFetch(`/account/alerts/devices/${encodeURIComponent(here.id)}`, { method: "DELETE" }).catch((error) => { if (error?.status !== 404) throw error; });
    forgetDevice();
    await browserSubscription().then((subscription) => subscription?.unsubscribe()).catch(() => undefined);
    setState("off");
    await reload();
  };

  return { state: usable ? state : null, devices, here: state === "on" ? devices?.find((device) => device.id === thisDevice()?.id) ?? null : null, failed, reload, turnOn, turnOff };
}
