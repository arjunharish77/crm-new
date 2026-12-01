"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Restore: an earlier version becomes the draft. Nothing goes live until Publish.
export function CmsRestoreButton({ url, label = "Restore as draft" }: { url: string; label?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function restore() {
    if (!window.confirm("Make this version the draft? Any current draft is kept in History. Nothing goes live until you publish.")) return;
    setBusy(true); setMessage("");
    try {
      const response = await fetch(url, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Couldn't restore this version.");
      setMessage("Restored as the draft. Check it, then publish.");
      window.location.hash = "overview";
      router.refresh();
    } catch (error) { setMessage(error instanceof TypeError ? "Connection lost. Try again." : (error as Error).message); }
    finally { setBusy(false); }
  }
  return <span className="cms-restore"><button type="button" className="btn ghost" onClick={restore} disabled={busy} aria-busy={busy}>{busy ? "Restoring…" : label}</button>{message ? <span role="status">{message}</span> : null}</span>;
}
