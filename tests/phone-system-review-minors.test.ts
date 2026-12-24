// Final telephony review minors TR-M3 (panel switch bound to the draft), TR-M5 (import cycle)
// and TR-M6 (one name for the Recent call logs tab; sentence case since UI audit IN-12).
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentPanelPopupTab } from "@/app/dashboard/settings/integrations/phone-system/agent-panel-popup-tab";
import { HTTPS_REQUIRED_MESSAGE, panelPermissionFlags, panelPermissionsFromFlags } from "@/app/dashboard/settings/integrations/phone-system/panel-teams-helpers";
import * as draftModule from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import { draftFromServer, type TelephonyDraft } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import type { PhoneSystemTabProps } from "@/app/dashboard/settings/integrations/phone-system/tab-props";

const dir = path.join(process.cwd(), "src/app/dashboard/settings/integrations/phone-system");
const source = (file: string) => readFileSync(path.join(dir, file), "utf8");

const props = (draft: TelephonyDraft): PhoneSystemTabProps => ({
  draft, onChange: () => {}, providerKind: "plivo", savedDraft: draft, hasUnsavedChanges: false, tenantId: "t",
  settings: { teams: [], copyToClipboard: () => {} } as never,
});
const render = (patch: Partial<TelephonyDraft>) => renderToStaticMarkup(createElement(AgentPanelPopupTab, props({ ...draftFromServer({ config: { provider: "plivo" } }), ...patch })));

describe("TR-M3: the agent panel switch is the draft's agentPanelEnabled", () => {
  it("shows the fields and the required-URL error when the switch is on with no URL", () => {
    const out = render({ agentPanelEnabled: true, agentPanelUrl: "" });
    expect(out).toMatch(/id="agent-panel-enabled"[^>]*aria-checked="true"|aria-checked="true"[^>]*id="agent-panel-enabled"/);
    expect(out).toContain('id="agent-panel-url"');
    expect(out).toContain(HTTPS_REQUIRED_MESSAGE);
  });
  it("hides the fields when the switch is off, even with an address in the draft", () => {
    const out = render({ agentPanelEnabled: false, agentPanelUrl: "https://soft.example.com/a" });
    expect(out).not.toContain('id="agent-panel-url"');
    expect(out).toContain("agents see no Phone button");
  });
});

describe("TR-M5: no import cycle between telephony-draft and panel-teams-helpers", () => {
  it("panel-teams-helpers no longer imports from telephony-draft", () => {
    expect(source("panel-teams-helpers.ts")).not.toMatch(/from\s+["']\.\/telephony-draft["']/);
  });
  it("the permission helpers live in panel-teams-helpers only", () => {
    expect(draftModule).not.toHaveProperty("panelPermissionFlags");
    expect(draftModule).not.toHaveProperty("panelPermissionsFromFlags");
    expect(panelPermissionFlags("microphone; autoplay")).toEqual({ microphone: true, autoplay: true });
    expect(panelPermissionsFromFlags({ microphone: true, autoplay: false })).toBe("microphone");
  });
});

describe("TR-M6: the outcome-push note names the call log as titled", () => {
  // Since 24 Dec 2026 the call log is the last tab of the phone system, so the tab carries the name.
  it("says Recent call logs, matching the tab's name", () => {
    expect(readFileSync(path.join(dir, "..", "section-phone-system.tsx"), "utf8")).toContain('label: "Recent call logs"');
    expect(source("recent-calls.tsx")).not.toContain("<CardTitle>");
    expect(source("custom-request-editor.tsx")).toContain("Recent call logs");
    expect(source("custom-request-editor.tsx")).not.toMatch(/Recent calls/);
  });
});
