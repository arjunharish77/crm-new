export type McpRefusal =
  | "SIGN_IN" | "STOPPED" | "MODULE_OFF" | "APP_NOT_ALLOWED" | "ACCESS_OFF" | "NOT_FOR_YOU" | "PASSWORD_CHANGE" | "NETWORK" | "RATE" | "DAILY_LIMIT" | "AGENT_KEY" | "AGENT_OFF";

// The only texts an AI app is given when it is turned away. They name no person, record or setting value.
const TEXT: Record<McpRefusal, { status: number; message: string }> = {
  SIGN_IN: { status: 401, message: "Sign in to the CRM again to keep using it here." },
  STOPPED: { status: 403, message: "AI apps are paused in the CRM for now." },
  MODULE_OFF: { status: 403, message: "AI apps aren't switched on for this workspace." },
  APP_NOT_ALLOWED: { status: 403, message: "This AI app isn't allowed in this workspace. Ask your workspace admin." },
  ACCESS_OFF: { status: 403, message: "AI app access is off for your account. Ask your workspace admin." },
  NOT_FOR_YOU: { status: 403, message: "This account can't be used with AI apps." },
  PASSWORD_CHANGE: { status: 403, message: "Change your password in the CRM first." },
  NETWORK: { status: 403, message: "Your workspace only allows approved networks, and this request didn't come from one." },
  RATE: { status: 429, message: "Too many requests. Wait a minute and try again." },
  AGENT_KEY: { status: 401, message: "This key doesn't work. Check it, or ask your workspace admin for a new one." },
  AGENT_OFF: { status: 403, message: "This agent is switched off or has ended. Ask your workspace admin." },
  DAILY_LIMIT: { status: 429, message: "Today's limit for AI apps is used up. It starts again tomorrow." },
};

export class McpRefusedError extends Error {
  readonly status: number;
  constructor(readonly reason: McpRefusal, readonly retryAfterSeconds?: number) {
    super(TEXT[reason].message);
    this.status = TEXT[reason].status;
  }
}
