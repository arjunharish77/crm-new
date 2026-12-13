import type { ChangeActor } from "@/lib/change-source";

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
  action: "CREATE" | "UPDATE" | "DELETE" | "MERGE" | "UNMERGE";
  by: ChangeActor;
  reason: string | null;
  changes: FieldChange[];
};

// `actor`: the value is "who · when" ("Added", "Last modified"): shown as the actor (linked when
// possible) and the formatted time in `value`.
export type FeedField = { label: string; type: ChangeValueType; value: unknown; href?: string | null; actor?: ChangeActor | null };

export type FeedItem = {
  id: string;
  kind: "activity" | "note" | "deleted";
  entity: "ACTIVITY" | "NOTE";
  at: string;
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
};

export type FeedPage = { items: FeedItem[]; nextCursor: string | null };
export type HistoryPage = { items: ChangeEntry[]; nextCursor: string | null };
