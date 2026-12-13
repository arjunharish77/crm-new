import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import {
  AGENT_PANEL_EMPTY_HEADERS,
  agentPanelEmptyHtml,
  agentPanelForUser,
  agentPanelFrameHeaders,
  agentPanelFrameHtml,
} from "@/lib/server/telephony-agent-panel";

// The wrapper document the dock embeds. It frames only the address saved for the signed-in
// user's workspace (or team); nothing from the query string is read. This path sets its own
// headers and is excluded from the app-wide header rules.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { view, panelUrl, permissions } = await agentPanelForUser(user);
    if (!view.enabled || !panelUrl) return new Response(agentPanelEmptyHtml(), { headers: AGENT_PANEL_EMPTY_HEADERS });
    return new Response(agentPanelFrameHtml(panelUrl, view.title, permissions), { headers: agentPanelFrameHeaders(new URL(panelUrl).origin, permissions) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return new Response(agentPanelEmptyHtml(), { headers: AGENT_PANEL_EMPTY_HEADERS });
    return serverError("Failed to load the phone panel", error);
  }
}
