// Prompts a workspace writes itself: what the server and the Prompts tab share (docs/crm/modules/mcp.md).
// Client-safe.

export const MAX_PROMPTS = 50;
export const MAX_PROMPT_BLANKS = 5;
export const PROMPT_LENGTH = { name: 40, title: 80, description: 300, text: 8000, blank: 200 } as const;

export type PromptBlank = { name: string; description: string; required: boolean };
export type WorkspacePrompt = {
  id: string; name: string; title: string; description: string; text: string; inputs: PromptBlank[]; isActive: boolean;
  updatedAt: string; updatedBy: string | null;
};

export const PROMPT_NAME = /^[a-z][a-z0-9_]{2,39}$/;
const BLANK = /\{\{([a-z][a-z0-9_]{0,29})\}\}/g;

/** The blanks written in a text, in order: "Prepare a call with {{lead}}" has one, "lead". */
export function blanksIn(text: string): string[] {
  return [...new Set([...text.matchAll(BLANK)].map((match) => match[1]!))];
}

/** Double brackets that aren't a blank, such as "{{Lead name}}": the person would see them as they are. */
export const hasBrokenBlank = (text: string) => /\{\{|\}\}/.test(text.replace(BLANK, ""));

/**
 * The text with its blanks filled in. One pass over the admin's own text: brackets inside what the person
 * typed stay plain text and are never filled in a second time.
 */
export function fillPrompt(text: string, given: Record<string, string>) {
  return text.replace(BLANK, (_blank, name: string) => (Object.hasOwn(given, name) && given[name]) || "(not given)");
}

/** "Call list for Monday" -> "call_list_for_monday": a first idea for the name. */
export function promptNameFrom(title: string) {
  const name = title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[_0-9]+/, "").slice(0, PROMPT_LENGTH.name).replace(/_+$/, "");
  return PROMPT_NAME.test(name) ? name : "";
}

// Typed text without characters nobody sees: an admin reads the whole of what they save, and a row of them can
// carry a hidden message. (One joiner between two visible characters stays: Indian scripts and some emoji need it.)
const UNSEEN = /(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}\p{Variation_Selector}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const LOOSE_JOINER = /(?<![^\s\u200c\u200d])[\u200c\u200d]+|[\u200c\u200d]+(?!\S)|[\u200c\u200d]{2,}/gu;
export const visibleText = (value: string) => value.replace(/\r\n?/g, "\n").replace(UNSEEN, "").replace(LOOSE_JOINER, "").trim();
