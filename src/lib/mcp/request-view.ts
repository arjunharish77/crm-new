// An AI request as the person sees it before Confirm. Made on the server for that person, so it holds only
// what they may see in the CRM itself.

export type RequestRecord = {
  id: string;
  name: string;
  href: string | null;
  before?: string | null;
  after?: string | null;
  /** Why this one won't be done, or anything else to know about it. */
  note?: string | null;
  /** It changed after the AI prepared the request. */
  changed?: boolean;
};

export type RequestMessage = {
  channel: "EMAIL" | "WHATSAPP";
  to: string;
  from?: string | null;
  subject?: string | null;
  header?: string | null;
  body: string;
  footer?: string | null;
  buttons?: string[];
};

/** One message or call that waits, set off by an AI app's change. */
export type RequestContact = {
  /** "SMS", "WhatsApp template", "Call by the voice bot Asha". */
  what: string;
  to: string;
  /** Who would do it: "Automation: Welcome". */
  by: string;
  subject?: string | null;
  text?: string | null;
  /** Goes out instead when the first can't. */
  fallback?: { what: string; to: string; text: string | null } | null;
  /** What the same automation would send or call later, by the names of its steps. */
  then?: string[];
};

export type RequestView = {
  /** One line: "Change the owner of 3 leads". */
  summary: string;
  /** `live`: a number that moves by itself. A new value doesn't ask the person to look again. */
  facts: Array<{ label: string; value: string; live?: boolean }>;
  message?: RequestMessage | null;
  contacts?: RequestContact[];
  records: RequestRecord[];
  warnings: string[];
  /** It can't be confirmed, and why. */
  blocked: string | null;
  /** What the button says: "Send email". */
  confirmLabel: string;
};

export const REQUEST_STATES = ["WAITING", "RUNNING", "DONE", "FAILED", "REJECTED", "EXPIRED"] as const;
export type RequestState = (typeof REQUEST_STATES)[number];
export const REQUEST_STATE_LABELS: Record<RequestState, string> = {
  WAITING: "Waiting", RUNNING: "Being done", DONE: "Done", FAILED: "Not done", REJECTED: "Rejected", EXPIRED: "Expired",
};
/** The request the CRM itself makes when an AI app's change would send a message or start a call. No AI app can ask for it. */
export const HELD_CONTACT = "contact_after_ai_change";
export const HELD_CONTACT_TITLE = "Contact after an AI change";
export const REQUEST_HOURS = 24;
/** Waiting at once for one person's apps, or for one agent. */
export const MAX_WAITING_REQUESTS = 20;
