"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CmsStatePill } from "@/components/cms-ui";

export type FactPanelData = {
  block: "fees" | "eligibility" | "curriculum"; label: string;
  state: "verified" | "needs-check" | "changed-at-source"; reason: string; sourceUrl: string | null; hasFacts: boolean;
  lastCheck: { at: string; result: "MATCH" | "DIFFERENT" | "REVIEW" | "UNREACHABLE"; message: string; url: string; findings: Array<{ label: string; ours: string; found: boolean }>; pageAmounts?: string[]; excerpt?: string } | null;
};

const RESULT: Record<NonNullable<FactPanelData["lastCheck"]>["result"], { tone: "success" | "warning" | "info" | "error"; label: string }> = {
  MATCH: { tone: "success", label: "Matches the official page" },
  DIFFERENT: { tone: "warning", label: "Differs from the official page" },
  REVIEW: { tone: "info", label: "Check by hand" },
  UNREACHABLE: { tone: "error", label: "Couldn't check automatically" },
};

// Plan Q2: each fact block shows its status, source and last check, with "Check source now" and
// "Mark verified". Both work on saved content only, so unsaved edits are never verified.
export function CmsFactPanel({ courseId, fact, dirty }: { courseId: string; fact: FactPanelData; dirty: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"" | "check" | "verify">("");
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [sourceUrl, setSourceUrl] = useState(fact.sourceUrl || "");
  async function act(action: "CHECK" | "VERIFY") {
    setBusy(action === "CHECK" ? "check" : "verify"); setMessage(null);
    try {
      const response = await fetch("/api/admin/facts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action === "VERIFY" ? { action, courseId, block: fact.block, sourceUrl } : { action, courseId, block: fact.block }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error([result.error || "That didn't work. Try again.", ...(result.details || [])].join(" "));
      setMessage({ text: action === "VERIFY" ? (result.inDraft ? `${fact.label} marked verified in the draft. The new checked date goes live when you publish.` : `${fact.label} marked verified. The checked date on the site is updated.`) : result.findings?.message || "Checked.", error: false });
      router.refresh();
    } catch (error) {
      setMessage({ text: error instanceof TypeError ? "Connection lost. Check your connection and try again." : (error as Error).message, error: true });
    } finally { setBusy(""); }
  }
  const check = fact.lastCheck;
  return <section className="cms-fact" aria-labelledby={`fact-${fact.block}`}>
    <div className="cms-fact-head">
      <div>
        <h3 id={`fact-${fact.block}`}>{fact.label}: <CmsStatePill state={fact.state} /></h3>
        <p className="admin-muted">{fact.reason}</p>
      </div>
    </div>
    <div className="cms-fact-source">
      <div className="field"><label htmlFor={`fact-source-${fact.block}`}>Official page checked</label>
        <input id={`fact-source-${fact.block}`} type="url" value={sourceUrl} placeholder="https://…" onChange={event => setSourceUrl(event.target.value)} disabled={Boolean(busy)} /></div>
      <div className="cms-fact-actions">
        {fact.sourceUrl ? <a className="btn ghost" href={fact.sourceUrl} target="_blank" rel="noopener noreferrer">Open page</a> : null}
        <button type="button" className="btn ghost" onClick={() => act("CHECK")} disabled={Boolean(busy) || dirty || !fact.sourceUrl} aria-busy={busy === "check"}>{busy === "check" ? "Checking…" : "Check source now"}</button>
        <button type="button" className="btn primary" onClick={() => act("VERIFY")} disabled={Boolean(busy) || dirty || !fact.hasFacts || !sourceUrl} aria-busy={busy === "verify"}>{busy === "verify" ? "Saving…" : "Mark verified"}</button>
      </div>
      {dirty ? <p className="admin-muted">Save your changes first; only saved content can be checked or verified.</p> : !fact.sourceUrl ? <p className="admin-muted">Add the official page link (and save) to check it automatically.</p> : null}
    </div>
    <p role={message?.error ? "alert" : "status"} className={message ? (message.error ? "admin-error" : "admin-success") : "sr-only"}>{message?.text || ""}</p>
    {check ? <details className="cms-fact-check" open={check.result === "DIFFERENT"}>
      <summary>Last source check: {RESULT[check.result].label} · {new Date(check.at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}</summary>
      <p>{check.message}</p>
      {check.findings.length ? <table className="admin-mini-table"><caption className="sr-only">What we show compared with the official page</caption>
        <thead><tr><th scope="col">What we show</th><th scope="col">Value</th><th scope="col">On the official page?</th></tr></thead>
        <tbody>{check.findings.map((finding, index) => <tr key={index}><th scope="row">{finding.label}</th><td>{finding.ours}</td><td>{finding.found ? "Found" : <strong className="cms-missing">Not found</strong>}</td></tr>)}</tbody>
      </table> : null}
      {check.pageAmounts?.length ? <p><strong>Amounts on the page:</strong> {check.pageAmounts.join(", ")}</p> : null}
      {check.excerpt ? <blockquote className="cms-excerpt">{check.excerpt}</blockquote> : null}
      <a href={check.url} target="_blank" rel="noopener noreferrer">Open the page that was checked</a>
    </details> : null}
  </section>;
}
