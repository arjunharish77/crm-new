"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CmsDialog } from "@/components/cms-dialog";

export type ListAction = "publish" | "unpublish" | "discard" | "verify" | "check";
export type ListRow = {
  kind: "course" | "university" | "article" | "guide"; id: string; title: string; href: string; subtitle?: string;
  searchText: string; filters: Record<string, string[]>; cells: ReactNode[]; checkBlocks?: Array<"fees" | "eligibility" | "curriculum">;
};
export type ListFilter = { key: string; label: string; options: Array<{ value: string; label: string }> };

type Plan = { kind: string; id: string; label: string; will: string | null; skip: string | null };
type Result = { kind: string; id: string; label: string; ok: boolean; message: string };

const ACTION_LABEL: Record<ListAction, string> = { publish: "Publish", unpublish: "Unpublish", discard: "Discard drafts", verify: "Mark verified", check: "Check sources" };
const PAGE_SIZE = 25;

// Lists (plan Q5, Q10): search, filters and paging, kept in the address so a filtered view can be
// bookmarked; checkboxes and bulk actions. Every bulk action shows what it will do and asks once.
export function CmsBulkList({ rows, filters, columns, actions, initial, noun, empty }: {
  rows: ListRow[]; filters: ListFilter[]; columns: string[]; actions: ListAction[];
  initial: Record<string, string>; noun: [string, string]; empty: ReactNode;
}) {
  const router = useRouter();
  const [query, setQuery] = useState(initial.q || "");
  const [chosen, setChosen] = useState<Record<string, string>>(() => Object.fromEntries(filters.map(filter => [filter.key, initial[filter.key] || ""])));
  const [page, setPage] = useState(Math.max(1, Number(initial.page) || 1));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [action, setAction] = useState<ListAction | null>(null);
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [results, setResults] = useState<Result[] | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");

  const visible = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter(row => words.every(word => row.searchText.toLowerCase().includes(word))
      && Object.entries(chosen).every(([key, value]) => !value || (row.filters[key] || []).includes(value)));
  }, [rows, query, chosen]);
  const pages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const shown = visible.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const key = (row: { kind: string; id: string }) => `${row.kind}:${row.id}`;
  const selectedRows = rows.filter(row => selected.has(key(row)));

  useEffect(() => {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    for (const [name, value] of Object.entries(chosen)) if (value) params.set(name, value);
    if (current > 1) params.set("page", String(current));
    const next = `${window.location.pathname}${params.size ? `?${params}` : ""}`;
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(null, "", next);
  }, [query, chosen, current]);

  function toggle(row: ListRow) {
    setSelected(previous => { const next = new Set(previous); if (next.has(key(row))) next.delete(key(row)); else next.add(key(row)); return next; });
  }
  const allShownSelected = shown.length > 0 && shown.every(row => selected.has(key(row)));
  function toggleAll() {
    setSelected(previous => { const next = new Set(previous); for (const row of visible) { if (allShownSelected) next.delete(key(row)); else next.add(key(row)); } return next; });
  }

  async function start(next: ListAction) {
    setAction(next); setPlans(null); setResults(null); setConfirmed(false); setError(""); setProgress("");
    if (next === "check") { setPlans(selectedRows.map(row => ({ kind: row.kind, id: row.id, label: row.title, will: row.checkBlocks?.length ? `Check ${row.checkBlocks.join(", ")} against the official page.` : null, skip: row.checkBlocks?.length ? null : "No official source link yet." }))); return; }
    setBusy(true);
    try {
      const response = await fetch("/api/admin/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: next, preview: true, items: selectedRows.map(row => ({ kind: row.kind, id: row.id })) }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Couldn't prepare this action.");
      setPlans(result.plans);
    } catch (err) { setError(err instanceof TypeError ? "Connection lost. Try again." : (err as Error).message); }
    finally { setBusy(false); }
  }

  async function run() {
    if (!action || !plans) return;
    setBusy(true); setError("");
    try {
      if (action === "check") {
        const out: Result[] = [];
        const todo = selectedRows.filter(row => row.checkBlocks?.length);
        for (const [index, row] of todo.entries()) {
          for (const block of row.checkBlocks || []) {
            setProgress(`Checking ${index + 1} of ${todo.length}: ${row.title} (${block})…`);
            const response = await fetch("/api/admin/facts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "CHECK", courseId: row.id, block }) });
            const result = await response.json().catch(() => ({}));
            out.push({ kind: row.kind, id: `${row.id}:${block}`, label: `${row.title} · ${block}`, ok: response.ok && result.result !== "DIFFERENT" && result.result !== "UNREACHABLE", message: response.ok ? `${result.result === "MATCH" ? "Matches" : result.result === "DIFFERENT" ? "Differs" : result.result === "REVIEW" ? "Check by hand" : "Couldn't check"}: ${result.findings?.message || ""}` : result.error || "Failed." });
          }
        }
        setResults(out); setProgress("");
      } else {
        const response = await fetch("/api/admin/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, items: plans.filter(plan => !plan.skip).map(plan => ({ kind: plan.kind, id: plan.id })), ...(action === "verify" ? { confirmedSources: confirmed } : {}) }) });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || "That didn't work.");
        setResults([...result.results, ...plans.filter(plan => plan.skip).map(plan => ({ kind: plan.kind, id: plan.id, label: plan.label, ok: false, message: `Skipped: ${plan.skip}` }))]);
      }
      setSelected(new Set());
      router.refresh();
    } catch (err) { setError(err instanceof TypeError ? "Connection lost. Some items may have been done; check the list." : (err as Error).message); }
    finally { setBusy(false); }
  }

  const ready = plans?.filter(plan => !plan.skip) || [];
  const close = () => { if (!busy) { setAction(null); setPlans(null); setResults(null); } };
  const filtered = query || Object.values(chosen).some(Boolean);

  return <div className="cms-list">
    <form className="cms-list-filters card" role="search" aria-label={`Find ${noun[1]}`} onSubmit={event => event.preventDefault()}>
      <div className="field cms-list-search"><label htmlFor="list-search">Search</label><input id="list-search" type="search" value={query} placeholder={`Name or ID`} onChange={event => { setQuery(event.target.value); setPage(1); }} /></div>
      {filters.map(filter => <div className="field" key={filter.key}><label htmlFor={`filter-${filter.key}`}>{filter.label}</label>
        <select id={`filter-${filter.key}`} value={chosen[filter.key]} onChange={event => { setChosen(previous => ({ ...previous, [filter.key]: event.target.value })); setPage(1); }}>
          <option value="">All</option>{filter.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select></div>)}
      {filtered ? <button type="button" className="btn ghost" onClick={() => { setQuery(""); setChosen(Object.fromEntries(filters.map(filter => [filter.key, ""]))); setPage(1); }}>Clear</button> : null}
    </form>

    <div className="cms-bulk-bar" role="region" aria-label="Bulk actions" data-active={selected.size > 0}>
      <span role="status">{selected.size ? `${selected.size} selected` : `${visible.length} ${visible.length === 1 ? noun[0] : noun[1]}${filtered ? " match" : ""}`}</span>
      {selected.size ? <>
        {actions.map(item => <button key={item} type="button" className={`btn ${item === "publish" ? "primary" : "ghost"}`} onClick={() => start(item)} disabled={busy}>{ACTION_LABEL[item]}</button>)}
        <button type="button" className="btn ghost" onClick={() => setSelected(new Set())}>Clear selection</button>
      </> : <span className="admin-muted">Tick rows to publish, verify or unpublish several at once.</span>}
    </div>
    {error && !action ? <p role="alert" className="admin-error">{error}</p> : null}

    {visible.length ? <div className="card admin-table-region"><table className="checklist-table cms-table">
      <caption className="sr-only">{noun[1]}</caption>
      <thead><tr>
        <th scope="col" className="cms-check-cell"><input type="checkbox" aria-label={allShownSelected ? "Unselect all matching" : `Select all ${visible.length} matching`} checked={allShownSelected} onChange={toggleAll} /></th>
        {columns.map(column => <th scope="col" key={column}>{column}</th>)}
      </tr></thead>
      <tbody>{shown.map(row => <tr key={key(row)} data-selected={selected.has(key(row))}>
        <td className="cms-check-cell"><input type="checkbox" aria-label={`Select ${row.title}`} checked={selected.has(key(row))} onChange={() => toggle(row)} /></td>
        <th scope="row"><Link href={row.href}>{row.title}</Link>{row.subtitle ? <small>{row.subtitle}</small> : null}</th>
        {row.cells.map((cell, index) => <td key={index}>{cell}</td>)}
      </tr>)}</tbody>
    </table></div> : <section className="card admin-detail-card">{filtered ? <><h2>Nothing matches</h2><p>Try another search or clear the filters.</p></> : empty}</section>}
    {pages > 1 ? <nav className="source-import-pagination" aria-label="Pages">
      <button type="button" className="btn ghost" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</button>
      <span>Page {current} of {pages}</span>
      <button type="button" className="btn ghost" disabled={current === pages} onClick={() => setPage(current + 1)}>Next</button>
    </nav> : null}

    <CmsDialog open={Boolean(action)} title={results ? `${ACTION_LABEL[action || "publish"]}: done` : `${ACTION_LABEL[action || "publish"]} ${selected.size} ${selected.size === 1 ? noun[0] : noun[1]}?`}
      confirmLabel={action ? `${ACTION_LABEL[action]} ${ready.length}` : ""} tone={action === "unpublish" || action === "discard" ? "danger" : "primary"} busy={busy}
      confirmDisabled={!ready.length || (action === "verify" && !confirmed)} onClose={close} onConfirm={results || !plans ? undefined : run}>
      {error ? <p role="alert" className="admin-error">{error}</p> : null}
      {!plans && busy ? <p role="status">Checking what will change…</p> : null}
      {progress ? <p role="status">{progress}</p> : null}
      {results ? <>
        <p role="status">{results.filter(result => result.ok).length} done, {results.filter(result => !result.ok).length} not done.</p>
        <ul className="cms-plan-list">{results.map(result => <li key={`${result.kind}:${result.id}`} data-ok={result.ok}><strong>{result.label}</strong><span>{result.message}</span></li>)}</ul>
      </> : plans ? <>
        <p>{ready.length ? `${ready.length} will change:` : "Nothing selected can be changed this way."}</p>
        <ul className="cms-plan-list">{plans.map(plan => <li key={`${plan.kind}:${plan.id}`} data-ok={!plan.skip}><strong>{plan.label}</strong><span>{plan.skip ? `Skipped: ${plan.skip}` : plan.will}</span></li>)}</ul>
        {action === "verify" && ready.length ? <label className="admin-check"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />I checked these facts against the official university pages today.</label> : null}
        {action === "publish" && ready.length ? <p className="admin-muted">Each one is checked before it goes live; anything that would break a page is skipped and reported.</p> : null}
      </> : null}
    </CmsDialog>
  </div>;
}
