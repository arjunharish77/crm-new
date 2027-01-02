"use client";

import { useCallback, useEffect, useState } from "react";
import { PhoneOutgoing } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { firstCallsPath } from "@/lib/record-page-paths";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { FIRST_CALLS_CHANGED, waitText } from "@/lib/first-call/offer";
import type { FirstCallView } from "@/lib/first-call/view";
import { stateOf, tryLine, whoText } from "@/lib/first-call/words";
import { useRecordsChanged } from "@/lib/records-events";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { lazyWindow } from "@/components/common/lazy-window";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

const DetailsWindow = lazyWindow(() => import("./details-window").then((loaded) => loaded.FirstCallWindow));
/** One that ended stays on the lead's page for so many days. */
const SHOWN_DAYS = 14;

/** One line on the lead's page: who calls them first, or how it ended. Nothing without a first call. */
export function FirstCallStrip({ leadId }: { leadId: string }) {
  const enabled = useModuleEnabled("TELEPHONY"), [call, setCall] = useState<FirstCallView | null>(null), [now, setNow] = useState(0), [open, setOpen] = useState(false);
  const load = useCallback(() => {
    if (!enabled) return;
    apiFetch<{ calls: FirstCallView[]; now: string }>(firstCallsPath(leadId)).then((answer) => { setCall(answer.calls[0] ?? null); setNow(Date.parse(answer.now)); }, () => undefined);
  }, [enabled, leadId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { window.addEventListener(FIRST_CALLS_CHANGED, load); return () => window.removeEventListener(FIRST_CALLS_CHANGED, load); }, [load]);
  useRecordsChanged(["activity"], load);
  useVisibleInterval(load, call && !call.endedAt ? 15_000 : null);
  if (!call || (call.endedAt && now - Date.parse(call.endedAt) > SHOWN_DAYS * 86_400_000)) return null;

  const state = stateOf(call, now), who = whoText(call);
  const more = call.endedAt ? [who, formatWorkspaceDateTime(call.endedAt)] : [who, call.status === "WAITING" ? (call.nextAt ? `next call ${formatWorkspaceDateTime(call.nextAt)}` : null) : `waiting ${waitText(call.openSince, now)}`, call.tryNo ? tryLine(call) : null];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-1.5 text-sm">
      <PhoneOutgoing aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="font-medium">First call</span>
      <Badge tone={state.tone}>{state.label}</Badge>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{more.filter(Boolean).join(" · ")}</span>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>Details</Button>
      {open ? <DetailsWindow id={call.id} onClose={() => setOpen(false)} onChanged={load} /> : null}
    </div>
  );
}
