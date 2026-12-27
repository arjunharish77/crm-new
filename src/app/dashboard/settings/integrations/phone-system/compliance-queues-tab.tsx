"use client";
import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { PhoneText } from "@/components/common/phone-text";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { FieldInput } from "../integrations-shared";
import type { PhoneSystemTabProps } from "./tab-props";
import { humanizeEnum } from "@/lib/display/status";

const NO_TEAM = "none";

export function ComplianceQueuesTab({ draft, onChange, settings }: PhoneSystemTabProps) {
  const { teams, doNotCallList, newDoNotCallNumber, setNewDoNotCallNumber: onNewDoNotCallNumber, handleAddDoNotCallNumber: onAddDoNotCall, handleRemoveDoNotCallNumber: onRemoveDoNotCall } = settings;
  const quiet = draft.callingQuietHours;
  const setQuiet = (patch: Partial<typeof quiet>) => onChange({ callingQuietHours: { ...quiet, ...patch } });
  // Adding a number happens in a small window; it closes once the number is on the list.
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const add = async () => {
    setSaving(true);
    try { if (await onAddDoNotCall()) setAdding(false); } finally { setSaving(false); }
  };
  return (
    <div className="min-w-0">
      <Section layout="split" id="quiet-hours" title="Quiet hours" description="Calls attempted inside this window are blocked before dialing. The window is in your workspace's time zone (Settings › Workspace profile).">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Switch id="quiet-hours-enabled" checked={quiet.enabled} onCheckedChange={(enabled) => setQuiet({ enabled })} />
          <Label htmlFor="quiet-hours-enabled">Block click-to-call during quiet hours</Label>
        </div>
        <div className="flex min-w-0 flex-wrap gap-3">
          <FieldInput className="w-36" label="Quiet hours start" type="time" value={quiet.start} onChange={(start) => setQuiet({ start })} />
          <FieldInput className="w-36" label="Quiet hours end" type="time" value={quiet.end} onChange={(end) => setQuiet({ end })} />
        </div>
      </Section>

      <Section
        layout="split"
        id="dnc"
        title="Do-not-call list"
        description="Numbers on this list are blocked from click-to-call, and the agent is told why. Adding or removing a number takes effect at once; it is not part of Save. A contact who has opted out of phone contact on their record is blocked too."
        actions={<Button type="button" variant="outline" size="sm" onClick={() => setAdding(true)}><Plus className="size-4" aria-hidden />Add number</Button>}
      >
        {doNotCallList.length === 0 ? (
          <p className="text-sm text-muted-foreground">No numbers suppressed yet.</p>
        ) : (
          <div className="overflow-hidden rounded-lg border bg-card">
            <Table exportName="Do-not-call list">
              <TableHeader>
                <TableRow>
                  <TableHead>Number</TableHead>
                  <TableHead>Why</TableHead>
                  <TableHead>Added</TableHead>
                  <TableHead className="w-0"><span className="sr-only">Remove</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {doNotCallList.map((entry) => (
                  <TableRow key={entry.id}>
                    <TableCell className="font-medium"><PhoneText value={entry.address} /></TableCell>
                    <TableCell>{entry.reason ? humanizeEnum(entry.reason) : "Added by hand"}</TableCell>
                    <TableCell className="w-full">{formatWorkspaceDateTime(entry.createdAt)}</TableCell>
                    <TableCell><Button type="button" variant="ghost" size="icon" aria-label={`Remove ${entry.address} from the do-not-call list`} onClick={() => onRemoveDoNotCall(entry.id)}><Trash2 className="size-4" aria-hidden /></Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>

      <Section layout="split" id="retention" title="Recordings" description="Applies to recordings captured after this is set. Leave blank or 0 to keep recordings for good. Expired recordings are cleared automatically; the call log entry and its details are kept.">
        <div className="space-y-1.5">
          <Label htmlFor="recording-retention-days">Recording retention (days)</Label>
          <Input id="recording-retention-days" type="number" min={0} className="w-40" placeholder="Keep for good" value={draft.recordingRetentionDays} onChange={(event) => onChange({ recordingRetentionDays: event.target.value })} />
        </div>
      </Section>

      <Section layout="split" id="queue" title="Call queue" description="Missed calls and inbound calls with no matching lead or opportunity go to this team's queue. Queued calls, claiming and each team's backlog are managed from the Call center.">
        <SelectField id="default-call-queue-team" label="Default call queue team" className="w-64 max-w-full" value={draft.defaultCallQueueTeamId || NO_TEAM} onValueChange={(value) => onChange({ defaultCallQueueTeamId: value === NO_TEAM ? "" : value })}>
          <SelectItem value={NO_TEAM}>Auto-routing disabled</SelectItem>
          {teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}
        </SelectField>
      </Section>

      <StandardDialog open={adding} onClose={() => setAdding(false)} title="Add a number to the do-not-call list" maxWidth="xs"
        actions={<><Button type="button" variant="outline" onClick={() => setAdding(false)}>Cancel</Button><Button type="button" disabled={saving} onClick={add}>{saving ? "Adding…" : "Add number"}</Button></>}>
        <form onSubmit={(event) => { event.preventDefault(); if (!saving) add(); }}>
          <FieldInput label="Phone number" type="tel" placeholder="+911234567890" value={newDoNotCallNumber} onChange={onNewDoNotCallNumber} hint="Click-to-call to this number is blocked as soon as it is added." />
          <button type="submit" hidden aria-hidden tabIndex={-1} />
        </form>
      </StandardDialog>
    </div>
  );
}
