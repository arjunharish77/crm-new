import type { LeadText, LeftOut } from "@/lib/record-input";

// What a lead that came by itself was sent with and couldn't keep (owner, 1 Jan 2027): a line on its timeline with
// exactly what was sent, and a sentence in the sender's answer without it. Nothing of the server is imported here.

/** How each line starts. lib/server/contact-text.ts finds the value by it, for people who may not see that field: change both the words and old lines stay readable to them. */
export const LEFT_OUT: Record<LeadText, string> = {
  email: "The email that was sent isn't a valid address: ",
  name: "The name that was sent is too long to keep whole. In full: ",
  company: "The company that was sent is too long to keep whole. In full: ",
  source: "The source that was sent is too long to keep whole. In full: ",
};
const MOST_KEPT = 2000;

/** One line for each, for the timeline. */
export const leftOutLines = (left: readonly LeftOut[] | undefined): string[] =>
  (left ?? []).map(({ field, sent }) => { const signs = [...sent]; return LEFT_OUT[field] + (signs.length > MOST_KEPT ? `${signs.slice(0, MOST_KEPT).join("")}…` : sent); });

export type LeftOutWarning = { field: LeadText; message: string };
/** For the sender's answer (`warnings`), without repeating the value. */
export const leftOutWarnings = (left: readonly LeftOut[] | undefined): LeftOutWarning[] =>
  (left ?? []).map(({ field }) => ({ field, message: `${field === "email" ? "The email isn't a valid address, so it was left out." : `The ${field} is too long, so it was shortened.`} What was sent is on the lead's timeline.` }));
