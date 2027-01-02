"use client";

import { HoverLink } from "@/components/common/hover-link";
import { useEffect, useState } from "react";
import { helpForScreen, type HelpSearchEntry } from "@/lib/help/search";
import { loadHelpIndex } from "./help-index";

// Opened from a CRM screen (?from=): the pages about that screen first.
export function HelpForScreen() {
  const [pages, setPages] = useState<HelpSearchEntry[]>([]);
  useEffect(() => {
    const from = new URLSearchParams(window.location.search).get("from");
    if (!from) return;
    let gone = false;
    loadHelpIndex().then((entries) => { if (!gone) setPages(helpForScreen(entries, from)); }).catch(() => undefined);
    return () => { gone = true; };
  }, []);
  if (!pages.length) return null;
  return (
    <section aria-labelledby="this-screen" className="space-y-3">
      <h2 id="this-screen" className="text-sm font-semibold">About the screen you were on</h2>
      <ul className="divide-y overflow-hidden rounded-xl border bg-card">
        {pages.map((page) => (
          <li key={page.path}>
            <HoverLink href={`/help/${page.path}`} className="block px-4 py-3 hover:bg-muted focus-visible:bg-muted focus-visible:outline-none">
              <span className="block text-sm font-medium">{page.title}</span>
              <span className="mt-0.5 block text-sm text-muted-foreground">{page.summary}</span>
            </HoverLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
