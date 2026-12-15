"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import { communicationsSectionFor, type CommunicationsSection } from "@/lib/communications-navigation";

// Communications P3 WP-3O: the section's own links (a navigation landmark of links, not a tablist: each
// is a page). The current page carries aria-current="page". Journeys stay under Marketing (P3-Q17), so
// the last item points there.
export function CommunicationsNav({ sections, pathname, showJourneysLink }: { sections: CommunicationsSection[]; pathname: string; showJourneysLink?: boolean }) {
  const current = communicationsSectionFor(pathname);
  if (!sections.length) return null;
  return (
    <nav aria-label="Communications" className="mb-4 min-w-0">
      <ul className="-mb-px flex min-w-0 gap-1 overflow-x-auto border-b [scrollbar-width:none]">
        {sections.map((section) => {
          const active = current?.key === section.key;
          return (
            <li key={section.key} className="shrink-0">
              <Link
                href={section.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-flex h-10 items-center whitespace-nowrap border-b-2 px-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {section.title}
              </Link>
            </li>
          );
        })}
        {showJourneysLink ? (
          <li className="ml-auto shrink-0">
            <Link href="/dashboard/marketing?tab=journeys" className="inline-flex h-10 items-center whitespace-nowrap px-3 text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              Journeys (Marketing)
            </Link>
          </li>
        ) : null}
      </ul>
    </nav>
  );
}
