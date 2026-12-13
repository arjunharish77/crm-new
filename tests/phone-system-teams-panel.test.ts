import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentPanelPopupTab } from "@/app/dashboard/settings/integrations/phone-system/agent-panel-popup-tab";
import { TeamsTab } from "@/app/dashboard/settings/integrations/phone-system/teams-tab";
import {
  addTeamRow, agentPopupApiUrl, hasTeamErrors, panelErrors, panelPermissionFlags, panelPermissionsFromFlags, popupUrlError, removeTeamRow,
  teamRowErrors, teamTakenElsewhere, updateTeamRow, validateHttpsAddress, validatePanelSize, TEAM_NUMBER_DUPLICATE_MESSAGE, PANEL_SIZE_MESSAGE, HTTPS_REQUIRED_MESSAGE,
} from "@/app/dashboard/settings/integrations/phone-system/panel-teams-helpers";
import { draftFromServer, type TelephonyDraft } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import type { PhoneSystemTabProps } from "@/app/dashboard/settings/integrations/phone-system/tab-props";

const team = (teamId: string, callerId = "", inboundNumber = "", agentPanelUrl = "") => ({ teamId, callerId, inboundNumber, agentPanelUrl });
const props = (draft: TelephonyDraft): PhoneSystemTabProps => ({
  draft, onChange: () => {}, providerKind: draft.providerKind ?? "plivo", savedDraft: draft, hasUnsavedChanges: false, tenantId: "t",
  settings: { teams: [{ id: "t1", name: "Sales" }, { id: "t2", name: "Support" }], copyToClipboard: () => {} } as never,
});
const draftOf = (config: Record<string, unknown>) => draftFromServer({ config: { provider: "plivo", ...config } });

describe("panel validation", () => {
  it("requires https and keeps tokens out of the host", () => {
    expect(validateHttpsAddress("https://soft.example.com/a?ext={{agent.extension}}", { required: true })).toBeNull();
    expect(validateHttpsAddress("http://soft.example.com", { required: true })).toBe(HTTPS_REQUIRED_MESSAGE);
    expect(validateHttpsAddress("", { required: true })).toBe(HTTPS_REQUIRED_MESSAGE);
    expect(validateHttpsAddress("")).toBeNull();
    expect(validateHttpsAddress("https://{{agent.id}}.example.com")).toMatch(/host part/);
    expect(validateHttpsAddress("https://user@example.com/x")).toMatch(/host part/);
  });
  it("accepts sizes 240 to 1600 in whole pixels", () => {
    for (const ok of ["240", "1600", "420", ""]) expect(validatePanelSize(ok)).toBeNull();
    for (const bad of ["239", "1601", "4.5", "abc", "-300"]) expect(validatePanelSize(bad)).toBe(PANEL_SIZE_MESSAGE);
  });
  it("checks nothing while the panel is off", () => {
    expect(panelErrors({ agentPanelUrl: "http://x", agentPanelWidth: "5", agentPanelHeight: "5" }, false)).toEqual({ url: null, width: null, height: null });
    expect(panelErrors({ agentPanelUrl: "", agentPanelWidth: "420", agentPanelHeight: "9999" }, true)).toEqual({ url: HTTPS_REQUIRED_MESSAGE, width: null, height: PANEL_SIZE_MESSAGE });
  });
  it("round-trips the permission list", () => {
    expect(panelPermissionFlags("microphone; autoplay")).toEqual({ microphone: true, autoplay: true });
    expect(panelPermissionFlags("")).toEqual({ microphone: false, autoplay: false });
    expect(panelPermissionsFromFlags({ microphone: true, autoplay: true })).toBe("microphone; autoplay");
    expect(panelPermissionsFromFlags({ microphone: true, autoplay: false })).toBe("microphone");
    expect(panelPermissionsFromFlags({ microphone: false, autoplay: true })).toBe("autoplay");
    expect(panelPermissionsFromFlags({ microphone: false, autoplay: false })).toBe("");
  });
  it("checks the popup address only when the option is on", () => {
    expect(popupUrlError("http://x", false)).toBeNull();
    expect(popupUrlError("http://x", true)).toBe(HTTPS_REQUIRED_MESSAGE);
    expect(popupUrlError("https://crm.example.com/c?p={{phone}}", true)).toBeNull();
  });
  it("builds the caller lookup address", () => {
    expect(agentPopupApiUrl("https://crm.example.com/")).toBe("https://crm.example.com/api/integrations/telephony/agent-popup?phoneNumber={{phone}}");
  });
});

describe("team rows", () => {
  it("flags a number on two teams, across caller ID and incoming number, in any format", () => {
    const errors = teamRowErrors([team("t1", "+919876543210", "+919876543211"), team("t2", "98765 43211", "+919876543212")], "");
    expect(errors[0].inboundNumber).toBeNull();
    expect(errors[1].callerId).toBe(TEAM_NUMBER_DUPLICATE_MESSAGE);
    expect(hasTeamErrors(errors)).toBe(true);
  });
  it("lets one team use a single number for both fields", () => {
    expect(hasTeamErrors(teamRowErrors([team("t1", "+919876543210", "+919876543210")], ""))).toBe(false);
  });
  it("refuses a team incoming number equal to the workspace inbound number", () => {
    const errors = teamRowErrors([team("t1", "", "09876543210")], "+919876543210");
    expect(errors[0].inboundNumber).toBe(TEAM_NUMBER_DUPLICATE_MESSAGE);
    // The caller ID may equal the workspace inbound number: the server only rejects the incoming number.
    expect(teamRowErrors([team("t1", "+919876543210", "")], "+919876543210")[0].callerId).toBeNull();
  });
  it("flags a team named twice, a missing team and an http panel URL", () => {
    const errors = teamRowErrors([team("t1"), team("t1", "", "", "http://x.example.com"), team("")], "");
    expect(errors[1].team).toMatch(/already has a row/);
    expect(errors[1].panelUrl).toBe(HTTPS_REQUIRED_MESSAGE);
    expect(errors[2].team).toBe("Choose a team.");
    expect(teamRowErrors([team("gone")], "", ["t1"])[0].team).toMatch(/no longer exists/);
  });
  it("adds the first unused team and offers each team once", () => {
    const teams = [{ id: "t1" }, { id: "t2" }];
    const rows = addTeamRow([team("t1")], teams);
    expect(rows[1].teamId).toBe("t2");
    expect(teamTakenElsewhere(rows, 1)).toEqual(new Set(["t1"]));
    expect(addTeamRow(rows, teams)[2].teamId).toBe("");
    expect(updateTeamRow(rows, 0, { callerId: "+91" })[0].callerId).toBe("+91");
    expect(removeTeamRow(rows, 0).map((row) => row.teamId)).toEqual(["t2"]);
  });
});

describe("TeamsTab", () => {
  it("shows an explanation and no table while team numbers are off", () => {
    const out = renderToStaticMarkup(createElement(TeamsTab, props(draftOf({ enableTeamAssignment: false, teamTelephony: [team("t1")] }))));
    expect(out).toContain('data-slot="phone-tab-teams"');
    expect(out).toContain("Give teams their own numbers");
    expect(out).toContain("Off: every call uses the workspace");
    expect(out).not.toContain("<table");
  });
  it("renders labelled rows with the saved numbers and the Plivo note", () => {
    const out = renderToStaticMarkup(createElement(TeamsTab, props(draftOf({ enableTeamAssignment: true, teamTelephony: [team("t1", "+919876543210", "+919876543211")] }))));
    expect(out).toContain("<table");
    expect(out).toContain('aria-label="Caller ID, row 1"');
    expect(out).toContain('aria-label="Incoming number, row 1"');
    expect(out).toContain('value="+919876543211"');
    expect(out).toContain("same Plivo Application");
    expect(out).toContain("Add team");
  });
  it("shows the server's duplicate message inline", () => {
    const out = renderToStaticMarkup(createElement(TeamsTab, props(draftOf({ enableTeamAssignment: true, inboundNumber: "+919876543210", teamTelephony: [team("t1", "", "+919876543210")] }))));
    expect(out).toContain(TEAM_NUMBER_DUPLICATE_MESSAGE);
    expect(out).toContain('aria-invalid="true"');
  });
});

describe("AgentPanelPopupTab", () => {
  const render = (config: Record<string, unknown>) => renderToStaticMarkup(createElement(AgentPanelPopupTab, props(draftOf(config))));
  it("disables the popup URL until the external button is checked", () => {
    expect(render({ useExternalAgentPopupUrl: false })).toMatch(/<input[^>]*id="agent-popup-url"[^>]*disabled/);
    expect(render({ useExternalAgentPopupUrl: true })).not.toMatch(/<input[^>]*id="agent-popup-url"[^>]*disabled/);
  });
  it("renders the permissions as two labelled checkboxes", () => {
    const out = render({ agentPanelUrl: "https://soft.example.com/a", agentPanelPermissions: "microphone; autoplay" });
    expect(out).toContain('for="agent-panel-microphone"');
    expect(out).toContain('for="agent-panel-autoplay"');
    expect(out.match(/role="checkbox" aria-checked="true"/g)?.length).toBe(2);
    const micOnly = render({ agentPanelUrl: "https://soft.example.com/a", agentPanelPermissions: "microphone" });
    expect(micOnly).toMatch(/aria-checked="false"[^>]*id="agent-panel-autoplay"/);
    expect(micOnly).toMatch(/aria-checked="true"[^>]*id="agent-panel-microphone"/);
  });
  it("shows the panel fields with their server messages, and the lookup address", () => {
    const out = render({ agentPanelUrl: "http://soft.example.com", agentPanelWidth: "100" });
    expect(out).toContain(HTTPS_REQUIRED_MESSAGE);
    expect(out).toContain(PANEL_SIZE_MESSAGE);
    expect(out).toContain("/api/integrations/telephony/agent-popup?phoneNumber={{phone}}");
    expect(out).toContain("Show a popup for incoming calls");
  });
  it("hides the panel fields while the panel is off", () => {
    const out = render({ agentPanelUrl: "" });
    expect(out).not.toContain('id="agent-panel-url"');
    expect(out).toContain("agents see no Phone button");
  });
});
