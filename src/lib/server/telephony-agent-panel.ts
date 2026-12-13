import { escapeToken, renderTokens } from "@/lib/phone-token-names";
import { assertSafeOutboundUrl } from "@/lib/server/outbound-request-guard";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { phoneTokenSet } from "@/lib/server/phone-tokens";
import { resolveAgentForUser } from "@/lib/server/telephony-agents";
import { teamForUser } from "@/lib/server/telephony-routing";
import { getTelephonySettingsForTenant } from "@/lib/server/telephony-settings";
import type { TenantUser } from "@/lib/server/crm";

export const AGENT_PANEL_FRAME_PATH = "/api/integrations/telephony/agent-panel/frame";
export type AgentPanelPermission = "microphone" | "autoplay";
export type AgentPanelView =
  | { enabled: false }
  | { enabled: true; title: string; width: number; height: number; frameUrl: typeof AGENT_PANEL_FRAME_PATH };

const PERMISSIONS: AgentPanelPermission[] = ["microphone", "autoplay"];
const DEFAULT_WIDTH = 420;
const DEFAULT_HEIGHT = 620;

const disabled = () => ({ view: { enabled: false } as AgentPanelView, panelUrl: null, permissions: [] as AgentPanelPermission[] });

// Old settings stored this as text ("microphone; autoplay"); newer ones may store a list.
function readPermissions(raw: unknown): AgentPanelPermission[] {
  if (raw === undefined || raw === null) return [...PERMISSIONS];
  const items = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[;,\s]+/);
  return PERMISSIONS.filter((permission) => items.some((item) => item.trim().toLowerCase() === permission));
}

function readSize(raw: unknown, fallback: number) {
  const size = Number(String(raw ?? "").trim());
  return Number.isInteger(size) && size >= 240 && size <= 1600 ? size : fallback;
}

// The panel address for a user: their team's override, else the workspace's, with the agent's
// values filled in (URL-escaped). Null unless it is a public https address. Tokens may only
// appear after the host, so a value can never change which server is framed.
async function renderPanelUrl(user: TenantUser, config: Record<string, unknown>, template: string): Promise<string | null> {
  const authority = template.match(/^https:\/\/([^/?#]*)/i)?.[1];
  if (authority === undefined || !authority || authority.includes("{") || authority.includes("}") || authority.includes("@")) return null;
  const phone = await getTenantPhoneSettings(user.tenantId!);
  const agent = await resolveAgentForUser(user.tenantId!, config, user.id);
  const tokens: Record<string, string> = {
    ...phoneTokenSet("agent.phone", agent.phone, { country: phone.defaultPhoneCountry, defaultFormat: phone.phoneDisplayFormat }),
    "agent.id": agent.agentId, "agent.extension": agent.agentId, "agent.name": agent.name || String(user.name ?? ""), "agent.email": agent.email || String(user.email ?? ""),
  };
  // A token with no value becomes empty rather than leaving {{…}} in the address.
  const rendered = renderTokens(template, tokens, { escape: "url" }).replace(/\{\{[^{}]*\}\}/g, "");
  try {
    const url = new URL(rendered);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    await assertSafeOutboundUrl(url.toString());
    return url.toString();
  } catch {
    return null;
  }
}

export async function agentPanelForUser(user: TenantUser): Promise<{ view: AgentPanelView; panelUrl: string | null; permissions: AgentPanelPermission[] }> {
  if (!user.tenantId) return disabled();
  const settings = await getTelephonySettingsForTenant(user);
  const config = (settings?.config ?? {}) as Record<string, unknown>;
  // agentPanelEnabled is sent only through the API (the screen saves "off" as an empty address);
  // false turns every panel off, team panels included.
  if (config.agentPanelEnabled !== undefined && config.agentPanelEnabled !== true) return disabled();
  const workspaceUrl = String(config.agentPanelUrl ?? "").trim();
  // Otherwise the panel is on when there is an address: the user's team's, else the workspace's.
  // A team's address works on its own, with no workspace address saved.
  const team = await teamForUser(user.tenantId, config, user.id);
  const template = (team?.agentPanelUrl || workspaceUrl).trim();
  if (!template) return disabled();
  const panelUrl = await renderPanelUrl(user, config, template);
  if (!panelUrl) return disabled();
  const title = String(config.agentPanelTitle ?? "").trim().slice(0, 60) || "Phone";
  return {
    view: { enabled: true, title, width: readSize(config.agentPanelWidth, DEFAULT_WIDTH), height: readSize(config.agentPanelHeight, DEFAULT_HEIGHT), frameUrl: AGENT_PANEL_FRAME_PATH },
    panelUrl,
    permissions: readPermissions(config.agentPanelPermissions),
  };
}

// The wrapper document's headers. The origin is re-parsed so it can never carry a path, quote or
// space into the policy.
export function agentPanelFrameHeaders(panelOrigin: string, permissions: AgentPanelPermission[]): Record<string, string> {
  const origin = new URL(panelOrigin).origin;
  const allow = (feature: AgentPanelPermission) => (permissions.includes(feature) ? `${feature}=(self "${origin}")` : `${feature}=()`);
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${origin}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
    "Permissions-Policy": `${allow("microphone")}, ${allow("autoplay")}, camera=(), geolocation=()`,
    "X-Frame-Options": "SAMEORIGIN",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
}

const FRAME_STYLE = "html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}";

export function agentPanelFrameHtml(panelUrl: string, title: string, permissions: AgentPanelPermission[]): string {
  const safeTitle = escapeToken(title, "html");
  const allow = PERMISSIONS.filter((permission) => permissions.includes(permission)).join("; ");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><style>${FRAME_STYLE}</style></head><body><iframe src="${escapeToken(panelUrl, "html")}" title="${safeTitle}"${allow ? ` allow="${allow}"` : ""} sandbox="allow-scripts allow-same-origin allow-forms allow-popups" referrerpolicy="no-referrer"></iframe></body></html>`;
}

// What the frame route sends when no panel is set up: nothing may load inside it.
export const AGENT_PANEL_EMPTY_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

export function agentPanelEmptyHtml(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phone</title><style>body{margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;font:14px system-ui,sans-serif;color:#555;text-align:center;padding:16px}</style></head><body><p>Phone panel isn't set up. Ask an admin to add its address in Settings.</p></body></html>`;
}
