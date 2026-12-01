"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

// Shown on public pages while a CMS preview is on (plan Q5). It reads a plain marker cookie, so
// public pages stay static; the drafts themselves are only served to a signed-in administrator.
export function PreviewBanner() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const sync = () => setOn(/(?:^|;\s*)uv_preview=[^;]+/.test(document.cookie));
    sync();
    window.addEventListener("focus", sync);
    return () => window.removeEventListener("focus", sync);
  }, []);
  if (!on) return null;
  async function exit() {
    await fetch("/api/preview-exit", { method: "POST" }).catch(() => null);
    window.location.reload();
  }
  return <div className="uv-preview-banner" role="status">
    <strong>Preview</strong>
    <span>You&apos;re seeing saved drafts that aren&apos;t live yet.</span>
    <Link href="/admin">Back to the CMS</Link>
    <button type="button" onClick={exit}>Exit preview</button>
  </div>;
}
