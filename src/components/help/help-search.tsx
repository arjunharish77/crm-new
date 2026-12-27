"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { searchHelp, type HelpSearchEntry, type HelpSearchHit } from "@/lib/help/search";
import { cn } from "@/lib/utils";
import { loadHelpIndex } from "./help-index";

const address = (hit: HelpSearchHit) => `/help/${hit.path}${hit.anchor ? `#${hit.anchor}` : ""}`;

/** `onPick`: what to do with a chosen page instead of going to it (the CRM's help panel). */
export function HelpSearch({ large = false, onPick }: { large?: boolean; onPick?: (path: string, anchor: string | null) => void }) {
  const router = useRouter();
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [entries, setEntries] = useState<HelpSearchEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const typed = text.trim();
  const hits = entries && typed ? searchHelp(entries, typed) : [];
  const shown = open && !!typed;

  const load = () => { if (!entries) loadHelpIndex().then((list) => { setEntries(list); setFailed(false); }).catch(() => setFailed(true)); };
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const go = (hit: HelpSearchHit) => { setOpen(false); setText(""); if (onPick) onPick(hit.path, hit.anchor); else router.push(address(hit)); };
  return (
    <div ref={box} className="relative w-full" role="search">
      <Search aria-hidden className={cn("pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground", large && "left-3.5 size-5")} />
      <Input
        type="search" role="combobox" aria-label="Search the help centre" aria-expanded={shown} aria-controls={`${id}-list`} aria-autocomplete="list"
        aria-activedescendant={shown && hits[at] ? `${id}-${at}` : undefined} autoComplete="off" spellCheck={false}
        placeholder={large ? "Search, for example: import leads" : "Search help"} value={text}
        onFocus={() => { load(); setOpen(true); }}
        onChange={(event) => { setText(event.target.value); setAt(0); setOpen(true); load(); }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && hits.length) { event.preventDefault(); setOpen(true); setAt((now) => (now + 1) % hits.length); }
          else if (event.key === "ArrowUp" && hits.length) { event.preventDefault(); setAt((now) => (now - 1 + hits.length) % hits.length); }
          else if (event.key === "Enter" && shown && hits[at]) { event.preventDefault(); go(hits[at]); }
          else if (event.key === "Escape") setOpen(false);
          else if (event.key === "Tab") setOpen(false);
        }}
        className={cn("pl-9", large && "h-12 rounded-xl pl-11 text-base shadow-sm max-md:h-12 md:text-base")}
      />
      {shown ? (
        <div className="absolute inset-x-0 top-full z-50 mt-1 max-h-[70vh] min-w-72 overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg">
          <ul id={`${id}-list`} role="listbox" aria-label="Help pages">
            {hits.map((hit, index) => (
              <li key={hit.path} id={`${id}-${index}`} role="option" aria-selected={index === at}
                onPointerMove={() => setAt(index)} onPointerDown={(event) => event.preventDefault()} onClick={() => go(hit)}
                className={cn("cursor-pointer rounded-lg px-3 py-2", index === at && "bg-muted")}>
                <span className="flex items-baseline justify-between gap-3"><span className="text-sm font-medium">{hit.title}</span><span className="shrink-0 text-xs text-muted-foreground">{hit.section}</span></span>
                <span className="line-clamp-1 text-sm text-muted-foreground">{hit.line}</span>
              </li>
            ))}
          </ul>
          {!hits.length ? <p role="status" className="px-3 py-2 text-sm text-muted-foreground">{failed ? "Search isn't available right now. Try again." : entries ? `Nothing found for “${typed}”. Try another word, such as the name of the screen.` : "Loading…"}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
