"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

// Loads the source-checked Wave 1 facts into each course's draft. Nothing goes live until Publish.
export function StagePreparedUpdatesButton({ courseIds, checkedAt }: { courseIds: string[]; checkedAt: string }) {
  const router = useRouter();
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function stage() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/admin/prepared-updates", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ courseIds, reviewedSources: reviewed }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The updates couldn't be loaded.");
      setMessage(`${result.staged} course draft${result.staged === 1 ? "" : "s"} updated. Open Courses, filter by "Has a draft", check them and publish (one by one or with Publish selected).`);
      router.refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : "The updates couldn't be loaded."); }
    finally { setBusy(false); }
  }
  return <div className="bulk-publish-action">
    <label className="checkbox-row"><input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} disabled={busy} /> I checked these against the official university pages and prospectuses read on {checkedAt}.</label>
    <button type="button" className="btn secondary" disabled={!reviewed || busy || !courseIds.length} onClick={() => void stage()}>{busy ? "Loading…" : `Load ${courseIds.length} update${courseIds.length === 1 ? "" : "s"} into drafts`}</button>
    {message ? <p role="status">{message}</p> : null}
  </div>;
}
