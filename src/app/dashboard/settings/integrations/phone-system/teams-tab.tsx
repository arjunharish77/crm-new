"use client";
import { Plus, Trash2 } from "lucide-react";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { addTeamRow, removeTeamRow, teamRowErrors, teamTakenElsewhere, updateTeamRow } from "./panel-teams-helpers";
import type { PhoneSystemTabProps } from "./tab-props";

const GRID = "md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)_auto]";

// One row per team. From md up it is a table; below that each row is a bordered card, so it never
// scrolls sideways. Each control is named "<field>, row N".
export function TeamsTab({ draft, onChange, settings }: PhoneSystemTabProps) {
  const teams = settings.teams ?? [];
  const rows = draft.teamTelephony;
  const errors = teamRowErrors(rows, draft.inboundNumber);
  const plivo = draft.providerKind === "plivo";
  const canAdd = rows.length < teams.length;
  const setRows = (teamTelephony: typeof rows) => onChange({ teamTelephony });
  return (
    <div data-slot="phone-tab-teams" className="min-w-0">
      <Section layout="split" title="Team numbers" description="A team can call from its own caller ID and have its own incoming number.">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Switch id="team-assignment" checked={draft.enableTeamAssignment} onCheckedChange={(enableTeamAssignment) => onChange({ enableTeamAssignment })} />
        <Label htmlFor="team-assignment">Give teams their own numbers</Label>
      </div>
      {!draft.enableTeamAssignment ? (
        <p className="text-sm text-muted-foreground">Off: every call uses the workspace caller ID and inbound number from Numbers &amp; agents.</p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            A rep&apos;s calls show their team&apos;s caller ID. Calls to a team&apos;s incoming number pop up for that team first (the caller&apos;s lead owner if they&apos;re on the team).
            {plivo ? " With Plivo, assign each team number to the same Plivo Application." : ""}
          </p>
          {teams.length === 0 ? (
            <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">This workspace has no teams yet. Create a team first, then give it numbers here.</p>
          ) : rows.length === 0 ? (
            <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">No team numbers added. Teams without a row use the workspace numbers.</p>
          ) : (
            <Table exportName="Phone system teams" className="block md:table">
              <TableHeader className="hidden md:table-header-group">
                <TableRow>
                  <TableHead>Team</TableHead>
                  <TableHead>Caller ID</TableHead>
                  <TableHead>Incoming number</TableHead>
                  <TableHead>Panel URL (optional)</TableHead>
                  <TableHead className="w-10"><span className="sr-only">Remove</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="block space-y-3 md:table-row-group md:space-y-0">
                {rows.map((row, index) => {
                  const n = index + 1;
                  const taken = teamTakenElsewhere(rows, index);
                  const err = errors[index];
                  const cell = "block min-w-0 p-0 md:table-cell md:p-2 md:align-top";
                  const fieldError = (id: string, message: string | null) => (message ? <p id={id} className="mt-1 text-xs text-destructive">{message}</p> : null);
                  return (
                    <TableRow key={index} className={`grid gap-3 rounded-lg border p-3 md:table-row md:rounded-none md:border-0 md:border-b md:p-0 ${GRID}`}>
                      <TableCell className={cell}>
                        <SelectField
                          id={`team-row-${index}`}
                          label={<><span className="md:sr-only">Team</span><span className="sr-only">, row {n}</span></>}
                          value={row.teamId || undefined}
                          onValueChange={(teamId) => setRows(updateTeamRow(rows, index, { teamId }))}
                          placeholder="Choose a team"
                          error={err.team}
                        >
                          {teams.map((team) => <SelectItem key={team.id} value={team.id} disabled={taken.has(team.id)}>{team.name}</SelectItem>)}
                          {row.teamId && !teams.some((team) => team.id === row.teamId) ? <SelectItem value={row.teamId}>Unknown team</SelectItem> : null}
                        </SelectField>
                      </TableCell>
                      <TableCell className={cell}>
                        <span aria-hidden className="mb-1.5 block text-sm font-medium md:hidden">Caller ID</span>
                        <Input type="tel" inputMode="tel" autoComplete="off" placeholder="+919876543210" aria-label={`Caller ID, row ${n}`} aria-invalid={err.callerId ? true : undefined} aria-describedby={err.callerId ? `team-caller-${index}-error` : undefined} value={row.callerId} onChange={(event) => setRows(updateTeamRow(rows, index, { callerId: event.target.value }))} />
                        {fieldError(`team-caller-${index}-error`, err.callerId)}
                      </TableCell>
                      <TableCell className={cell}>
                        <span aria-hidden className="mb-1.5 block text-sm font-medium md:hidden">Incoming number</span>
                        <Input type="tel" inputMode="tel" autoComplete="off" placeholder="+919876543211" aria-label={`Incoming number, row ${n}`} aria-invalid={err.inboundNumber ? true : undefined} aria-describedby={err.inboundNumber ? `team-incoming-${index}-error` : undefined} value={row.inboundNumber} onChange={(event) => setRows(updateTeamRow(rows, index, { inboundNumber: event.target.value }))} />
                        {fieldError(`team-incoming-${index}-error`, err.inboundNumber)}
                      </TableCell>
                      <TableCell className={cell}>
                        <span aria-hidden className="mb-1.5 block text-sm font-medium md:hidden">Panel URL (optional)</span>
                        <Input type="url" inputMode="url" autoComplete="off" placeholder="https://" aria-label={`Panel URL, row ${n}`} aria-invalid={err.panelUrl ? true : undefined} aria-describedby={err.panelUrl ? `team-panel-${index}-error` : undefined} value={row.agentPanelUrl} onChange={(event) => setRows(updateTeamRow(rows, index, { agentPanelUrl: event.target.value }))} />
                        {fieldError(`team-panel-${index}-error`, err.panelUrl)}
                      </TableCell>
                      <TableCell className="block p-0 md:table-cell md:p-2 md:align-top">
                        <Button type="button" variant="ghost" size="sm" className="md:size-9 md:px-0" aria-label={`Remove row ${n}`} onClick={() => setRows(removeTeamRow(rows, index))}>
                          <Trash2 className="size-4" aria-hidden />
                          <span className="md:hidden">Remove</span>
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
          {teams.length > 0 ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="outline" size="sm" disabled={!canAdd} onClick={() => setRows(addTeamRow(rows, teams))}>
                <Plus className="size-4" aria-hidden />
                Add team
              </Button>
              <p className="text-xs text-muted-foreground">{canAdd ? "Numbers are saved with country code, e.g. +919876543210. A team's incoming number can't be the workspace inbound number." : "Every team already has a row."}</p>
            </div>
          ) : null}
        </>
      )}
      </Section>
    </div>
  );
}
