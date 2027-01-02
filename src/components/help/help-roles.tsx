"use client";

import { HoverLink } from "@/components/common/hover-link";
import { useEffect, useState } from "react";
import { ArrowRight, ChevronRight } from "lucide-react";
import { Segmented } from "@/components/ui/segmented";
import { storageGet, storageSet } from "@/lib/storage";

type Page = { path: string; title: string; summary: string };
export type HelpRole = { key: string; title: string; guide: Page; pages: Page[] };

/** "I am a …": the first-day guide and the everyday jobs of one role. The choice is kept in this browser. */
export function HelpRoles({ roles }: { roles: HelpRole[] }) {
  const [chosen, setChosen] = useState(roles[0].key);
  useEffect(() => { const saved = storageGet("help-role"); if (roles.some((role) => role.key === saved)) setChosen(saved!); }, [roles]);
  const role = roles.find((item) => item.key === chosen) ?? roles[0];
  return (
    <section aria-labelledby="your-job" className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="your-job" className="text-base font-semibold">I am a</h2>
        <Segmented label="Your role" value={role.key} onChange={(key) => { setChosen(key); storageSet("help-role", key); }} options={roles.map((item) => ({ value: item.key, label: item.title }))} />
      </div>
      <div className="grid gap-3 lg:grid-cols-[18rem_1fr]">
        <HoverLink href={`/help/${role.guide.path}`} className="group flex flex-col rounded-xl border border-primary/30 bg-primary/5 p-4 transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="text-xs font-medium text-primary">New here?</span>
          <span className="mt-1 text-base font-semibold">{role.guide.title}</span>
          <span className="mt-1 text-sm text-muted-foreground">{role.guide.summary}</span>
          <span className="mt-auto inline-flex items-center gap-1 pt-3 text-sm font-medium text-primary">Start<ArrowRight aria-hidden className="size-4 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" /></span>
        </HoverLink>
        <ul className="grid content-start gap-x-3 rounded-xl border bg-card p-2 sm:grid-cols-2 xl:grid-cols-3">
          {role.pages.map((page) => (
            <li key={page.path}>
              <HoverLink href={`/help/${page.path}`} className="flex min-h-10 items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />{page.title}
              </HoverLink>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
