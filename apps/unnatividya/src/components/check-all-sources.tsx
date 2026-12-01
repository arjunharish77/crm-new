"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type Item = { id: string; title: string; blocks: string[] };
type Outcome = { label: string; result: string; message: string };

// "Check every source now": runs Check source for every fact block with an official link, one at
// a time, and lists what differs.
export function CheckAllSources({ items }: { items: Item[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  const total = items.reduce((sum, item) => sum + item.blocks.length, 0);
  async function run() {
    setBusy(true); setOutcomes(null);
    const out: Outcome[] = [];
    let done = 0;
    for (const item of items) for (const block of item.blocks) {
      done++; setProgress(`Checking ${done} of ${total}: ${item.title} (${block})…`);
      try {
        const response = await fetch("/api/admin/facts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "CHECK", courseId: item.id, block }) });
        const result = await response.json().catch(() => ({}));
        out.push({ label: `${item.title} · ${block}`, result: response.ok ? result.result : "ERROR", message: response.ok ? result.findings?.message || "" : result.error || "Failed." });
      } catch { out.push({ label: `${item.title} · ${block}`, result: "ERROR", message: "Connection lost." }); }
    }
    setOutcomes(out); setProgress(""); setBusy(false);
    router.refresh();
  }
  const differs = outcomes?.filter(outcome => outcome.result === "DIFFERENT") || [];
  const failed = outcomes?.filter(outcome => outcome.result === "UNREACHABLE" || outcome.result === "ERROR") || [];
  return <div className="cms-check-all">
    <button type="button" className="btn primary" disabled={busy || !total} onClick={run} aria-busy={busy}>{busy ? "Checking…" : `Check every source now (${total})`}</button>
    {progress ? <p role="status">{progress}</p> : null}
    {outcomes ? <div role="status">
      <p><strong>{outcomes.length - differs.length - failed.length}</strong> match or need a read by hand, <strong>{differs.length}</strong> differ, <strong>{failed.length}</strong> couldn&apos;t be checked.</p>
      {differs.length ? <><h3>Differs from the official page</h3><ul>{differs.map(outcome => <li key={outcome.label}><strong>{outcome.label}:</strong> {outcome.message}</li>)}</ul></> : null}
      {failed.length ? <details><summary>Couldn&apos;t check ({failed.length})</summary><ul>{failed.map(outcome => <li key={outcome.label}><strong>{outcome.label}:</strong> {outcome.message}</li>)}</ul></details> : null}
    </div> : null}
  </div>;
}
