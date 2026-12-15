// Communications P2 WP-N: client-safe constants of the email route (no Node imports), shared by the
// Super Admin console and src/lib/communication-routing/email-routing.ts.
export const EMAIL_ROUTING_STATES = ["LEGACY", "SES_CANARY", "SES", "BLOCKED"] as const;
export type EmailRoutingState = (typeof EMAIL_ROUTING_STATES)[number];

export const CANARY_SOURCES = [
  "MANUAL", "AI_ASSISTANT", "CASE_MACRO", "AUTOMATION", "CASE_AUTO_ACK", "CASE_AUTOMATION_RESPONSE",
  "CASE_SURVEY", "REPORT_SCHEDULE", "REPORT_EMAIL_DELIVERY", "OTHER",
] as const;
export type CanarySource = (typeof CANARY_SOURCES)[number];
