"use client";

import { useEffect, useRef, useState } from "react";

export type Presence = { watched: boolean; awayAfter: number; away: boolean };

const TELL_EVERY = 60_000, USES = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

/**
 * Tells the server about once a minute that somebody who is Online uses the CRM, and answers whether they count as away
 * now (docs/crm/FIRST_CONTACT_PLAN.md). Nothing is sent while the page is hidden or nobody touches it.
 */
export function usePresence(online: boolean, presence: Presence | null, onPresence: (presence: Presence) => void): boolean {
    const [away, setAway] = useState(false);
    const used = useRef(0), told = useRef(0), isAway = useRef(false);
    const latest = useRef({ presence, onPresence });
    useEffect(() => { latest.current = { presence, onPresence }; });

    useEffect(() => {
        if (!online) return;
        let stopped = false;
        const show = (next: boolean) => { if (isAway.current !== next) { isAway.current = next; setAway(next); } };
        const use = () => {
            if (document.hidden) return;
            const now = Date.now(), back = isAway.current;
            used.current = now;
            show(false);
            if (!back && now - told.current < TELL_EVERY) return;
            told.current = now;
            // Not apiFetch: a change sent through it drops the lists this browser keeps for a minute.
            void fetch("/api/agent-availability/seen", { method: "POST" }).then((answer) => (answer.ok ? (answer.json() as Promise<Presence>) : null)).then((next) => { if (next && !stopped) latest.current.onPresence({ watched: next.watched, awayAfter: next.awayAfter, away: next.away }); }).catch(() => undefined);
        };
        const look = () => {
            const { presence: rule } = latest.current;
            if (rule?.watched && rule.awayAfter > 0) show(Date.now() - used.current > rule.awayAfter * 60_000);
        };
        use();
        used.current ||= Date.now();
        for (const name of USES) window.addEventListener(name, use, { passive: true });
        document.addEventListener("visibilitychange", use);
        const timer = window.setInterval(look, 15_000);
        return () => {
            stopped = true;
            for (const name of USES) window.removeEventListener(name, use);
            document.removeEventListener("visibilitychange", use);
            window.clearInterval(timer);
            show(false);
        };
    }, [online]);

    return online && away;
}
