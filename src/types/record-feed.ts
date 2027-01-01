import type { ChangeActor } from "@/lib/change-source";
import type { ChatMessage } from "@/lib/whatsapp/chat-types";

// Shared by the record feed / history APIs and their components.
// Values arrive resolved (names, option labels, formatted phones) and typed; the browser formats
// dates, money, booleans and lists with the workspace settings (src/lib/display/change-value.ts).
export type ChangeValueType = "TEXT" | "LONG_TEXT" | "NUMBER" | "MONEY" | "PERCENT" | "DATE" | "DATETIME" | "BOOLEAN" | "LIST" | "DURATION";

export type FieldChange = {
  field: string;
  label: string;
  type: ChangeValueType;
  before?: unknown;
  // Old rows (imports, early automation rows) stored only the new value.
  beforeUnknown?: boolean;
  after: unknown;
};

export type ChangeEntry = {
  id: string;
  at: string;
  action: "CREATE" | "UPDATE" | "DELETE" | "MERGE" | "UNMERGE" | "RESTORE";
  by: ChangeActor;
  reason: string | null;
  changes: FieldChange[];
};

// `actor`: the value is "who · when" ("Added", "Last modified"): shown as the actor (linked when
// possible) and the formatted time in `value`.
export type FeedField = { label: string; type: ChangeValueType; value: unknown; href?: string | null; actor?: ChangeActor | null };

// Communications P2 WP-L: a client-domain email's timeline on its activity card. `ref` opens the
// sandboxed history modal (GET /api/communications/messages/{ref}/history); `events` is the nested
// history (oldest first); `latest` is "Latest activity: <label> at <time>".
export type FeedMessageEvent = { id: string; source: "LIFECYCLE" | "PROVIDER"; type: string; label: string; at: string; reason: string | null; simulator: boolean };
export type FeedMessage = {
  ref: string;
  latest: { type: string; label: string; at: string } | null;
  events: FeedMessageEvent[];
  hasContent: boolean;
};

// A WhatsApp message's own entry (owner, 25 Dec 2026): the message as the chat shows it, for "View message".
// Absent for someone who may not read chats.
export type FeedWhatsApp = { chatId: string; message: ChatMessage };

// A lead or opportunity that was pushed into the CRM: each value that came along and what became of it.
export type FeedCaptureField = { label: string; type: ChangeValueType; value: unknown; outcome: string };

export type FeedItem = {
  id: string;
  kind: "activity" | "note" | "deleted" | "ticket" | "held";
  entity: "ACTIVITY" | "NOTE" | "TICKET" | "HELD";
  // The item's own time (an email's original send time, never moved).
  at: string;
  // Where the item sorts when a later event moved it (P2 WP-L activitySortAt); absent = `at`.
  sortAt?: string;
  message?: FeedMessage;
  whatsapp?: FeedWhatsApp;
  // An answered call whose recording can be played: the speaker button on its card.
  recording?: { callId: string; incoming: boolean };
  capture?: FeedCaptureField[];
  icon: string | null;
  color: string | null;
  title: string;
  outcome: { label: string; tone: string } | null;
  excerpt: string | null;
  addedBy: ChangeActor;
  // Everything not already on the summary line (requirement 3), in display order.
  details: FeedField[];
  links: Array<{ label: string; href: string | null }>; // null: a linked record the viewer can't open
  lastModified: { by: ChangeActor; at: string } | null;
  history: ChangeEntry[];
  // An activity a person logged by hand: what the edit form starts from. Calls, messages and
  // dispositions have none.
  edit?: { typeId: string; leadId: string | null; opportunityId: string | null; outcome: string | null; notes: string | null; dueAt: string | null; customFields: Record<string, unknown> };
};

// `realtime.ref`: this record's opaque ref for record-scoped invalidations over the notification stream.
export type FeedPage = { items: FeedItem[]; nextCursor: string | null; realtime?: { ref: string } };
export type HistoryPage = { items: ChangeEntry[]; nextCursor: string | null };
