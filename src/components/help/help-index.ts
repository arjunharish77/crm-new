"use client";

import type { HelpSearchEntry } from "@/lib/help/search";

// The search file is fetched once, the first time it is needed, and tried again if that failed.
let waiting: Promise<HelpSearchEntry[]> | null = null;
export function loadHelpIndex(): Promise<HelpSearchEntry[]> {
  waiting ??= fetch("/help/search-index").then((response) => {
    if (!response.ok) throw new Error(String(response.status));
    return response.json() as Promise<HelpSearchEntry[]>;
  }).catch((error) => { waiting = null; throw error; });
  return waiting;
}
