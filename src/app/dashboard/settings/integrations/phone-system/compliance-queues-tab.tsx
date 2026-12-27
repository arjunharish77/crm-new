"use client";
import { Section } from "@/components/common/section";
import { BlockedNumbers } from "@/components/communications/blocked-numbers";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { FieldInput } from "../integrations-shared";
import type { PhoneSystemTabProps } from "./tab-props";

const NO_TEAM = "none";

export function ComplianceQueuesTab({ draft, onChange, settings }: PhoneSystemTabProps) {
  const { teams } = settings;
  const quiet = draft.callingQuietHours;
  const setQuiet = (patch: Partial<typeof quiet>) => onChange({ callingQuietHours: { ...quiet, ...patch } });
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
        description="Numbers on this list get no calls, and the agent is told why. A change here takes effect at once; it is not part of Save. A contact who has opted out of phone contact on their record is blocked too."
      >
        <BlockedNumbers channel="PHONE" />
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
    </div>
  );
}
