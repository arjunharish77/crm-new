"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { PhoneOutgoing } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { clockText, FIRST_CALLS_CHANGED, secondsLeft, waitText } from "@/lib/first-call/offer";
import { LIST_VIEWS, type AcceptedCall, type FirstCallList, type FirstCallView, type ListView } from "@/lib/first-call/view";
import { startText, stateOf, tryLine, whoText } from "@/lib/first-call/words";
import { useUrlState } from "@/hooks/use-url-state";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { useActiveCall } from "@/providers/active-call-provider";
import { AlertsPrompt } from "@/components/alerts/alerts-prompt";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { lazyWindow } from "@/components/common/lazy-window";
import { ModuleGate } from "@/components/common/module-gate";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { TableSkeleton } from "@/components/common/skeletons";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

const DetailsWindow = lazyWindow(() => import("@/components/first-call/details-window").then((loaded) => loaded.FirstCallWindow));
const LABELS: Record<ListView, string> = { NOW: "Waiting now", LATER: "Later", ENDED: "Ended" };
const EMPTY: Record<ListView, string> = { NOW: "Nobody is waiting for a call", LATER: "Nobody is to be called later", ENDED: "No first calls ended in the last 30 days" };
const ALL_TEAMS = "ALL";

function NewLeads() {
  const tabs = LIST_VIEWS.map((value) => ({ value, label: LABELS[value] }));
  const [view, setView] = usePageTab<ListView>(tabs, "NOW"), [open, setOpen] = useUrlState<string>("call", ""), [teamId, setTeamId] = useUrlState<string>("team", ALL_TEAMS), [page, setPage] = useState(1);
  const [list, setList] = useState<FirstCallList | null>(null), [failed, setFailed] = useState<string | null>(null), [now, setNow] = useState(() => Date.now()), [skew, setSkew] = useState(0), [busy, setBusy] = useState<string | null>(null);
  const { trackCall, openOutcome } = useActiveCall(), wanted = useRef("");

  const load = useCallback(async () => {
    const question = `view=${view}&page=${page}${teamId !== ALL_TEAMS ? `&teamId=${encodeURIComponent(teamId)}` : ""}`;
    wanted.current = question;
    try {
      const answer = await apiFetch<FirstCallList>(`/first-calls?${question}`);
      if (wanted.current !== question) return;
      setList(answer); setFailed(null); setSkew(Date.now() - Date.parse(answer.now)); setNow(Date.now());
    } catch (error) { if (wanted.current === question) setFailed((error as Error)?.message || "The list couldn't be loaded."); }
  }, [view, page, teamId]);
  useEffect(() => { void load(); }, [load]);
  useVisibleInterval(() => void load(), 10_000);
  useVisibleInterval(() => setNow(Date.now()), view === "NOW" ? 1000 : null);
  useEffect(() => { const again = () => void load(); window.addEventListener(FIRST_CALLS_CHANGED, again); return () => window.removeEventListener(FIRST_CALLS_CHANGED, again); }, [load]);

  const act = async (call: FirstCallView, body: { do: "ACCEPT" } | { do: "RESULT"; answered: boolean }) => {
    setBusy(call.id);
    try {
      const answer = await apiFetch<AcceptedCall>(`/first-calls/${call.id}`, { method: "POST", body: JSON.stringify(body) });
      if (body.do === "RESULT") { toast.success("Saved"); openOutcome({ callLogId: call.callLogId, leadId: call.leadId, opportunityId: call.opportunityId }); }
      else if (answer.byHand) toast.success(`${answer.name} is yours. Dial the number, then say how it went.`);
      else { toast.success(`Pick up your phone. ${answer.name} is called next.`); if (answer.callLogId) trackCall({ callLogId: answer.callLogId, leadId: answer.leadId, opportunityId: answer.opportunityId, label: answer.name }); }
    } catch (error) { toast.error((error as Error)?.message || "This couldn't be saved. Try again."); } finally { setBusy(null); void load(); }
  };
  const actions = (call: FirstCallView) => {
    if (call.mine && call.mine.kind !== "RING") return <Button size="xs" disabled={!!busy} isLoading={busy === call.id} onClick={() => void act(call, { do: "ACCEPT" })}>Accept and call</Button>;
    // The phone system reports most results by itself. This is for a call dialled by hand, or one that never got a result.
    if (call.status === "CALLING" && call.mayReport) return <><Button size="xs" variant="outline" disabled={!!busy} onClick={() => void act(call, { do: "RESULT", answered: true })}>We spoke</Button><Button size="xs" variant="outline" disabled={!!busy} onClick={() => void act(call, { do: "RESULT", answered: false })}>No answer</Button></>;
    return null;
  };
  const pages = list ? Math.max(1, Math.ceil(list.counts[view] / list.pageSize)) : 1;
  return (
    <div className={cn(PAGE_WIDE, "space-y-3")}>
      <PageHeader title="New leads" description="Who waits for a first call, and whose turn it is." backHref="/dashboard/call-center" backLabel="Call center" />
      <AlertsPrompt />
      <div className="flex flex-wrap items-center gap-2">
        <PageTabs label="First calls" tabs={tabs.map((tab) => ({ ...tab, count: list?.counts[tab.value] }))} value={view} onChange={(next) => { setView(next); setPage(1); setList(null); }} className="min-w-0 flex-1" />
        {list && list.teams.length > 1 ? (
          <Select value={teamId} onValueChange={(next) => { setTeamId(next); setPage(1); }}>
            <SelectTrigger aria-label="Team" className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value={ALL_TEAMS}>All teams</SelectItem>{list.teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}</SelectContent>
          </Select>
        ) : null}
      </div>
      {failed ? <ErrorState variant={list ? "inline" : undefined} description={failed} onRetry={() => void load()} /> : null}
      {!list ? (failed ? null : <TableSkeleton rows={8} columns={6} hasToolbar={false} />) : !list.calls.length ? (
        <Card className="py-0"><EmptyState icon={<PhoneOutgoing />} title={EMPTY[view]} description={view === "NOW" ? "New leads show up here as soon as a first call rule fits them." : undefined} /></Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table data-phone-cards>
            <TableHeader><TableRow><TableHead>Student</TableHead><TableHead>{view === "NOW" ? "Waiting" : view === "LATER" ? "Next call" : "Ended"}</TableHead><TableHead>State</TableHead><TableHead>Who</TableHead><TableHead>Owner</TableHead><TableHead>Why</TableHead><TableHead className="text-right"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
            <TableBody autoPage={false}>
              {list.calls.map((call) => {
                const state = stateOf(call, now - skew), left = secondsLeft(call.asked.find((one) => one.expiresAt)?.expiresAt ?? null, now, skew), about = [call.person.source, call.person.about].filter(Boolean).join(" · "), who = whoText(call);
                return (
                  <TableRow key={call.id}>
                    <TableCell data-label="Student"><div className="min-w-0 max-md:text-right">{call.leadId ? <HoverLink href={`/dashboard/leads/${call.leadId}`} className="font-medium hover:underline">{call.person.name}</HoverLink> : <span className="font-medium">{call.person.name}</span>}{about ? <span className="block max-w-72 truncate text-xs text-muted-foreground max-md:ml-auto" title={about}>{about}</span> : null}</div></TableCell>
                    <TableCell data-label={view === "NOW" ? "Waiting" : view === "LATER" ? "Next call" : "Ended"} className="whitespace-nowrap tabular-nums">{view === "NOW" ? waitText(call.openSince, now - skew) : formatWorkspaceDateTime(view === "LATER" ? call.nextAt : call.endedAt)}</TableCell>
                    <TableCell data-label="State"><span className="inline-flex flex-wrap items-center gap-1.5"><Badge tone={state.tone}>{state.label}</Badge>{view !== "ENDED" && call.tryNo ? <span className="text-xs text-muted-foreground">{tryLine(call)}</span> : null}</span></TableCell>
                    <TableCell data-label="Who">{who || <span className="text-muted-foreground">-</span>}{left && call.status === "OFFERING" ? <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{clockText(left)}</span> : null}</TableCell>
                    <TableCell data-label="Owner">{call.owner?.name ?? <span className="text-muted-foreground">Nobody</span>}</TableCell>
                    <TableCell data-label="Why" className="text-muted-foreground">{startText(call)}</TableCell>
                    <TableCell data-label=""><div className="flex flex-wrap items-center justify-end gap-1.5">{actions(call)}<Button size="xs" variant="ghost" onClick={() => setOpen(call.id)} aria-label={`Details of ${call.person.name}`}>Details</Button></div></TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {pages > 1 ? <div className="flex items-center justify-end gap-2 border-t px-3 py-2 text-sm"><span className="text-muted-foreground">Page {page} of {pages}</span><Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button><Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button></div> : null}
        </Card>
      )}
      {open ? <DetailsWindow id={open} onClose={() => setOpen("")} onChanged={() => void load()} /> : null}
    </div>
  );
}

export default function NewLeadsPage() {
  return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><NewLeads /></ModuleGate>;
}
