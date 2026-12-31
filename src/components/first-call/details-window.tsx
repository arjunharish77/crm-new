"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { STATE_LABELS } from "@/lib/first-call/people";
import type { FirstCallDetail } from "@/lib/first-call/view";
import { offerText, startText, stateOf, tryLine } from "@/lib/first-call/words";
import { ErrorState } from "@/components/common/error-state";
import { usePagedList, ListPager } from "@/components/common/list-pager";
import { PhoneText } from "@/components/common/phone-text";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";

/** One first call: who was asked, and for those who look after it: give it to somebody or stop it. */
export function FirstCallWindow({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<FirstCallDetail | null>(null), [failed, setFailed] = useState<string | null>(null), [userId, setUserId] = useState(""), [note, setNote] = useState(""), [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => apiFetch<FirstCallDetail>(`/first-calls/${id}`).then((answer) => { setDetail(answer); setFailed(null); }, (error: Error) => setFailed(error?.message || "This call couldn't be loaded.")), [id]);
  useEffect(() => { void load(); }, [load]);
  const offers = usePagedList([...(detail?.offers ?? [])].reverse(), 8);

  const send = async (body: object, done: string, close = true) => {
    setBusy((body as { do: string }).do);
    try {
      await apiFetch(`/first-calls/${id}`, { method: "POST", body: JSON.stringify(body) });
      toast.success(done); onChanged();
      if (close) onClose(); else await load();
    } catch (error) { toast.error((error as Error)?.message || "This couldn't be saved. Try again."); void load(); } finally { setBusy(null); }
  };
  const call = detail?.call, state = call ? stateOf(call) : null, live = !!call && call.status !== "ENDED" && call.status !== "CALLING", canGive = live && call.canManage && call.status !== "BOT" && call.status !== "RINGING";
  return (
    <StandardDialog open onClose={onClose} title={call?.person.name ?? "First call"} subtitle={call ? [call.person.source, call.person.about].filter(Boolean).join(" · ") || undefined : undefined}
      actions={<><Button variant="outline" onClick={onClose}>Close</Button>{call?.leadId ? <Button asChild><Link href={`/dashboard/leads/${call.leadId}`}>Open lead</Link></Button> : null}</>}>
      {failed && !detail ? <ErrorState variant="inline" description={failed} onRetry={() => void load()} /> : !call ? <div className="space-y-2"><Skeleton className="h-16 w-full" /><Skeleton className="h-40 w-full" /></div> : (
        <div className="space-y-4">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
            <Fact label="Now"><Badge tone={state!.tone}>{state!.label}</Badge></Fact>
            <Fact label="Why">{startText(call)}</Fact>
            <Fact label="Rule">{call.ruleName}</Fact>
            <Fact label="Owner">{call.owner?.name ?? "Nobody"}</Fact>
            <Fact label="Calls">{tryLine(call)}</Fact>
            <Fact label={call.endedAt ? "Ended" : call.status === "WAITING" ? "Next call" : "Came in"}>{formatWorkspaceDateTime(call.endedAt ?? (call.status === "WAITING" ? call.nextAt : call.createdAt))}</Fact>
            {call.phone ? <Fact label="Phone"><PhoneText value={call.phone} /></Fact> : null}
          </dl>
          {call.endNote ? <p className="text-sm text-muted-foreground">{call.endNote}</p> : null}
          {call.notes ? <p className="rounded-md bg-muted px-3 py-2 text-sm"><span className="font-medium">Voice bot: </span>{call.notes}</p> : null}
          {canGive ? (
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1 basis-56">
                <Label className="mb-1" htmlFor="first-call-person">Give it to</Label>
                <Select value={userId} onValueChange={setUserId}>
                  <SelectTrigger id="first-call-person" className="w-full"><SelectValue placeholder="Choose a person" /></SelectTrigger>
                  <SelectContent>{detail!.people.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}<span className="text-muted-foreground"> · {STATE_LABELS[person.state]}{person.isOwner ? ", owner" : ""}</span></SelectItem>)}</SelectContent>
                </Select>
              </div>
              <Button disabled={!userId || !!busy} isLoading={busy === "GIVE"} onClick={() => void send({ do: "GIVE", userId }, "Given. They have five minutes to take it.")}>Give</Button>
            </div>
          ) : null}
          {live && call.canStop ? (
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1 basis-56">
                <Label className="mb-1" htmlFor="first-call-note">Stop calling them</Label>
                <Input id="first-call-note" value={note} maxLength={300} placeholder="Why (optional)" onChange={(event) => setNote(event.target.value)} />
              </div>
              <Button variant="destructive" disabled={!!busy} isLoading={busy === "STOP"} onClick={() => void send({ do: "STOP", note: note || null }, "Stopped")}>Stop</Button>
            </div>
          ) : null}
          <div>
            <h3 className="mb-1 text-sm font-semibold">Who was asked</h3>
            {offers.items.length ? (
              <ul className="divide-y rounded-lg border">
                {offers.items.map((offer) => (
                  <li key={offer.id} className="flex flex-wrap items-baseline gap-x-3 px-3 py-1.5 text-sm">
                    <span className="font-medium">{offer.person.name}</span><span className="min-w-0 flex-1 text-muted-foreground">{offerText(offer)}</span><span className="text-xs tabular-nums text-muted-foreground">{formatWorkspaceDateTime(offer.offeredAt)}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-muted-foreground">Nobody yet.</p>}
            <ListPager paging={offers} label="Who was asked" className="pt-2" />
          </div>
        </div>
      )}
    </StandardDialog>
  );
}
const Fact = ({ label, children }: { label: string; children: React.ReactNode }) => <div className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="break-words">{children}</dd></div>;
