"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";

async function call(url: string, method: string, body?: unknown) {
  const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "The request failed.");
  return result;
}

function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(work: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await work(); router.refresh(); } catch (e) { setError(e instanceof Error ? e.message : "The request failed."); } finally { setBusy(false); }
  }
  return { busy, error, run };
}

// Unschedule: the scheduled revision becomes the article's draft again.
export function UnscheduleButton({ revisionId }: { revisionId: string }) {
  const { busy, error, run } = useAction();
  return <>
    <button type="button" className="btn ghost" disabled={busy} onClick={() => void run(() => call(`/api/admin/article-revisions/${revisionId}`, "PATCH", { action: "UNSCHEDULE" }))}>Cancel schedule</button>
    {error ? <span role="alert" className="admin-error">{error}</span> : null}
  </>;
}

export function RestoreRevisionButton({ revisionId, replacesDraft }: { revisionId: string; replacesDraft: boolean }) {
  const { busy, error, run } = useAction();
  return <>
    <button type="button" className="btn ghost" disabled={busy} onClick={() => { if (!replacesDraft || window.confirm("Make this version the draft? The current draft is kept in History.")) void run(() => call(`/api/admin/article-revisions/${revisionId}/restore`, "POST")); }}>Restore as draft</button>
    {error ? <span role="alert" className="admin-error">{error}</span> : null}
  </>;
}

export function ArticleStatusButton({ articleId, status }: { articleId: string; status: "PUBLISHED" | "ARCHIVED" }) {
  const { busy, error, run } = useAction();
  const next = status === "PUBLISHED" ? "ARCHIVED" : "PUBLISHED";
  return <>
    <button type="button" className="btn ghost" disabled={busy} onClick={() => { if (window.confirm(next === "ARCHIVED" ? "Unpublish this article? Its page shows “not found” until you publish it again." : "Publish this article again?")) void run(() => call(`/api/admin/articles/${articleId}`, "PATCH", { status: next })); }}>{next === "ARCHIVED" ? "Unpublish" : "Publish again"}</button>
    {error ? <span role="alert" className="admin-error">{error}</span> : null}
  </>;
}
