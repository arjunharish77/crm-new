import type { FeedItem, FeedPage } from "@/types/record-feed";

/** A note's own data for its Edit, Delete and Pin buttons; only its author may edit or delete it. */
export type FeedNoteItem = FeedItem & { note?: { content: string; isPinned: boolean; canEdit: boolean } };

/** `pinned`: the record's pinned notes (newest first), only on an unfiltered first page. */
export type RecordFeedPage = FeedPage & { items: FeedNoteItem[]; pinned?: FeedNoteItem[] };
