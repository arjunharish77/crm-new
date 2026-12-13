"use client";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { FieldInput } from "../integrations-shared";
import { AgentMappingTable } from "./agent-mapping-table";
import type { PhoneSystemTabProps } from "./tab-props";

export function NumbersAgentsTab({ draft, onChange, providerKind, settings }: PhoneSystemTabProps) {
  const custom = providerKind === "custom";
  const users = settings.workspaceUsers;
  const usersError = settings.workspaceUsersError;
  return (
    <div className="min-w-0 space-y-6">
      <section aria-labelledby="phone-numbers-heading" className="space-y-3">
        <div>
          <h3 id="phone-numbers-heading" className="text-base font-semibold">Numbers</h3>
          <p className="text-sm text-muted-foreground">Numbers are saved with their country code. A 10-digit number, or one starting with 0, gets the workspace&apos;s default country code: 98765 43210 is saved as +919876543210.</p>
        </div>
        <div className="grid min-w-0 gap-4 md:grid-cols-2">
          <FieldInput label="Inbound number" type="tel" value={draft.inboundNumber} onChange={(inboundNumber) => onChange({ inboundNumber })} />
          <FieldInput label="Caller ID (outbound)" type="tel" value={draft.outboundCallerId} onChange={(outboundCallerId) => onChange({ outboundCallerId })} />
          <FieldInput label="Default agent phone" type="tel" value={draft.defaultAgentNumber} onChange={(defaultAgentNumber) => onChange({ defaultAgentNumber })} />
        </div>
        {custom ? (
          <div className="grid min-w-0 gap-4 md:grid-cols-2">
            <PhoneFormatSelect value={draft.phoneFormat} onChange={(phoneFormat) => onChange({ phoneFormat })} label="Customer phone format" />
            <PhoneFormatSelect value={draft.agentPhoneFormat} onChange={(agentPhoneFormat) => onChange({ agentPhoneFormat })} label="Agent phone format" />
          </div>
        ) : null}
        <p className="text-xs text-muted-foreground">{custom ? "The formats decide how numbers are written into your dialler's request." : "Plivo always receives numbers in international format, so there is nothing to choose."}</p>
      </section>
      <section aria-labelledby="phone-agents-heading" className="space-y-3">
        <div>
          <h3 id="phone-agents-heading" className="text-base font-semibold">Agents</h3>
          <p className="text-sm text-muted-foreground">
            {custom
              ? "Each user's calls ring the phone on their CRM profile. A row here sets the phone to ring and the agent id or extension your dialler knows them by."
              : "Each user's calls ring the phone on their CRM profile. A row here overrides it with another phone."}
          </p>
        </div>
        {usersError ? <p role="alert" className="text-sm text-destructive">The workspace&apos;s users could not be loaded, so rows can&apos;t be edited right now. Reload the page to try again.</p> : null}
        <AgentMappingTable rows={draft.userAgentMappings} users={users} showAgentId={custom} onChange={(userAgentMappings) => onChange({ userAgentMappings })} />
      </section>
    </div>
  );
}
