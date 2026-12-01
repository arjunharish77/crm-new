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

export function RestoreGuideButton({ revisionId, replacesDraft }: { revisionId: string; replacesDraft: boolean }) {
  const { busy, error, run } = useAction();
  return <>
    <button type="button" className="btn ghost" disabled={busy} onClick={() => { if (!replacesDraft || window.confirm("Make this version the draft? The current draft is kept in History.")) void run(() => call(`/api/admin/guide-revisions/${revisionId}/restore`, "POST")); }}>Restore as draft</button>
    {error ? <span role="alert" className="admin-error">{error}</span> : null}
  </>;
}
