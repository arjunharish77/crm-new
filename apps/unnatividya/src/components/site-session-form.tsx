"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

// Q12: one "Current admission session" field; every page that names the session reads it.
export function SiteSessionForm({ current }: { current: string }) {
  const router = useRouter();
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  async function save() {
    if (value === current) return;
    if (!window.confirm(`Change the session shown across the site from ${current} to ${value}? Do this only after the fees and UGC-DEB status have been rechecked for ${value}.`)) return;
    setBusy(true); setMessage(null);
    try {
      const response = await fetch("/api/admin/site-session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: value }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Couldn't save the session.");
      setMessage({ text: `Saved. The site now shows ${result.session}.`, error: false });
      router.refresh();
    } catch (error) { setMessage({ text: error instanceof TypeError ? "Connection lost. Try again." : (error as Error).message, error: true }); }
    finally { setBusy(false); }
  }
  return <form className="cms-session-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="field"><label htmlFor="site-session">Current admission session</label>
      <input id="site-session" value={value} onChange={event => setValue(event.target.value.trim())} pattern="\d{4}-\d{2}" placeholder="2027-28" required disabled={busy} aria-describedby="site-session-hint" />
      <small id="site-session-hint">Shown in fee guide titles, UGC-DEB status lines, comparisons and FAQs.</small></div>
    <button type="submit" className="btn ghost" disabled={busy || value === current}>{busy ? "Saving…" : "Save session"}</button>
    <p role={message?.error ? "alert" : "status"} className={message ? (message.error ? "admin-error" : "admin-success") : "sr-only"}>{message?.text || ""}</p>
  </form>;
}
