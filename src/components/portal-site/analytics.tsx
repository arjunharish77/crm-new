"use client";

import { useEffect, useState } from "react";
import { usePortalSite } from "./context";

// The client's own visitor statistics (Google Analytics, Meta Pixel): only on pages for everyone, and only after the
// visitor said yes. Pages with somebody's own data never load them.

type Answer = "yes" | "no" | null;
const read = (key: string): Answer => { try { const value = window.localStorage.getItem(key); return value === "yes" || value === "no" ? value : null; } catch { return "no"; } };
function load(src: string) {
  if (document.querySelector(`script[src="${src}"]`)) return;
  const script = document.createElement("script");
  script.async = true; script.src = src; document.head.appendChild(script);
}

export function Analytics() {
  const site = usePortalSite(), { ga, pixel } = site.document.site.analytics, key = `portal-statistics:${site.portalId}`;
  const [answer, setAnswer] = useState<Answer | "unknown">("unknown");
  useEffect(() => { setAnswer(read(key)); }, [key]); // eslint-disable-line react-hooks/set-state-in-effect -- the browser's own memory is only there after the first draw
  useEffect(() => {
    if (answer !== "yes") return;
    const page = window as unknown as Record<string, any>;
    if (ga) {
      page.dataLayer ??= [];
      page.gtag ??= function gtag() { page.dataLayer.push(arguments); }; // eslint-disable-line prefer-rest-params -- its own way of calling
      page.gtag("js", new Date()); page.gtag("config", ga, { anonymize_ip: true });
      load(`https://www.googletagmanager.com/gtag/js?id=${ga}`);
    }
    if (pixel) {
      if (!page.fbq) {
        const fbq: any = (...args: unknown[]) => { if (fbq.callMethod) fbq.callMethod(...args); else fbq.queue.push(args); };
        fbq.push = fbq; fbq.loaded = true; fbq.version = "2.0"; fbq.queue = []; page.fbq = fbq; page._fbq = fbq;
        load("https://connect.facebook.net/en_US/fbevents.js"); fbq("init", pixel);
      }
      page.fbq("track", "PageView");
    }
  }, [answer, ga, pixel]);
  if ((!ga && !pixel) || answer !== null) return null;
  const say = (next: "yes" | "no") => { try { window.localStorage.setItem(key, next); } catch { /* Asked again next time. */ } setAnswer(next); };
  return (
    <div className="portal-root p-consent" role="region" aria-label={site.t("ui.statistics", "Visitor statistics")}>
      <p>{site.t("ui.statisticsText", "May we count your visit with statistics cookies? The page works the same without them.")}</p>
      <div><button type="button" className="p-button" data-look="outline" onClick={() => say("no")}>{site.t("ui.no", "No")}</button><button type="button" className="p-button" data-look="filled" onClick={() => say("yes")}>{site.t("ui.yes", "Yes")}</button></div>
    </div>
  );
}
