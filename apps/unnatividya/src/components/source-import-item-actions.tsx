"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Weekly-check evidence: mark it reviewed or skip it. Facts change only through a course draft
// and Publish (one-person CMS, plan Q5).
export function SourceImportItemActions({ itemId, recordHref }: { itemId: string; recordHref?: string }) {
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "saving" | "done" | "error">("idle");
  const [message, setMessage] = useState("");

  async function act(action: "MARK_REVIEWED" | "SKIP") {
    setStatus("saving");
    setMessage("");
    try {
      const response = await fetch(`/api/admin/source-import-items/${encodeURIComponent(itemId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || "Couldn't update this item. Try again.");
      setStatus("done");
      setMessage(body?.message || "Updated.");
      router.refresh();
    } catch (error) {
      setStatus("error");
      setMessage(error instanceof TypeError ? "Connection lost. Check the item before retrying." : error instanceof Error ? error.message : "Couldn't update this item.");
    }
  }

  return (
    <div className="source-action-box" aria-busy={status === "saving"}>
      <div className="source-review-actions">
        <button className="btn ghost" type="button" onClick={() => act("MARK_REVIEWED")} disabled={status === "saving"}>Mark reviewed</button>
        <button className="btn ghost" type="button" onClick={() => act("SKIP")} disabled={status === "saving"}>Skip</button>
        {recordHref ? <a className="btn primary" href={recordHref}>Open the course to compare and verify</a> : null}
      </div>
      <p role={status === "error" ? "alert" : "status"} className={status === "error" ? "admin-error" : "admin-success"}>{status === "saving" ? "Saving…" : message}</p>
      <p className="admin-muted">To change a fact, edit the course, check it against the page and publish. Mark verified clears “Changed at source”.</p>
    </div>
  );
}
