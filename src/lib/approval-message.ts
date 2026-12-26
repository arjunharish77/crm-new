/** A message that waits for approval, as its reader may see it. */
export type ApprovalMessage = {
  channel: string;
  to: string | null;
  subject: string | null;
  text: string | null;
  /** The name of the designed template it is sent with; such a message has no text of its own. */
  template: string | null;
  /** The text may show a field that is hidden from this person: they can't read or approve it. */
  leftOut: boolean;
};
