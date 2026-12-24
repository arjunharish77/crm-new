"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, CheckCircle2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import type { EmailSetupView } from "@/components/communications/setup/email-setup-checklist";
import { EMAIL_SETTINGS_PATH } from "@/components/communications/email-settings-links";

// SU-05 + X-04 (Piece 3 UI audit, 21 Dec 2026), narrowed by S2 (UI review 23 Dec 2026):
//   - on a setup tab or page (Domains, Senders, Routing, Templates), only the next step in the setup
//     order Domains → Senders → Routing → Templates → Campaigns;
//   - where email is sent (Campaigns), the banner "Email isn't ready yet: 3 of 7 steps left · Open
//     Email setup" while the workspace can't send. Email setup itself shows the whole checklist.
// The checklist API is for workspace admins only. It is fetched once per page view.

const SETUP_PATH = EMAIL_SETTINGS_PATH;
let cached: { at: number; promise: Promise<EmailSetupView | null> } | null = null;

function loadSetup(): Promise<EmailSetupView | null> {
  if (cached && Date.now() - cached.at < 60_000) return cached.promise;
  const promise = apiFetch<EmailSetupView>("/communications/email-setup").catch(() => null);
  cached = { at: Date.now(), promise };
  return promise;
}

/** The banner's words. Pure, for tests. */
export function setupStripText(view: Pick<EmailSetupView, "readyToSend" | "progress"> | null): { tone: "warning" | "ok"; text: string } | null {
  if (!view) return null;
  const { done, required } = view.progress;
  if (!view.readyToSend) {
    const left = Math.max(required - done, 0);
    return { tone: "warning", text: left ? `Email isn't ready yet: ${left} of ${required} steps left` : "Email isn't switched on yet: Unnatify is finishing the setup" };
  }
  return { tone: "ok", text: `Part of Email setup (${done} of ${required} done)` };
}

export function EmailSetupStrip({ next }: { next?: { label: string; href: string } }) {
  const { user } = useAuth();
  // A page with a next step is a setup page: it doesn't repeat the banner.
  const admin = !next && !!(user as { isTenantAdmin?: boolean } | null)?.isTenantAdmin;
  const [view, setView] = useState<EmailSetupView | null>(null);
  useEffect(() => {
    if (!admin) return;
    let live = true;
    loadSetup().then((result) => { if (live) setView(result); });
    return () => { live = false; };
  }, [admin]);
  const status = setupStripText(view);
  if (!status && !next) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2" data-email-setup-strip>
      {status?.tone === "warning" ? (
        <p role="status" className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-status-warning bg-status-warning/30 px-3 py-2 text-sm">
          <AlertTriangle className="size-4 shrink-0 text-status-warning-foreground" aria-hidden />
          <span>{status.text}</span>
          <Link href={SETUP_PATH} className="font-medium underline underline-offset-2">Open Email setup</Link>
        </p>
      ) : status ? (
        <Link href={SETUP_PATH} className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:underline">
          <CheckCircle2 className="size-3.5 text-status-success-foreground" aria-hidden />{status.text}
        </Link>
      ) : null}
      {next ? (
        <Link href={next.href} className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
          Next: {next.label}<ArrowRight className="size-3.5" aria-hidden />
        </Link>
      ) : null}
    </div>
  );
}
