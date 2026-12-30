"use client";

import { useEffect, type RefObject } from "react";

// Blocks with an entry animation play it when the page opens (portal.css). One that is further down is put back to
// its start here and plays when it comes into sight. Without this script everything simply shows.
export function usePageMotion(root: RefObject<HTMLElement | null>, enabled: boolean, key: string) {
  useEffect(() => {
    const element = root.current;
    if (!enabled || !element || typeof IntersectionObserver === "undefined" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const waiting = [...element.querySelectorAll<HTMLElement>("[data-anim]")].filter((entry) => entry.getBoundingClientRect().top > window.innerHeight);
    if (!waiting.length) return;
    const watcher = new IntersectionObserver((entries) => {
      for (const entry of entries) if (entry.isIntersecting) { entry.target.removeAttribute("data-wait"); watcher.unobserve(entry.target); }
    }, { rootMargin: "0px 0px -8% 0px" });
    for (const entry of waiting) { entry.setAttribute("data-wait", ""); watcher.observe(entry); }
    return () => { watcher.disconnect(); for (const entry of waiting) entry.removeAttribute("data-wait"); };
  }, [root, enabled, key]);
}
