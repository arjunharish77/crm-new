// Pure checks and row edits for the Agent panel & popup and Teams tabs. They mirror the server's
// save rules (telephony-settings.ts) so the screen says the same thing Save would, only sooner.
import type { TeamTelephony } from "@/lib/telephony-config";

export const HTTPS_REQUIRED_MESSAGE = "Web addresses must start with https://.";
export const PANEL_SIZE_MESSAGE = "Panel width and height must be whole pixels from 240 to 1600.";
export const TEAM_NUMBER_DUPLICATE_MESSAGE = "Each team needs its own numbers; the same number is on two teams.";
export const PANEL_HOST_TOKEN_MESSAGE = "The host part of the address can't contain {{tokens}} or a login. Put them after the host.";
export const TEAM_UNKNOWN_MESSAGE = "A team row names a team that no longer exists.";

const TOKEN = /\{\{[^{}]*\}\}|@[A-Za-z][A-Za-z0-9]*/g;
export const PANEL_MIN = 240;
export const PANEL_MAX = 1600;

// Null when fine. An empty address is fine unless `required`.
export function validateHttpsAddress(raw: string, opts: { required?: boolean; hostTokensAllowed?: boolean } = {}): string | null {
  const value = raw.trim();
  if (!value) return opts.required ? HTTPS_REQUIRED_MESSAGE : null;
  let url: URL;
  try { url = new URL(value.replace(TOKEN, "x")); } catch { return HTTPS_REQUIRED_MESSAGE; }
  if (url.protocol !== "https:") return HTTPS_REQUIRED_MESSAGE;
  if (!opts.hostTokensAllowed) {
    const authority = value.match(/^https:\/\/([^/?#]*)/i)?.[1] ?? "";
    if (authority.includes("{") || authority.includes("}") || authority.includes("@")) return PANEL_HOST_TOKEN_MESSAGE;
  }
  return null;
}

export function validatePanelSize(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const size = Number(text);
  return /^\d+$/.test(text) && size >= PANEL_MIN && size <= PANEL_MAX ? null : PANEL_SIZE_MESSAGE;
}

export type PanelFields = { agentPanelUrl: string; agentPanelWidth: string; agentPanelHeight: string };
export type PanelErrors = { url: string | null; width: string | null; height: string | null };

// When the panel is on it needs an address; when it is off nothing is checked.
export function panelErrors(draft: PanelFields, enabled: boolean): PanelErrors {
  if (!enabled) return { url: null, width: null, height: null };
  return { url: validateHttpsAddress(draft.agentPanelUrl, { required: true }), width: validatePanelSize(draft.agentPanelWidth), height: validatePanelSize(draft.agentPanelHeight) };
}

// Permissions are saved as a list the server reads: "microphone; autoplay", one of them, or "".
// The tab edits them as two flags.
export function panelPermissionFlags(permissions: string): { microphone: boolean; autoplay: boolean } {
  const words = permissions.split(/[;,\s]+/).map((word) => word.trim().toLowerCase());
  return { microphone: words.includes("microphone"), autoplay: words.includes("autoplay") };
}

export function panelPermissionsFromFlags(flags: { microphone: boolean; autoplay: boolean }): string {
  return [flags.microphone ? "microphone" : "", flags.autoplay ? "autoplay" : ""].filter(Boolean).join("; ");
}

// The popup's external address; only checked once the option is on.
export function popupUrlError(url: string, useExternal: boolean): string | null {
  return useExternal ? validateHttpsAddress(url, { hostTokensAllowed: true }) : null;
}

// The last ten digits, so +91 98765 43210, 09876543210 and 9876543210 count as one number.
export const numberKey = (value: string) => value.replace(/\D/g, "").slice(-10);

export type TeamRowErrors = { team: string | null; callerId: string | null; inboundNumber: string | null; panelUrl: string | null };
const NONE: TeamRowErrors = { team: null, callerId: null, inboundNumber: null, panelUrl: null };

// Same rules as the server: a team is named once, no number is on two teams, and a team's incoming
// number is never the workspace's own inbound number. A team may use one number for both fields.
export function teamRowErrors(rows: TeamTelephony[], workspaceInboundNumber: string, knownTeamIds?: string[]): TeamRowErrors[] {
  const owners = new Map<string, number>();
  const firstTeam = new Map<string, number>();
  const workspaceKey = numberKey(workspaceInboundNumber);
  return rows.map((row, index) => {
    const errors: TeamRowErrors = { ...NONE };
    if (!row.teamId) errors.team = "Choose a team.";
    else if (knownTeamIds && !knownTeamIds.includes(row.teamId)) errors.team = TEAM_UNKNOWN_MESSAGE;
    else if (firstTeam.has(row.teamId)) errors.team = "This team already has a row.";
    else firstTeam.set(row.teamId, index);
    const checkNumber = (field: "callerId" | "inboundNumber") => {
      const key = numberKey(row[field]);
      if (!key) return;
      const owner = owners.get(key);
      if (owner !== undefined && owner !== index && !errors[field]) errors[field] = TEAM_NUMBER_DUPLICATE_MESSAGE;
      else if (owner === undefined) owners.set(key, index);
    };
    checkNumber("callerId");
    checkNumber("inboundNumber");
    const incoming = numberKey(row.inboundNumber);
    if (incoming && workspaceKey && incoming === workspaceKey) errors.inboundNumber = TEAM_NUMBER_DUPLICATE_MESSAGE;
    errors.panelUrl = validateHttpsAddress(row.agentPanelUrl);
    return errors;
  });
}

export const hasTeamErrors = (errors: TeamRowErrors[]) => errors.some((row) => Object.values(row).some(Boolean));

export function addTeamRow(rows: TeamTelephony[], teams: Array<{ id: string }>): TeamTelephony[] {
  const used = new Set(rows.map((row) => row.teamId));
  const next = teams.find((team) => !used.has(team.id));
  return [...rows, { teamId: next?.id ?? "", callerId: "", inboundNumber: "", agentPanelUrl: "" }];
}

export const updateTeamRow = (rows: TeamTelephony[], index: number, patch: Partial<TeamTelephony>): TeamTelephony[] => rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
export const removeTeamRow = (rows: TeamTelephony[], index: number): TeamTelephony[] => rows.filter((_, i) => i !== index);

// A team can be picked in a row unless another row already uses it.
export const teamTakenElsewhere = (rows: TeamTelephony[], index: number): Set<string> =>
  new Set(rows.filter((_, i) => i !== index).map((row) => row.teamId).filter(Boolean));

export const AGENT_POPUP_API_PATH = "/api/integrations/telephony/agent-popup";
export const agentPopupApiUrl = (origin: string) => `${origin.replace(/\/+$/, "")}${AGENT_POPUP_API_PATH}?phoneNumber={{phone}}`;
