"use client";

import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

type Part = { id: string; text: string };

/** The part being read: the last one whose title has passed under the bar at the top. */
function usePartInView(parts: Part[]) {
  const [current, setCurrent] = useState<string | undefined>(parts[0]?.id);
  useEffect(() => {
    let frame = 0;
    const look = () => {
      frame = 0;
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4 && window.scrollY > 0;
      const passed = parts.filter(({ id }) => (document.getElementById(id)?.getBoundingClientRect().top ?? Infinity) < 120);
      setCurrent((atEnd ? parts.at(-1) : passed.at(-1) ?? parts[0])?.id);
    };
    const onScroll = () => { frame ||= requestAnimationFrame(look); };
    look();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("scroll", onScroll); window.removeEventListener("resize", onScroll); };
  }, [parts]);
  return current;
}

/** Beside the page on a wide window: always in sight, with the part being read marked. */
export function HelpOnThisPage({ parts }: { parts: Part[] }) {
  const current = usePartInView(parts);
  return (
    <nav aria-label="On this page" className="sticky top-20 hidden max-h-[calc(100vh-6rem)] w-52 shrink-0 self-start overflow-y-auto xl:block print:hidden">
      <p className="mb-2 text-xs font-semibold text-muted-foreground">On this page</p>
      <ul className="border-l">
        {parts.map((part) => <li key={part.id}><a href={`#${part.id}`} aria-current={part.id === current ? "location" : undefined} className={cn("-ml-px block border-l-2 py-1 pl-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", part.id === current ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>{part.text}</a></li>)}
      </ul>
    </nav>
  );
}

/** The same list on a narrower window: folded, above the first part. */
export function HelpOnThisPageFolded({ parts }: { parts: Part[] }) {
  return (
    <details className="group rounded-xl border bg-card xl:hidden print:hidden">
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-xl px-3 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span className="flex-1">On this page</span><span className="text-xs font-normal text-muted-foreground">{parts.length} parts</span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" />
      </summary>
      <ul className="border-t p-1.5">{parts.map((part) => <li key={part.id}><a href={`#${part.id}`} className="flex min-h-10 items-center rounded-md px-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground md:min-h-8">{part.text}</a></li>)}</ul>
    </details>
  );
}
