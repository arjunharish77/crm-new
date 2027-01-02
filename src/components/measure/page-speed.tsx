"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { useReportWebVitals } from "next/web-vitals";
import { pagePattern, type PageSpeed } from "@/lib/page-speed";

// Measures the opening of a page in this tab (not the moves inside the CRM after it) and sends it once, when the tab is
// left or hidden. One small request that nobody waits for.
type Metric = { name: string; value: number };
const FIRST_SECONDS_MS = 10_000;

const found: Partial<PageSpeed> = {};
let openedAt: string | null = null;
let movedOnAt: number | null = null;
let sent = false;

// One function for the whole visit: useReportWebVitals starts again for every new one.
function note({ name, value }: Metric) {
  if (movedOnAt !== null && name !== "INP") return;
  if (name === "TTFB") found.ttfb = value;
  else if (name === "FCP") found.fcp = value;
  else if (name === "LCP") found.lcp = value;
  else if (name === "INP") found.inp = value;
  else if (name === "CLS") found.cls = value;
}

function ownRequests(): { calls: number; scriptKb: number } {
  const until = Math.min(FIRST_SECONDS_MS, movedOnAt ?? Infinity);
  const entries = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter((entry) => entry.startTime < until);
  const calls = entries.filter((entry) => entry.name.startsWith(`${window.location.origin}/api/`)).length;
  const scriptBytes = entries.filter((entry) => entry.initiatorType === "script" || /\.js(\?|$)/.test(entry.name)).reduce((sum, entry) => sum + (entry.encodedBodySize || 0), 0);
  return { calls, scriptKb: scriptBytes / 1024 };
}

function send() {
  if (sent || document.visibilityState !== "hidden" || !openedAt || found.fcp === undefined) return;
  sent = true;
  const speed: PageSpeed = { ...found, page: openedAt, ...ownRequests(), phone: window.matchMedia("(max-width: 767px)").matches };
  try { navigator.sendBeacon("/api/page-speed", new Blob([JSON.stringify(speed)], { type: "application/json" })); } catch { /* not measured, then */ }
}

export function PageSpeedReporter() {
  const pathname = usePathname();
  useReportWebVitals(note);
  useEffect(() => {
    const page = pagePattern(pathname);
    if (openedAt === null) openedAt = page;
    else if (page !== openedAt && movedOnAt === null) movedOnAt = performance.now();
  }, [pathname]);
  useEffect(() => {
    // On the window, after the listeners on the document: those give the last figures at the same moment.
    window.addEventListener("visibilitychange", send);
    return () => window.removeEventListener("visibilitychange", send);
  }, []);
  return null;
}
