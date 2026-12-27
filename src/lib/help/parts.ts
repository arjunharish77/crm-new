import { headingId, type HelpBlock } from "./parse";

// A help page in parts, one card each: see components/help/help-body.tsx.

export type HelpHeading = Extract<HelpBlock, { kind: "heading" }>;
export type HelpPart = { heading: HelpHeading | null; blocks: HelpBlock[]; questions: { heading: HelpHeading; answer: HelpBlock[] }[] };

export const isQuestions = (part: HelpPart) => /^common questions$/i.test(part.heading?.text ?? "");

/**
 * One part for each "##". What comes before the first one gets a title of its own when it holds more than a
 * few words, so every part can be named and linked to. Common questions are kept apart: they fold open.
 */
export function helpParts(blocks: HelpBlock[]): HelpPart[] {
  const parts: HelpPart[] = [];
  for (const block of blocks) {
    if (block.kind === "heading" && block.level === 2) { parts.push({ heading: block, blocks: [], questions: [] }); continue; }
    if (!parts.length) parts.push({ heading: null, blocks: [], questions: [] });
    const part = parts[parts.length - 1];
    if (isQuestions(part) && block.kind === "heading") part.questions.push({ heading: block, answer: [] });
    else if (part.questions.length) part.questions[part.questions.length - 1].answer.push(block);
    else part.blocks.push(block);
  }
  const [first] = parts;
  if (first && !first.heading && first.blocks.some((block) => block.kind !== "paragraph" && block.kind !== "callout")) {
    const has = (test: (block: HelpBlock) => boolean) => first.blocks.some(test);
    const text = has((block) => block.kind === "list" && block.ordered && !isPictureKey(first.blocks, block)) ? "How to do it" : has((block) => block.kind === "table") ? "At a glance" : "Overview";
    const taken = new Set(blocks.flatMap((block) => block.kind === "heading" ? [block.id] : []));
    let id = headingId(text);
    for (let n = 2; taken.has(id); n += 1) id = `${headingId(text)}-${n}`;
    first.heading = { kind: "heading", level: 2, text, id };
  }
  return parts;
}

/**
 * A numbered list that says what each number on the picture above it is: a key to the picture, not steps.
 * Only paragraphs may stand between the two.
 */
export function isPictureKey(blocks: HelpBlock[], list: HelpBlock) {
  if (list.kind !== "list" || !list.ordered) return false;
  const before = blocks.slice(0, blocks.indexOf(list)).findLast((block) => block.kind !== "paragraph");
  return before?.kind === "image" && before.shot?.marks === list.items.length;
}

/** The titles for "On this page". */
export const helpPartTitles = (blocks: HelpBlock[]) => helpParts(blocks).flatMap(({ heading }) => heading ? [{ id: heading.id, text: heading.text }] : []);
