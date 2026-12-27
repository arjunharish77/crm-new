import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentMappingTable } from "@/app/dashboard/settings/integrations/phone-system/agent-mapping-table";
import { ProviderCard } from "@/app/dashboard/settings/integrations/phone-system/provider-card";
import { NumbersAgentsTab } from "@/app/dashboard/settings/integrations/phone-system/numbers-agents-tab";
import { ComplianceQueuesTab } from "@/app/dashboard/settings/integrations/phone-system/compliance-queues-tab";
import { CallUpdatesTab } from "@/app/dashboard/settings/integrations/phone-system/call-updates-tab";
import { AgentPanelPopupTab } from "@/app/dashboard/settings/integrations/phone-system/agent-panel-popup-tab";
import { TeamsTab } from "@/app/dashboard/settings/integrations/phone-system/teams-tab";
import { TestTab } from "@/app/dashboard/settings/integrations/phone-system/test-tab";
import { DialogsProvider } from "@/components/common/dialogs-provider";
import type { PhoneSystemTabProps } from "@/app/dashboard/settings/integrations/phone-system/tab-props";
import { draftFromServer, type TelephonyDraft } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";

vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: { isTenantAdmin: true } }) }));

// No DOM test environment: static markup is enough to check labels, columns and which fields show.
const users = [{ id: "u1", name: "Asha", email: "asha@example.com" }, { id: "u2", name: "Ravi", email: "ravi@example.com" }];
const rows = [{ userId: "u1", phoneNumber: "+919876543210", agentId: "201" }, { userId: "", phoneNumber: "", agentId: "" }];
const table = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(AgentMappingTable, { rows, users, onChange: () => {}, showAgentId: true, ...props } as never));
const noop = () => {};
const tabProps = (draft: TelephonyDraft, settings: Record<string, unknown> = {}): PhoneSystemTabProps => ({
  draft, onChange: noop, providerKind: draft.providerKind ?? "plivo", savedDraft: draft, hasUnsavedChanges: false, tenantId: "tenant-1",
  settings: { workspaceUsers: users, workspaceUsersError: false, teams: [{ id: "t1", name: "Sales" }], ...settings } as never,
});

describe("AgentMappingTable", () => {
  it("renders labelled controls for each row and an Add agent button", () => {
    const out = table({});
    for (const row of [1, 2]) {
      expect(out).toContain(`aria-label="Agent phone, row ${row}"`);
      expect(out).toContain(`aria-label="Agent id or extension, row ${row}"`);
      expect(out).toContain(`aria-label="Remove row ${row}"`);
      expect(out).toContain(`>, row ${row}</span>`);
    }
    expect(out).toContain('type="tel"');
    expect(out).toContain("Add agent");
    expect(out).toContain("Saved with country code, e.g. +911234567890");
  });
  it("hides the agent id column for Plivo", () => {
    const out = table({ showAgentId: false });
    expect(out).not.toContain("Agent id or extension");
    expect(out).toContain("Agent phone, row 1");
  });
  it("shows an empty state and still offers Add agent", () => {
    const out = table({ rows: [] });
    expect(out).toContain("No agents added");
    expect(out).toContain("Add agent");
  });
});

describe("ProviderCard", () => {
  const card = (providerKind: "plivo" | "custom" | null) => renderToStaticMarkup(createElement(ProviderCard, { draft: { ...draftFromServer({}), providerKind }, onChange: noop, plivoCallbackUrls: null, plivoCallbackError: null, onCopy: noop }));
  it("shows only the Plivo fields for Plivo", () => {
    const out = card("plivo");
    expect(out).toContain("Plivo Auth ID");
    expect(out).not.toContain("Click-to-call URL");
    expect(out).not.toContain('data-slot="custom-request-slot"');
  });
  it("shows only the custom fields for the custom connector", () => {
    const out = card("custom");
    expect(out).not.toContain("Plivo Auth ID");
    expect(out).toContain("Name");
    expect(out).toContain('data-slot="custom-request-slot"');
  });
  it("offers both providers with a labelled Enabled switch, and no provider fields when none is chosen", () => {
    const out = card(null);
    expect(out).toContain("Custom (HTTP) connector");
    expect(out).toContain('for="phone-system-enabled"');
    expect(out).not.toContain("Plivo Auth ID");
  });
});

describe("Numbers & agents tab", () => {
  const tab = (providerKind: "plivo" | "custom") => renderToStaticMarkup(createElement(NumbersAgentsTab, tabProps({ ...draftFromServer({}), providerKind, userAgentMappings: [{ userId: "u1", phoneNumber: "", agentId: "" }] })));
  it("shows each number once and the phone formats only for the custom connector", () => {
    const custom = tab("custom");
    expect(custom.match(/Inbound number/g)).toHaveLength(1);
    expect(custom).toContain("Customer phone format");
    expect(custom).toContain("Agent phone format");
    expect(custom).toContain("Agent id or extension");
    const plivo = tab("plivo");
    expect(plivo).not.toContain("Customer phone format");
    expect(plivo).not.toContain("Agent id or extension");
  });
});

describe("Compliance & queues tab", () => {
  it("keeps quiet hours, do-not-call, retention and the queue team", () => {
    const out = renderToStaticMarkup(createElement(DialogsProvider, null, createElement(ComplianceQueuesTab, tabProps(draftFromServer({})))));
    for (const text of ["Block click-to-call during quiet hours", "Do-not-call list", "Recording retention (days)", "Default call queue team", "Add number"]) expect(out).toContain(text);
    expect(out).toContain('data-slot="select-trigger"');
    expect(out).not.toMatch(/<select(?![^>]*aria-hidden)/);
  });
});

describe("tabs owned by later pieces of the screen", () => {
  it("each has its own component and takes the shared props", () => {
    const props = tabProps({ ...draftFromServer({}), providerKind: "custom" });
    for (const [tab, slot] of [[CallUpdatesTab, "call-updates"], [AgentPanelPopupTab, "agent-panel-popup"], [TeamsTab, "teams"], [TestTab, "test"]] as const) {
      expect(renderToStaticMarkup(createElement(tab, props))).toContain(`data-slot="phone-tab-${slot}"`);
    }
  });
});
