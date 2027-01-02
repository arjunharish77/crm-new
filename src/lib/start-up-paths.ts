// What every page of the CRM asks for when it opens (FE-03, audit of January 2027). One request, /start-up, brings
// them all with who is signed in (lib/start-up.ts); the parts find them through handed-answers.ts and go on asking for
// their own address when they refresh. The unread WhatsApp count isn't among them: it can take half a second.
export const START_UP_PATHS = {
  communications: "/communications/entitlements",
  help: "/public/help",
  availability: "/agent-availability/me",
  agentPanel: "/integrations/telephony/agent-panel",
  branding: "/branding",
  general: "/settings/general",
  personal: "/settings/personalization",
  tickets: "/internal-tickets/summary",
  aiRequests: "/ai-requests/count",
} as const;
