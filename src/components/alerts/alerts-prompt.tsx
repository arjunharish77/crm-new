"use client";

import { useEffect, useState } from "react";
import { BellRing, X } from "lucide-react";
import { toast } from "sonner";
import { FIRST_ALERT_KINDS } from "@/lib/alerts/kinds";
import { storageGet, storageSet, userScopedKey } from "@/lib/storage";
import { useAlerts } from "@/components/alerts/use-alerts";
import { Button } from "@/components/ui/button";

const DISMISSED = "crm.alertsPromptDismissed", DAYS = 30;

/** One line that offers alerts, only while they are off here. "Not now" hides it for 30 days. */
export function AlertsPrompt() {
  const [hidden, setHidden] = useState(true), [busy, setBusy] = useState(false);
  // Read after the first paint: the server doesn't know it.
  useEffect(() => { setHidden(Date.now() - Number(storageGet(userScopedKey(DISMISSED)) ?? 0) < DAYS * 86_400_000); }, []);
  const { state, failed, turnOn } = useAlerts({ enabled: !hidden });
  if (hidden || failed || state !== "off") return null;

  const accept = async () => {
    setBusy(true);
    try {
      const now = await turnOn(FIRST_ALERT_KINDS);
      if (now === "on") toast.success("Alerts are on for this device");
      else if (now === "blocked") toast.error("Your browser blocks alerts from the CRM. Allow notifications for it in the browser's settings.");
    } catch (error) {
      toast.error((error as Error)?.message || "Alerts couldn't be switched on");
    } finally { setBusy(false); }
  };
  const dismiss = () => { storageSet(userScopedKey(DISMISSED), String(Date.now())); setHidden(true); };
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-card px-3 py-1.5 text-sm">
      <BellRing aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1">Get new leads on your phone or desktop, even when the CRM isn&apos;t open.</p>
      <Button variant="outline" size="sm" isLoading={busy} disabled={busy} onClick={() => void accept()}>Turn on alerts</Button>
      <Button variant="ghost" size="icon-sm" aria-label="Not now" title="Not now" onClick={dismiss}><X className="size-4" /></Button>
    </div>
  );
}
