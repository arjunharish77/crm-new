"use client";

import { useEffect } from "react";
import { Check, ExternalLink, Link2, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopyLink } from "./use-copy-link";

/** The buttons under a help page's title, and what the page does by itself: open a linked question, copy a step's address. */
export function HelpPageTools({ path, screen }: { path: string; screen: string | null }) {
  const { copied, copy, copyFrom } = useCopyLink(path);
  useEffect(() => {
    const openLinked = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      const question = id ? document.getElementById(id)?.closest("details") : null;
      if (question) { question.open = true; question.scrollIntoView({ block: "start" }); }
    };
    const click = (event: MouseEvent) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey) copyFrom(event); };
    // Paper can't fold open.
    const unfold = () => document.querySelectorAll<HTMLDetailsElement>("#help-content details").forEach((question) => { question.open = true; });
    openLinked();
    window.addEventListener("hashchange", openLinked);
    window.addEventListener("beforeprint", unfold);
    document.addEventListener("click", click);
    return () => { window.removeEventListener("hashchange", openLinked); window.removeEventListener("beforeprint", unfold); document.removeEventListener("click", click); };
  }, [copyFrom]);
  // Pictures further down are only fetched when they come near; on paper all of them are needed.
  const print = async () => {
    const pictures = [...document.querySelectorAll<HTMLImageElement>("#help-content figure > button img")];
    await Promise.race([
      Promise.all(pictures.map((picture) => { picture.loading = "eager"; return picture.decode().catch(() => undefined); })),
      new Promise((done) => setTimeout(done, 5000)),
    ]);
    window.print();
  };
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1 print:hidden">
      {screen ? <Button asChild size="sm"><a href={screen}><ExternalLink aria-hidden className="size-4" />Open this screen in the CRM</a></Button> : null}
      <Button size="sm" variant="outline" onClick={() => void copy()}><Link2 aria-hidden className="size-4" />Copy link</Button>
      <Button size="sm" variant="outline" onClick={() => void print()}><Printer aria-hidden className="size-4" />Print or save as PDF</Button>
      <span role="status" className={copied ? "fixed inset-x-0 bottom-6 z-50 mx-auto flex w-fit items-center gap-1.5 rounded-lg border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg" : "sr-only"}>{copied ? <><Check aria-hidden className="size-4 text-primary" />Link copied</> : null}</span>
    </div>
  );
}
