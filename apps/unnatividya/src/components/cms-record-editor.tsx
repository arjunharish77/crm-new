"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CatalogContentEditor, type EditorSection, type PreparedDrafts } from "@/components/catalog-content-editor";
import { CmsDialog } from "@/components/cms-dialog";
import { CmsFactPanel, type FactPanelData } from "@/components/cms-fact-panel";
import { CmsDraftPill, CmsLivePill, formatWhen } from "@/components/cms-ui";
import { editorialChanges, editorialDisplay, normalizeEditorialContent } from "@/lib/catalog-editor";
import type { CatalogEntityType } from "@/lib/catalog-revisions";

type Tab = EditorSection | "history";
const COURSE_TABS: Array<[Tab, string]> = [["overview", "Overview"], ["fees", "Fees"], ["eligibility", "Eligibility"], ["curriculum", "Curriculum"], ["faqs", "FAQs"], ["sources", "Sources"], ["history", "History"]];
const UNIVERSITY_TABS: Array<[Tab, string]> = [["overview", "Overview"], ["faqs", "FAQs and scholarships"], ["sources", "Sources"], ["history", "History"]];

export type RecordEditorProps = {
  entityType: CatalogEntityType; entityId: string; name: string; isLive: boolean; publicPath: string;
  liveContent: Record<string, unknown>; liveUpdatedAt: string;
  draft: { content: Record<string, unknown>; version: number; reason: string; updatedAt: string; updatedBy: string | null } | null;
  conflicts: string[];
  universities?: Array<{ id: string; name: string }>;
  prepared?: PreparedDrafts;
  facts?: FactPanelData[];
  generatedFaqs?: Array<[string, string]>;
  history: ReactNode;
  technicalData: string;
  notices?: ReactNode;
};

type Message = { text: string; details?: string[]; error: boolean } | null;

async function send(url: string, method: string, body: unknown) {
  const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || "That didn't work. Try again."), { details: result.details as string[] | undefined });
  return result;
}

// One page per course or university (plan Q5, Q9): tabs, Save draft, Preview and Publish.
export function CmsRecordEditor(props: RecordEditorProps) {
  const { entityType, entityId, name, isLive, publicPath, liveContent, liveUpdatedAt, draft, conflicts, universities, prepared, facts = [], generatedFaqs, history, technicalData, notices } = props;
  const router = useRouter();
  const tabs = entityType === "course" ? COURSE_TABS : UNIVERSITY_TABS;
  const [tab, setTab] = useState<Tab>("overview");
  const saved = useMemo(() => JSON.stringify(draft?.content ?? liveContent, null, 2), [draft, liveContent]);
  const [value, setValue] = useState(saved);
  const [version, setVersion] = useState<number | null>(draft?.version ?? null);
  const [reason, setReason] = useState(draft?.reason ?? "");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState<Message>(null);
  const [dialog, setDialog] = useState<"" | "publish" | "discard" | "unpublish">("");
  const dirty = value !== saved || reason !== (draft?.reason ?? "");
  const hasDraft = Boolean(draft) || dirty;

  // When the server sends a new saved state (after Save, Publish, Discard, Mark verified or a
  // refresh), take it over unless the admin has unsaved edits that our own action didn't save.
  const previous = useRef({ saved, value });
  const adopt = useRef(false);
  previous.current.value = value;
  useEffect(() => {
    if (previous.current.saved === saved) return;
    const wasClean = previous.current.value === previous.current.saved;
    previous.current.saved = saved;
    if (wasClean || adopt.current) { setValue(saved); setVersion(draft?.version ?? null); setReason(draft?.reason ?? ""); }
    adopt.current = false;
  }, [saved, draft]);
  const refresh = () => { adopt.current = true; router.refresh(); };

  useEffect(() => {
    const sync = () => {
      const fromHash = window.location.hash.slice(1) as Tab;
      if (tabs.some(([id]) => id === fromHash)) setTab(fromHash);
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [tabs]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const current = useMemo(() => { try { return JSON.parse(value) as Record<string, unknown>; } catch { return null; } }, [value]);
  const changes = useMemo(() => current ? editorialChanges(liveContent, normalizeEditorialContent(current)) : [], [current, liveContent]);

  function choose(next: Tab) {
    setTab(next);
    window.history.replaceState(null, "", `#${next}`);
  }

  async function save(quiet = false) {
    if (!current) return null;
    setBusy("save"); if (!quiet) setMessage(null);
    try {
      const result = await send("/api/admin/catalog-drafts", "PUT", { entityType, entityId, content: normalizeEditorialContent(current), reason, version, liveSeen: liveUpdatedAt });
      setVersion(result.version);
      if (!quiet) { setMessage({ text: "Draft saved. It's private until you publish.", error: false }); refresh(); }
      return result.version as number;
    } catch (error) {
      setMessage({ text: error instanceof TypeError ? "Connection lost. Your changes are still here; try again." : (error as Error).message, details: (error as { details?: string[] }).details, error: true });
      return null;
    } finally { setBusy(""); }
  }

  async function preview() {
    let ok = true;
    if (dirty) ok = (await save(true)) !== null;
    if (!ok) return;
    setBusy("preview"); setMessage(null);
    const tabWindow = window.open("about:blank", "_blank");
    try {
      const result = await send("/api/admin/preview", "POST", { entityType, entityId });
      if (tabWindow) tabWindow.location.href = result.url; else window.location.href = result.url;
      if (dirty) refresh();
    } catch (error) {
      tabWindow?.close();
      setMessage({ text: (error as Error).message, details: (error as { details?: string[] }).details, error: true });
    } finally { setBusy(""); }
  }

  async function publish() {
    let currentVersion = version;
    if (dirty) { currentVersion = await save(true); if (currentVersion === null) { setDialog(""); return; } }
    setBusy("publish"); setMessage(null);
    try {
      const result = await send("/api/admin/catalog-publish", "POST", { entityType, entityId, action: "PUBLISH", version: currentVersion });
      setVersion(null);
      setMessage({ text: result.outcome === "published" ? "Published. The page is live." : result.outcome === "updated" ? "Published. The live page now shows your changes." : "Nothing to publish: the live page already matches.", error: false });
      setDialog("");
      refresh();
    } catch (error) {
      setMessage({ text: (error as Error).message, details: (error as { details?: string[] }).details, error: true });
      setDialog("");
      if (dirty) refresh();
    } finally { setBusy(""); }
  }

  async function discard() {
    setBusy("discard"); setMessage(null);
    try {
      // A saved draft exists whenever we hold its version, even before the page has refreshed.
      if (version !== null || draft) await send("/api/admin/catalog-drafts", "DELETE", { entityType, entityId, version });
      setValue(JSON.stringify(liveContent, null, 2)); setReason(""); setVersion(null);
      setMessage({ text: "Draft discarded. It's kept in History if you need it back.", error: false });
      setDialog("");
      refresh();
    } catch (error) {
      setMessage({ text: (error as Error).message, error: true }); setDialog("");
    } finally { setBusy(""); }
  }

  async function unpublish() {
    setBusy("unpublish"); setMessage(null);
    try {
      await send("/api/admin/catalog-publish", "POST", { entityType, entityId, action: "UNPUBLISH" });
      setMessage({ text: "Unpublished. The page is no longer on the site; everything is kept here.", error: false });
      setDialog("");
      refresh();
    } catch (error) {
      setMessage({ text: (error as Error).message, details: (error as { details?: string[] }).details, error: true }); setDialog("");
    } finally { setBusy(""); }
  }

  const disabled = Boolean(busy);
  const status = dirty ? "Unsaved changes" : draft ? `Draft saved ${formatWhen(draft.updatedAt)}${draft.updatedBy ? ` by ${draft.updatedBy}` : ""}` : isLive ? "No unpublished changes" : "Not published yet";
  const canPublish = !isLive || hasDraft;

  return <div className="cms-record">
    <div className="cms-record-bar" role="region" aria-label="Save and publish">
      <div className="cms-record-title">
        <h1>{name}</h1>
        <p className="cms-record-status"><CmsLivePill live={isLive} /> <CmsDraftPill draft={hasDraft} /> <span>{status}</span>
          {isLive ? <> · <a href={publicPath} target="_blank" rel="noopener noreferrer">View live page</a></> : null}</p>
      </div>
      <div className="cms-record-actions">
        <button type="button" className="btn ghost" onClick={() => save()} disabled={disabled || !dirty} aria-busy={busy === "save"}>{busy === "save" ? "Saving…" : "Save draft"}</button>
        <button type="button" className="btn ghost" onClick={preview} disabled={disabled} aria-busy={busy === "preview"}>{busy === "preview" ? "Opening…" : "Preview"}</button>
        <button type="button" className="btn primary" onClick={() => setDialog("publish")} disabled={disabled || !canPublish}>{isLive ? "Publish changes" : "Publish"}</button>
      </div>
    </div>
    <p role={message?.error ? "alert" : "status"} className={message ? (message.error ? "admin-error cms-message" : "admin-success cms-message") : "sr-only"}>
      {message?.text || ""}
      {message?.details?.length ? <span className="cms-message-details">{message.details.map(detail => <span key={detail}>{detail}</span>)}</span> : null}
    </p>
    {conflicts.length ? <p className="admin-warning-note" role="note">The live page and this draft both changed {conflicts.map(conflict => conflict.replace(/^data\./, "")).join(", ")} since the draft was started. Your draft&apos;s values are shown; check them, then save the draft. Publishing is blocked until you save.</p> : null}
    {notices}
    <div className="cms-tabs" role="tablist" aria-label="Sections">
      {tabs.map(([id, label]) => <button key={id} type="button" role="tab" id={`tab-${id}`} aria-controls={`panel-${id}`} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} className="cms-tab"
        onClick={() => choose(id)} onKeyDown={event => {
          const index = tabs.findIndex(([item]) => item === id);
          const next = event.key === "ArrowRight" ? tabs[(index + 1) % tabs.length] : event.key === "ArrowLeft" ? tabs[(index - 1 + tabs.length) % tabs.length] : null;
          if (next) { event.preventDefault(); choose(next[0]); document.getElementById(`tab-${next[0]}`)?.focus(); }
        }}>
        {label}
        {facts.find(fact => fact.block === id && fact.state !== "verified") ? <span className="cms-tab-dot" aria-label="needs attention" /> : null}
      </button>)}
    </div>
    {tabs.map(([id]) => <div key={id} role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} hidden={tab !== id} className="cms-tab-panel card admin-detail-card">
      {tab !== id ? null : id === "history" ? history : <>
        {facts.filter(fact => fact.block === id).map(fact => <CmsFactPanel key={fact.block} courseId={entityId} fact={fact} dirty={dirty} />)}
        {id === "faqs" && entityType === "course" ? <section aria-labelledby="generated-faqs">
          <h2 id="generated-faqs">Course FAQs</h2>
          <p className="admin-muted">These questions are written automatically from this course&apos;s facts (fee, eligibility, specializations, career roles and duration), so they always match the rest of the page. Change the facts in the other tabs to change the answers.</p>
          <dl className="cms-faq-list">{(generatedFaqs || []).map(([question, answer]) => <div key={question}><dt>{question}</dt><dd>{answer}</dd></div>)}</dl>
        </section> : <form onSubmit={event => { event.preventDefault(); void save(); }}>
          <CatalogContentEditor entityType={entityType} section={id} value={value} onChange={setValue} disabled={disabled} universities={universities} slugLocked={isLive} prepared={prepared} />
          {id === "sources" ? <>
            <div className="field"><label htmlFor="draft-reason">Note about this draft (optional)</label><textarea id="draft-reason" rows={2} maxLength={2000} value={reason} onChange={event => setReason(event.target.value)} disabled={disabled} /><small>Saved in History with the change, for example where the new figures came from.</small></div>
            <details className="cms-technical"><summary>Technical data (read only)</summary><pre className="admin-json">{technicalData}</pre></details>
          </> : null}
        </form>}
      </>}
    </div>)}
    <div className="cms-record-footer">
      {draft || dirty || version !== null ? <button type="button" className="btn ghost" onClick={() => setDialog("discard")} disabled={disabled}>Discard draft</button> : null}
      {isLive ? <button type="button" className="btn ghost cms-danger-link" onClick={() => setDialog("unpublish")} disabled={disabled}>Unpublish</button> : null}
      <Link className="btn ghost" href={entityType === "course" ? "/admin/courses" : "/admin/universities"}>Back to the list</Link>
    </div>

    <CmsDialog open={dialog === "publish"} title={isLive ? "Publish these changes?" : `Publish ${name}?`} confirmLabel={isLive ? "Publish changes" : "Publish"} busy={busy === "publish"} onClose={() => setDialog("")} onConfirm={publish}>
      {!isLive ? <p>The page goes live on the site{changes.length ? ", with these changes" : ""}.</p> : <p>The live page will show {changes.length === 1 ? "this change" : `these ${changes.length} changes`} straight away.</p>}
      {changes.length ? <ul className="cms-change-list">{changes.slice(0, 12).map(change => <li key={change.key}><strong>{change.label}</strong><span>{short(editorialDisplay(change.before))} → {short(editorialDisplay(change.after))}</span></li>)}</ul> : isLive ? <p>No differences from the live page.</p> : null}
      {changes.length > 12 ? <p className="admin-muted">…and {changes.length - 12} more.</p> : null}
    </CmsDialog>
    <CmsDialog open={dialog === "discard"} title="Discard this draft?" confirmLabel="Discard draft" tone="danger" busy={busy === "discard"} onClose={() => setDialog("")} onConfirm={discard}>
      <p>The page goes back to what&apos;s live now. {draft || version !== null ? "The discarded draft is kept in History." : "Your unsaved changes will be lost."}</p>
    </CmsDialog>
    <CmsDialog open={dialog === "unpublish"} title={`Unpublish ${name}?`} confirmLabel="Unpublish" tone="danger" busy={busy === "unpublish"} onClose={() => setDialog("")} onConfirm={unpublish}>
      <p>The page is taken off the site (visitors get “not found”) and drops out of lists, tools and the sitemap. Everything stays in the CMS and you can publish it again.</p>
    </CmsDialog>
  </div>;
}

function short(text: string) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 90 ? `${line.slice(0, 87)}…` : line;
}
