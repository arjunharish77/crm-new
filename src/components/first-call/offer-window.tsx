"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { PhoneOutgoing, X } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { clockText, FIRST_CALLS_CHANGED, isFirstCallOffer, offerTitle, secondsLeft } from "@/lib/first-call/offer";
import type { AcceptedCall, FirstCallView } from "@/lib/first-call/view";
import { emitRecordsChanged } from "@/lib/records-events";
import { useActiveCall } from "@/providers/active-call-provider";
import { useNotifications } from "@/providers/notification-provider";
import { PhoneText } from "@/components/common/phone-text";
import { Button } from "@/components/ui/button";

// The window that asks somebody to make a first call (docs/crm/FIRST_CONTACT_PLAN.md). A notification of the kind
// FIRST_CALL brings it up; from then on it asks the server every few seconds, because somebody else may take the call. At
// the top right, so that an incoming call's window and the chat button keep their place.

const LOOK_EVERY = 3_000;
const NEW_LEADS = "/dashboard/call-center/new-leads";
const changed = () => window.dispatchEvent(new Event(FIRST_CALLS_CHANGED));

export function FirstCallOfferWindow() {
  const { notifications, markAsRead } = useNotifications(), { trackCall, openOutcome } = useActiveCall(), pathname = usePathname();
  const [calls, setCalls] = useState<FirstCallView[]>([]), [skew, setSkew] = useState(0), [now, setNow] = useState(() => Date.now()), [busy, setBusy] = useState<"ACCEPT" | "DECLINE" | "RESULT" | null>(null);
  // Dialled by hand: the window stays until they say how it went.
  const [byHand, setByHand] = useState<AcceptedCall | null>(null);
  const asked = useRef(0), seen = useRef(new Set<string>()), ringing = useRef(new Map<string, string>());
  const waiting = notifications.filter((item) => isFirstCallOffer(item) && !item.read && item.id).map((item) => item.id!), key = waiting.join(",");

  // An offer that is over: its notification is read, here and in the bell. Only those that were there before the question.
  const told = useRef({ waiting, markAsRead });
  useEffect(() => { told.current = { waiting, markAsRead }; });

  const look = useCallback(async () => {
    const turn = ++asked.current, before = told.current.waiting;
    try {
      const answer = await apiFetch<{ calls: FirstCallView[]; now: string }>("/first-calls/mine");
      if (turn !== asked.current) return;
      const live = new Set(answer.calls.map((call) => call.mine!.offerId));
      for (const id of before) if (!live.has(id)) told.current.markAsRead(id);
      setCalls(answer.calls); setSkew(Date.now() - Date.parse(answer.now)); setNow(Date.now());
      for (const call of answer.calls) {
        if (call.mine?.kind === "RING") ringing.current.set(call.id, call.person.name);
        const offerId = call.mine!.offerId;
        if (seen.current.has(offerId)) continue;
        seen.current.add(offerId);
        void apiFetch(`/first-calls/${call.id}`, { method: "POST", body: JSON.stringify({ do: "SEEN" }) }).catch(() => undefined);
      }
      // Their phone rang by itself and they picked up: the call is watched like one they started.
      for (const [id] of [...ringing.current]) {
        if (answer.calls.some((call) => call.id === id)) continue;
        ringing.current.delete(id);
        void apiFetch<{ call: FirstCallView }>(`/first-calls/${id}`).then(({ call }) => { if (call.callLogId) trackCall({ callLogId: call.callLogId, leadId: call.leadId, opportunityId: call.opportunityId, label: call.person.name }); }).catch(() => undefined);
      }
    } catch { /* The next look follows. */ }
  }, [trackCall]);

  // A new offer: at once.
  useEffect(() => { if (key) void look(); }, [key, look]);
  const open = calls.length > 0;
  useEffect(() => {
    if (!open && !key) return;
    const timer = window.setInterval(() => void look(), LOOK_EVERY);
    return () => window.clearInterval(timer);
  }, [open, key, look]);
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  const call = calls.find((one) => secondsLeft(one.mine?.expiresAt ?? null, now, skew) !== 0) ?? null;
  const act = async (what: "ACCEPT" | "DECLINE") => {
    if (!call || busy) return;
    setBusy(what);
    try {
      const answer = await apiFetch<AcceptedCall>(`/first-calls/${call.id}`, { method: "POST", body: JSON.stringify({ do: what }) });
      setCalls((all) => all.filter((one) => one.id !== call.id));
      if (what === "ACCEPT") {
        emitRecordsChanged("lead");
        if (answer.byHand) setByHand(answer);
        else {
          toast.success(`Pick up your phone. ${answer.name} is called next.`);
          if (answer.callLogId) trackCall({ callLogId: answer.callLogId, leadId: answer.leadId, opportunityId: answer.opportunityId, label: answer.name });
        }
      }
    } catch (error) {
      toast.error((error as Error)?.message || "This couldn't be saved. Try again.");
    } finally { setBusy(null); changed(); void look(); }
  };
  const say = async (answered: boolean) => {
    if (!byHand || busy) return;
    setBusy("RESULT");
    try {
      await apiFetch(`/first-calls/${byHand.firstCallId}`, { method: "POST", body: JSON.stringify({ do: "RESULT", answered }) });
      openOutcome({ leadId: byHand.leadId, opportunityId: byHand.opportunityId });
      setByHand(null);
    } catch (error) {
      toast.error((error as Error)?.message || "This couldn't be saved. Try again.");
      // Ended elsewhere in the meantime.
      if ((error as { status?: number })?.status === 409) setByHand(null);
    } finally { setBusy(null); changed(); }
  };

  if (byHand) {
    return (
      <Frame label={`Call ${byHand.name}`} title={`Call ${byHand.name}`} onClose={() => setByHand(null)}>
        <p className="text-sm">{byHand.phone ? <a href={`tel:${byHand.phone}`} className="font-medium text-primary hover:underline"><PhoneText value={byHand.phone} /></a> : byHand.phoneHidden ? <span className="text-muted-foreground">The number is hidden from you. Ask an admin.</span> : <span className="text-muted-foreground">There is no number.</span>}</p>
        <p className="text-xs text-muted-foreground">Dial the number yourself, then say how it went.</p>
        <div className="flex flex-wrap gap-2">
          <Button isLoading={busy === "RESULT"} disabled={!!busy} onClick={() => void say(true)}>We spoke</Button>
          <Button variant="outline" disabled={!!busy} onClick={() => void say(false)}>No answer</Button>
          {byHand.canOpen ? <Button variant="ghost" asChild><Link href={`/dashboard/leads/${byHand.leadId}`}>Open lead</Link></Button> : null}
        </div>
      </Frame>
    );
  }
  if (!call) return null;
  const left = secondsLeft(call.mine!.expiresAt, now, skew), rings = call.mine!.kind === "RING", more = calls.length - 1;
  return (
    <Frame label={offerTitle(call)} title={offerTitle(call)} clock={left === null ? null : clockText(left)} urgent={left !== null && left <= 10}>
      <div className="min-w-0">
        <p className="truncate text-base font-semibold" title={call.person.name}>{call.person.name}</p>
        <p className="truncate text-sm text-muted-foreground">{[call.person.source, call.person.about].filter(Boolean).join(" · ") || "No source"}</p>
        {call.tryNo > 0 || (call.owner && !call.asked.some((one) => one.id === call.owner!.id)) ? (
          <p className="truncate text-xs text-muted-foreground">{[call.tryNo > 0 ? `Call ${call.tryNo + 1} of ${call.tries + 1}` : null, call.owner ? `Owner: ${call.owner.name}` : null].filter(Boolean).join(" · ")}</p>
        ) : null}
      </div>
      {call.notes ? <p className="max-h-24 overflow-y-auto rounded-md bg-muted px-2.5 py-1.5 text-sm"><span className="font-medium">Voice bot: </span>{call.notes}</p> : null}
      {rings ? <p className="text-sm">Pick up your phone to speak to them.</p> : (
        <div className="flex flex-wrap items-center gap-2">
          <Button isLoading={busy === "ACCEPT"} disabled={!!busy} onClick={() => void act("ACCEPT")}>Accept and call</Button>
          <Button variant="outline" isLoading={busy === "DECLINE"} disabled={!!busy} onClick={() => void act("DECLINE")}>Not now</Button>
          {more > 0 && !pathname?.startsWith(NEW_LEADS) ? <Link href={NEW_LEADS} className="ml-auto text-xs text-muted-foreground hover:underline">{more} more waiting</Link> : null}
        </div>
      )}
    </Frame>
  );
}

function Frame({ label, title, clock, urgent, onClose, children }: { label: string; title: string; clock?: string | null; urgent?: boolean; onClose?: () => void; children: React.ReactNode }) {
  return (
    <aside role="complementary" aria-label={label} className="fixed right-[calc(1rem+var(--help-panel,0px))] top-16 z-40 w-[min(360px,calc(100vw-32px))] overflow-hidden rounded-xl border bg-card shadow-dialog">
      <span className="sr-only" role="status">{label}</span>
      <div className="flex items-center gap-2.5 border-b px-4 py-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-status-info text-status-info-foreground"><PhoneOutgoing aria-hidden className="size-4" /></span>
        <p className="min-w-0 flex-1 text-sm font-semibold">{title}</p>
        {clock ? <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-sm font-medium tabular-nums", urgent && "border-destructive text-destructive")}>{clock}</span> : null}
        {onClose ? <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}><X className="size-4" /></Button> : null}
      </div>
      <div className="space-y-3 p-4">{children}</div>
    </aside>
  );
}
