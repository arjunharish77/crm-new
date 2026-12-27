import Link from "next/link";
import { ChevronRight, CircleHelp, ClipboardCheck, FileText, Info, Lightbulb, Link2, ListOrdered, PanelsTopLeft, ShieldCheck, Table2, TriangleAlert, type LucideIcon } from "lucide-react";
import type { HelpBlock, HelpInline } from "@/lib/help/parse";
import { helpParts, isPictureKey, isQuestions, type HelpHeading, type HelpPart } from "@/lib/help/parts";
import { cn } from "@/lib/utils";
import { HelpPicture } from "./help-picture";

// Draws a help page, on the page itself and in the CRM's help panel. Each "##" part is a card of its own
// with a mark for what it holds (steps, questions, a table), and pictures are numbered down the page.
// `data-copy-link` marks what use-copy-link.ts copies the address of; without scripts those are ordinary links.

function Inline({ parts }: { parts: HelpInline[] }) {
  return parts.map((part, index) => {
    if (part.kind === "bold") return <strong key={index} className="font-semibold">{part.text}</strong>;
    if (part.kind === "code") return <code key={index} className="rounded border bg-muted px-1 py-0.5 text-[0.9em] break-words">{part.text}</code>;
    if (part.kind === "link") {
      const outside = /^https:\/\//.test(part.to);
      const look = "text-primary underline underline-offset-4 hover:no-underline";
      return outside
        ? <a key={index} href={part.to} target="_blank" rel="noopener noreferrer" className={look}>{part.text}<span className="sr-only"> (opens in a new tab)</span></a>
        : <Link key={index} href={`/help/${part.to}`} prefetch={false} className={look}>{part.text}</Link>;
    }
    return part.text;
  });
}

const TONES = {
  tip: { icon: Lightbulb, label: "Tip", look: "border-primary/30 bg-primary/5", mark: "text-primary" },
  note: { icon: Info, label: "Note", look: "bg-muted", mark: "text-muted-foreground" },
  important: { icon: TriangleAlert, label: "Important", look: "border-transparent bg-status-warning text-status-warning-foreground", mark: "" },
};

/** The mark and the count beside a part's title, so its kind is clear before it is read. */
function partKind(part: HelpPart): { icon: LucideIcon; count?: string } {
  if (isQuestions(part)) return { icon: CircleHelp, count: part.questions.length > 1 ? `${part.questions.length} questions` : undefined };
  const steps = part.blocks.filter((block) => block.kind === "list" && block.ordered && !isPictureKey(part.blocks, block));
  if (steps.length) {
    const [first] = steps;
    return { icon: ListOrdered, count: steps.length === 1 && first.kind === "list" && first.items.length > 1 ? `${first.items.length} steps` : undefined };
  }
  if (part.blocks.some((block) => isPictureKey(part.blocks, block))) return { icon: PanelsTopLeft };
  if (/^before you/i.test(part.heading?.text ?? "")) return { icon: ClipboardCheck };
  if (/admins?\b/i.test(part.heading?.text ?? "")) return { icon: ShieldCheck };
  return { icon: part.blocks.some((block) => block.kind === "table") ? Table2 : FileText };
}

/** The address of every numbered list's steps ("add-one-lead-step", then "add-one-lead-step-2-1" for a second list). */
function stepNames(parts: HelpPart[]) {
  const names = new Map<HelpBlock, string>();
  const used = new Set<string>();
  for (const part of parts) for (const block of part.blocks) {
    if (block.kind !== "list" || !block.ordered) continue;
    const name = part.heading ? `${part.heading.id}-step` : "step";
    let unique = name;
    for (let n = 2; used.has(unique); n += 1) unique = `${name}-${n}`;
    used.add(unique);
    names.set(block, unique);
  }
  return names;
}

function pictureNumbers(blocks: HelpBlock[], numbers = new Map<HelpBlock, number>()) {
  for (const block of blocks) {
    if (block.kind === "image") numbers.set(block, numbers.size + 1);
    else if (block.kind === "list") for (const item of block.items) pictureNumbers(item, numbers);
  }
  return numbers;
}

type Names = { steps: Map<HelpBlock, string>; pictures: Map<HelpBlock, number>; keys: Set<HelpBlock> };

export function HelpBody({ blocks }: { blocks: HelpBlock[] }) {
  const parts = helpParts(blocks);
  const names: Names = { steps: stepNames(parts), pictures: pictureNumbers(blocks), keys: new Set(parts.flatMap((part) => part.blocks.filter((block) => isPictureKey(part.blocks, block)))) };
  return (
    <div className="@container space-y-4 text-[15px] leading-6">
      {parts.map((part, index) => {
        const inside = part.blocks.map((block, at) => <Block key={at} block={block} names={names} />);
        if (!part.heading) return <div key={index} className="space-y-3">{inside}</div>;
        const { icon: Icon, count } = partKind(part);
        return (
          <section key={index} aria-labelledby={part.heading.id} className="rounded-xl border bg-card">
            <div className="flex items-center gap-2.5 border-b px-3 py-2.5 @lg:px-5">
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon className="size-4" /></span>
              <h2 id={part.heading.id} className="group/heading min-w-0 flex-1 scroll-mt-20 text-base font-semibold leading-6">{part.heading.text}<CopyMark heading={part.heading} /></h2>
              {count ? <span className="shrink-0 text-xs text-muted-foreground">{count}</span> : null}
            </div>
            {inside.length ? <div className="space-y-4 p-3 @lg:p-5">{inside}</div> : null}
            {part.questions.length ? (
              <div className={cn("divide-y", inside.length > 0 && "border-t")}>
                {part.questions.map((question) => (
                  <details key={question.heading.id} className="group">
                    <summary className="flex cursor-pointer list-none items-center gap-2.5 px-3 py-2.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @lg:px-5 [&::-webkit-details-marker]:hidden">
                      <h3 id={question.heading.id} className="min-w-0 flex-1 scroll-mt-20 text-[15px] font-medium leading-6">{question.heading.text}</h3>
                      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" />
                    </summary>
                    <div className="space-y-3 px-3 pb-4 pt-0.5 @lg:px-5">{question.answer.map((block, at) => <Block key={at} block={block} names={names} />)}</div>
                  </details>
                ))}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

const CopyMark = ({ heading }: { heading: HelpHeading }) => (
  <a href={`#${heading.id}`} data-copy-link={heading.id} aria-label={`Copy a link to “${heading.text}”`} title="Copy a link to this part" className="-mr-8 ml-1.5 inline-flex size-6 items-center justify-center rounded-md align-middle text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/heading:opacity-100 print:hidden"><Link2 aria-hidden className="size-4" /></a>
);

function Block({ block, names }: { block: HelpBlock; names: Names }) {
  switch (block.kind) {
    case "heading":
      return <h3 id={block.id} className="group/heading scroll-mt-20 text-[15px] font-semibold leading-6 not-first:border-t not-first:pt-4">{block.text}<CopyMark heading={block} /></h3>;
    case "paragraph":
      return <p><Inline parts={block.text} /></p>;
    case "list": {
      if (!block.ordered) return <ul className="list-disc space-y-1.5 pl-5 marker:text-muted-foreground">{block.items.map((item, index) => <li key={index} className="space-y-2">{item.map((inner, at) => <Block key={at} block={inner} names={names} />)}</li>)}</ul>;
      const steps = names.steps.get(block);
      // The key to a picture has the red numbers of the picture (scripts/help/shots.cjs), in no order to follow.
      const key = names.keys.has(block);
      const number = cn("absolute left-0 top-0 flex size-6 items-center justify-center rounded-full text-xs font-semibold", key ? "bg-[#e11d48] text-white" : "bg-primary/10 text-primary");
      return (
        <ol className="list-none">
          {block.items.map((item, index) => {
            const id = steps ? `${steps}-${index + 1}` : undefined;
            return (
              // The line joins a step to the next one, past any picture between them.
              <li key={index} id={id} className={cn("relative scroll-mt-20 space-y-3 rounded-lg pl-9 last:pb-0 target:bg-primary/5", key ? "pb-3" : "pb-4 before:absolute before:bottom-0 before:left-3 before:top-8 before:w-px before:bg-border last:before:hidden")}>
                {id && !key
                  ? <a href={`#${id}`} data-copy-link={id} title="Copy a link to this step" aria-label={`Step ${index + 1}. Copy a link to this step`} className={cn(number, "hover:bg-primary hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}>{index + 1}</a>
                  : <span aria-hidden className={number}>{index + 1}</span>}
                {item.map((inner, at) => <Block key={at} block={inner} names={names} />)}
              </li>
            );
          })}
        </ol>
      );
    }
    case "callout": {
      const { icon: Icon, label, look, mark } = TONES[block.tone];
      return (
        <div className={cn("flex gap-2.5 rounded-lg border px-3 py-2.5 text-sm leading-6", look)}>
          <Icon aria-hidden className={cn("mt-1 size-4 shrink-0", mark)} />
          <p className="min-w-0"><strong className="font-semibold">{label}: </strong><Inline parts={block.text} /></p>
        </div>
      );
    }
    case "code":
      return <pre tabIndex={0} role="region" aria-label="Example" className="overflow-x-auto rounded-lg border bg-muted px-3 py-2.5 text-[13px] leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring print:whitespace-pre-wrap"><code>{block.text}</code></pre>;
    case "table":
      return (
        <div className="overflow-x-auto rounded-lg border" tabIndex={0} role="region" aria-label="Table">
          <table className="w-full text-left text-sm leading-6">
            <thead className="border-b bg-muted"><tr>{block.head.map((cell, index) => <th key={index} scope="col" className="px-3 py-2 font-semibold"><Inline parts={cell} /></th>)}</tr></thead>
            <tbody className="divide-y">{block.rows.map((row, at) => <tr key={at}>{row.map((cell, index) => <td key={index} className="min-w-32 px-3 py-2 align-top"><Inline parts={cell} /></td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    case "image":
      if (!block.shot) throw new Error(`Help picture "${block.id}" is missing: run the screenshots (docs/crm/modules/help-centre.md)`);
      return <HelpPicture {...block.shot} alt={block.alt} number={names.pictures.size > 1 ? names.pictures.get(block) : undefined} />;
  }
}
