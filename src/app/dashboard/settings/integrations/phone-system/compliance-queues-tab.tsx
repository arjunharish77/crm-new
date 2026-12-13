"use client";
import { Info, Plus, Trash2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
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

const NO_TEAM = "none";

export function ComplianceQueuesTab({ draft, onChange, settings }: PhoneSystemTabProps) {
  const { teams, doNotCallList, newDoNotCallNumber, setNewDoNotCallNumber: onNewDoNotCallNumber, handleAddDoNotCallNumber: onAddDoNotCall, handleRemoveDoNotCallNumber: onRemoveDoNotCall } = settings;
  const quiet = draft.callingQuietHours;
  const setQuiet = (patch: Partial<typeof quiet>) => onChange({ callingQuietHours: { ...quiet, ...patch } });
  return (
    <div className="min-w-0 space-y-8">
      <section aria-labelledby="quiet-hours-heading" className="space-y-3">
        <h3 id="quiet-hours-heading" className="text-base font-semibold">Quiet hours</h3>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Switch id="quiet-hours-enabled" checked={quiet.enabled} onCheckedChange={(enabled) => setQuiet({ enabled })} />
          <Label htmlFor="quiet-hours-enabled">Block click-to-call during quiet hours</Label>
        </div>
        <Alert variant="info"><Info /><AlertDescription>Calls attempted inside this window are blocked before dialing. The window is in your workspace&apos;s time zone (Settings › General).</AlertDescription></Alert>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <FieldInput label="Quiet hours start" type="time" value={quiet.start} onChange={(start) => setQuiet({ start })} />
          <FieldInput label="Quiet hours end" type="time" value={quiet.end} onChange={(end) => setQuiet({ end })} />
        </div>
      </section>

      <section aria-labelledby="dnc-heading" className="space-y-3">
        <div>
          <h3 id="dnc-heading" className="text-base font-semibold">Do-not-call list</h3>
          <p className="text-sm text-muted-foreground">Numbers on this list are blocked from click-to-call, with the same explanation shown to the agent. Adding or removing a number takes effect immediately; it is not part of Save.</p>
        </div>
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <FieldInput className="min-w-0 flex-1 basis-48" label="Phone number" type="tel" value={newDoNotCallNumber} onChange={onNewDoNotCallNumber} />
          <Button type="button" onClick={onAddDoNotCall}><Plus className="size-4" aria-hidden />Add</Button>
        </div>
        {doNotCallList.length === 0 ? (
          <p className="text-sm text-muted-foreground">No numbers suppressed yet.</p>
        ) : (
          <ul className="space-y-2">
            {doNotCallList.map((entry) => (
              <li key={entry.id} className="flex min-w-0 items-center justify-between gap-2 rounded-md border px-3 py-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium"><PhoneText value={entry.address} /></p>
                  <p className="text-xs text-muted-foreground">{entry.reason ?? "MANUAL"} · added {formatWorkspaceDateTime(entry.createdAt)}</p>
                </div>
                <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${entry.address} from the do-not-call list`} onClick={() => onRemoveDoNotCall(entry.id)}><Trash2 className="size-4" aria-hidden /></Button>
              </li>
            ))}
          </ul>
        )}
        <Alert variant="info"><Info /><AlertDescription>Calling consent and opt-out capture reuse the same suppression and consent records as email, WhatsApp and SMS. A contact who has opted out of phone contact on their record is blocked here too. Blocked calls tell the agent why: do-not-call, opted out, or quiet hours.</AlertDescription></Alert>
      </section>

      <section aria-labelledby="retention-heading" className="space-y-1.5">
        <h3 id="retention-heading" className="text-base font-semibold">Recordings</h3>
        <Label htmlFor="recording-retention-days">Recording retention (days)</Label>
        <Input id="recording-retention-days" type="number" min={0} className="w-40" placeholder="Keep indefinitely" value={draft.recordingRetentionDays} onChange={(event) => onChange({ recordingRetentionDays: event.target.value })} />
        <p className="text-xs text-muted-foreground">Applies to new recordings captured after this is set. Leave blank or 0 to keep recordings indefinitely. Expired recordings are cleared automatically; the call log entry and its details are kept.</p>
      </section>

      <section aria-labelledby="queue-heading" className="space-y-3">
        <h3 id="queue-heading" className="text-base font-semibold">Call queue</h3>
        <Alert variant="info"><Info /><AlertDescription>Missed calls and inbound calls with no matching lead or opportunity are routed into this team&apos;s queue for triage. Choose &ldquo;Auto-routing disabled&rdquo; to turn this off.</AlertDescription></Alert>
        <SelectField id="default-call-queue-team" label="Default call queue team" className="max-w-sm" value={draft.defaultCallQueueTeamId || NO_TEAM} onValueChange={(value) => onChange({ defaultCallQueueTeamId: value === NO_TEAM ? "" : value })}>
          <SelectItem value={NO_TEAM}>Auto-routing disabled</SelectItem>
          {teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}
        </SelectField>
        <p className="text-xs text-muted-foreground">Queued calls, claiming and each team&apos;s backlog are managed from the Call Center workspace.</p>
      </section>
    </div>
  );
}
