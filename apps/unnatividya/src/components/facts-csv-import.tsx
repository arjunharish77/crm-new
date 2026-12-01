"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type Change = { column: string; label: string; before: string; after: string };
type Row = { line: number; courseId: string; name: string; changes: Change[]; errors: string[] };

// Import the fees and eligibility sheet (plan Q8): every difference is shown before anything is
// saved, and changes are saved as drafts, to publish afterwards.
export function FactsCsvImport() {
  const router = useRouter();
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const changed = rows?.filter(row => row.changes.length && !row.errors.length) || [];
  const problems = rows?.filter(row => row.errors.length) || [];

  async function post(body: unknown) {
    const response = await fetch("/api/admin/facts-csv", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "That didn't work.");
    return result;
  }
  async function choose(file: File | undefined) {
    setRows(null); setMessage(null);
    if (!file) return;
    if (file.size > 2_000_000) { setMessage({ text: "That file is over 2 MB. Export a fresh sheet and edit that.", error: true }); return; }
    const text = await file.text();
    setCsv(text); setFileName(file.name); setBusy(true);
    try { setRows((await post({ csv: text, preview: true })).results); }
    catch (error) { setMessage({ text: error instanceof TypeError ? "Connection lost. Try again." : (error as Error).message, error: true }); }
    finally { setBusy(false); }
  }
  async function save() {
    setBusy(true); setMessage(null);
    try {
      const result = await post({ csv, preview: false, courseIds: changed.map(row => row.courseId) });
      setMessage({ text: `${result.saved.length} course draft${result.saved.length === 1 ? "" : "s"} saved. Open Courses → “Has a draft” to check and publish them.`, error: false });
      setRows(null); setCsv(""); setFileName("");
      router.refresh();
    } catch (error) { setMessage({ text: error instanceof TypeError ? "Connection lost. Check Courses before retrying." : (error as Error).message, error: true }); }
    finally { setBusy(false); }
  }
  return <div className="cms-csv-import">
    <div className="field"><label htmlFor="facts-csv-file">Upload the edited sheet (CSV)</label>
      <input id="facts-csv-file" type="file" accept=".csv,text/csv" disabled={busy} onChange={event => void choose(event.target.files?.[0])} />
      <small>Save it from Excel or Google Sheets as “CSV”. Don&apos;t change the course_id column.</small></div>
    {busy && !rows ? <p role="status">Comparing {fileName} with the CMS…</p> : null}
    {message ? <p role={message.error ? "alert" : "status"} className={message.error ? "admin-error" : "admin-success"}>{message.text}</p> : null}
    {rows ? <section aria-labelledby="csv-preview-heading">
      <h3 id="csv-preview-heading">{fileName}: {changed.length} course{changed.length === 1 ? "" : "s"} changed{problems.length ? `, ${problems.length} with problems` : ""}</h3>
      {problems.length ? <div className="admin-error" role="alert"><p>Fix these rows in the sheet and upload it again. Nothing is saved while any row has a problem.</p>
        <ul>{problems.map(row => <li key={row.line}><strong>Line {row.line} ({row.name || row.courseId}):</strong> {row.errors.join(" ")}</li>)}</ul></div> : null}
      {changed.length ? <div className="admin-table-region"><table className="admin-mini-table cms-csv-table"><caption className="sr-only">Changes in the sheet</caption>
        <thead><tr><th scope="col">Course</th><th scope="col">Field</th><th scope="col">Now</th><th scope="col">In the sheet</th></tr></thead>
        <tbody>{changed.flatMap(row => row.changes.map((change, index) => <tr key={`${row.courseId}-${change.column}`}>
          {index === 0 ? <th scope="rowgroup" rowSpan={row.changes.length}>{row.name}</th> : null}
          <td>{change.label}</td><td>{change.before || "—"}</td><td><strong>{change.after || "(removed)"}</strong></td>
        </tr>))}</tbody></table></div> : !problems.length ? <p>Nothing in the sheet differs from the CMS.</p> : null}
      <div className="article-editor-actions">
        <button type="button" className="btn primary" disabled={busy || !changed.length || problems.length > 0} onClick={save}>{busy ? "Saving…" : `Save ${changed.length} as draft${changed.length === 1 ? "" : "s"}`}</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => { setRows(null); setCsv(""); setFileName(""); }}>Cancel</button>
      </div>
    </section> : null}
  </div>;
}
