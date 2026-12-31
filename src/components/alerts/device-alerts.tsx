"use client";

import { useState } from "react";
import { toast } from "sonner";
import { ALERT_KIND_LABELS, ALERT_KINDS, FIRST_ALERT_KINDS, type AlertKind } from "@/lib/alerts/kinds";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { useAlerts, type AlertDevice, type AlertsState } from "@/components/alerts/use-alerts";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/providers/auth-provider";

const CANT: Partial<Record<AlertsState, string>> = {
  unsupported: "This browser can't show alerts. Use a current Chrome, Edge, Firefox or Safari, and not a private window.",
  "needs-home-screen": "On an iPhone or iPad, first add the CRM to the home screen: press Share, then Add to Home Screen. Open the CRM from there and come back to this page.",
  blocked: "Your browser blocks alerts from the CRM. Allow notifications for this site in the browser's settings, then reload this page.",
};

/** My account › Notifications: alerts on this phone or computer, and the person's other devices. */
export function DeviceAlerts() {
  const { user, isImpersonating } = useAuth();
  const confirm = useConfirm();
  const { state, devices, here, failed, reload, turnOn, turnOff } = useAlerts({ list: true });
  const [chosen, setChosen] = useState<AlertKind[]>(FIRST_ALERT_KINDS);
  const [busy, setBusy] = useState<string | null>(null);
  // A Super Admin without a workspace gets none.
  if (user && !user.tenantId) return null;

  const run = async (what: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(what);
    try { await work(); } catch (error) { toast.error((error as Error)?.message || "That didn't work. Try again."); } finally { setBusy(null); }
  };
  const kinds = here?.kinds ?? chosen, isOn = state === "on";
  const change = (kind: AlertKind, ticked: boolean) => {
    const next = ALERT_KINDS.filter((item) => (item === kind ? ticked : kinds.includes(item)));
    if (!isOn || !here) { setChosen(next); return; }
    if (!next.length) { toast.error("Choose at least one kind of alert, or switch alerts off."); return; }
    void run("kinds", async () => {
      await apiFetch(`/account/alerts/devices/${encodeURIComponent(here.id)}`, { method: "PATCH", body: JSON.stringify({ kinds: next }) });
      setChosen(next);
      toast.success("Saved", { duration: 1500 });
      await reload();
    });
  };
  const flip = (on: boolean) => void run("switch", async () => {
    if (!on) { await turnOff(); toast.success("Alerts are off for this device"); return; }
    const now = await turnOn(chosen);
    if (now === "on") toast.success("Alerts are on for this device");
    else if (now === "off") toast.error("Alerts stay off until you allow them in the browser's question.");
  });
  const test = () => void run("test", async () => {
    await apiFetch("/account/alerts/test", { method: "POST", body: JSON.stringify({ deviceId: here!.id }) });
    toast.success("Test alert sent. It shows in a few seconds.");
  });
  const remove = async (device: AlertDevice) => {
    if (!(await confirm({ title: `Remove ${device.name}?`, description: "It gets no more alerts. You can switch them on again on that device.", confirmLabel: "Remove", destructive: true }))) return;
    void run(device.id, async () => {
      if (device.id === here?.id) await turnOff();
      else { await apiFetch(`/account/alerts/devices/${encodeURIComponent(device.id)}`, { method: "DELETE" }); await reload(); }
      toast.success("Device removed");
    });
  };

  return (
    <Section layout="split" title="Alerts on this device" description="Hear about new leads and bookings on this phone or computer, even when the CRM isn't open.">
      {isImpersonating ? <p className="text-sm text-muted-foreground">Not available while you&apos;re signed in as someone else.</p>
        : failed ? <ErrorState variant="inline" description="Your alerts couldn't be loaded." onRetry={() => void reload()} />
          : !state || !devices ? <div role="status" aria-label="Loading your alerts" className="space-y-3"><Skeleton className="h-5 w-48" /><Skeleton className="h-5 w-72 max-w-full" /></div>
            : (
              <>
                {CANT[state] ? <p className="text-sm">{CANT[state]}</p> : (
                  <>
                    <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2">
                      <label className="flex items-center gap-2 text-sm font-medium"><Switch checked={isOn} disabled={busy !== null || (!isOn && !chosen.length)} onCheckedChange={flip} />{isOn ? "Alerts are on" : "Alerts are off"}</label>
                      {isOn && here ? <Button variant="outline" size="sm" disabled={busy !== null} isLoading={busy === "test"} onClick={test}>Send me a test alert</Button> : null}
                    </div>
                    <fieldset>
                      <legend className="sr-only">What to be alerted of</legend>
                      <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
                        {ALERT_KINDS.map((kind) => <label key={kind} className="flex items-center gap-2 text-sm"><Checkbox checked={kinds.includes(kind)} disabled={busy !== null} onCheckedChange={(ticked) => change(kind, ticked === true)} />{ALERT_KIND_LABELS[kind]}</label>)}
                      </div>
                    </fieldset>
                    <p className="text-xs text-muted-foreground">Alerts also show on a locked screen, so your other notifications come with their heading only. A phone on silent or saving power can hold alerts back.</p>
                  </>
                )}
                {devices.length ? (
                  <div>
                    <h3 className="mb-1 text-sm font-medium">Your devices with alerts</h3>
                    <Card className="gap-0 overflow-hidden py-0">
                      <ul className="divide-y">
                        {devices.map((device) => (
                          <li key={device.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5">
                            <div className="min-w-0">
                              <p className="text-sm">{device.name}{device.id === here?.id ? <span className="text-muted-foreground"> (this device)</span> : null}</p>
                              <p className="text-xs text-muted-foreground">{device.kinds.map((kind) => ALERT_KIND_LABELS[kind]).join(", ")} · since {formatWorkspaceDate(device.createdAt)} · {device.lastSentAt ? `last alert ${formatWorkspaceRelativeTime(device.lastSentAt)}` : "no alert yet"}</p>
                            </div>
                            <Button variant="outline" size="sm" disabled={busy !== null} isLoading={busy === device.id} aria-label={`Remove ${device.name}`} onClick={() => void remove(device)}>Remove</Button>
                          </li>
                        ))}
                      </ul>
                    </Card>
                  </div>
                ) : null}
              </>
            )}
    </Section>
  );
}
