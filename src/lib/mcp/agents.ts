// Automated agents: what the server and the Agents tab share (docs/crm/modules/mcp.md, decision 7). Client-safe.

export type AgentRecords = "OWN" | "TEAM" | "ALL";

/** How long an agent works before someone has to renew it. */
export const AGENT_DAYS = 90;
/** How long the old key keeps working after a replacement, when the admin asks for that. */
export const AGENT_KEY_OVERLAP_HOURS = 24;
/** From when the end date is pointed out. */
export const AGENT_WARN_DAYS = 7;

export type AgentState = "WORKING" | "ENDING" | "OFF" | "ENDED" | "PERSON_GONE" | "TEMPLATE_GONE";

export const AGENT_STATE_WORDS: Record<AgentState, { label: string; tone: "success" | "warning" | "danger" | "neutral"; note: string | null }> = {
  WORKING: { label: "Working", tone: "success", note: null },
  ENDING: { label: "Ends soon", tone: "warning", note: "Renew it if it is still needed." },
  OFF: { label: "Off", tone: "neutral", note: "Its key is refused until you switch it on again." },
  ENDED: { label: "Ended", tone: "neutral", note: "Its end date has passed. Renew it to use it again." },
  PERSON_GONE: { label: "Stopped", tone: "danger", note: "The person who looks after it, or whose records it uses, is no longer active. Choose someone else." },
  TEMPLATE_GONE: { label: "Stopped", tone: "danger", note: "Its permission template was removed or switched off. Choose another, or none." },
};

export function agentState(agent: { isActive: boolean; expiresAt: string; responsibleOk: boolean; scopeOk: boolean; templateOk: boolean }, now = Date.now()): AgentState {
  if (!agent.isActive) return "OFF";
  if (!agent.responsibleOk || !agent.scopeOk) return "PERSON_GONE";
  if (!agent.templateOk) return "TEMPLATE_GONE";
  const left = new Date(agent.expiresAt).getTime() - now;
  if (left <= 0) return "ENDED";
  return left <= AGENT_WARN_DAYS * 86_400_000 ? "ENDING" : "WORKING";
}

/** "All records", "Records of Asha", "Records of Asha's team". */
export function agentRecordsWords(records: AgentRecords, whose: string | null) {
  if (records === "ALL") return "All records";
  return records === "TEAM" ? `Records of ${whose ?? "one person"}'s team` : `Records of ${whose ?? "one person"}`;
}
