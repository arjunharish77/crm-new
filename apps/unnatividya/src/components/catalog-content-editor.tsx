"use client";
import { loadPreparedFeeCorrection, type PreparedFeeCorrection } from "@/lib/prepared-fee-correction";
import { formatCategoryFee, loadPreparedCategoryFees, type PreparedCategoryFees } from "@/lib/prepared-category-fees";
import { loadPreparedRecognition, type PreparedRecognition } from "@/lib/prepared-recognition";
import { PreparedEligibilityPanel } from "@/components/prepared-eligibility-panel";
import type { PreparedEligibility } from "@/lib/prepared-eligibility";
import type { PreparedEligibilityRules } from "@/lib/prepared-eligibility-rules";
import { EligibilityRuleEditor } from "@/components/eligibility-rule-editor";
import { useState } from "react";
import { isSaarcRow, SAARC_CATEGORY } from "@/lib/fee-group";
import { loadPreparedCurriculum, type PreparedCurriculumDraft } from "@/lib/prepared-curriculum";
import { loadPreparedProgramDetails, type PreparedProgramDetails } from "@/lib/prepared-program-details";
import { updateEditorialField } from "@/lib/catalog-editor";
import type { CatalogEntityType } from "@/lib/catalog-revisions";

// One-person CMS (plan Q9): every field of a course or university is a labelled form field,
// grouped by tab. Nothing is edited as JSON; the raw record is only shown read-only (Sources tab).
export type EditorSection = "overview" | "fees" | "eligibility" | "curriculum" | "faqs" | "sources";

export type PreparedDrafts = {
  curriculumDraft?: PreparedCurriculumDraft; programDetailsDraft?: PreparedProgramDetails; feeCorrection?: PreparedFeeCorrection;
  categoryFeeDraft?: PreparedCategoryFees; recognitionDraft?: PreparedRecognition; eligibilityDraft?: PreparedEligibility; eligibilityRuleDraft?: PreparedEligibilityRules;
};

export function CatalogContentEditor({ entityType, section, value, onChange, disabled, universities = [], slugLocked = false, allowIncomplete = false, prepared = {} }: {
  entityType: CatalogEntityType; section: EditorSection; value: string; onChange: (value: string) => void; disabled: boolean;
  universities?: Array<{ id: string; name: string }>; slugLocked?: boolean; allowIncomplete?: boolean; prepared?: PreparedDrafts;
}) {
  const { curriculumDraft, programDetailsDraft, feeCorrection, categoryFeeDraft, recognitionDraft, eligibilityDraft, eligibilityRuleDraft } = prepared;
  const [loaded, setLoaded] = useState<Record<string, boolean>>({});
  const markLoaded = (key: string) => setLoaded(current => ({ ...current, [key]: true }));
  let content: Record<string, unknown> = {}; let error = "";
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) error = "This record's data has an unexpected structure. Ask the developer to repair it; the Technical data panel on the Sources tab shows it.";
    else content = parsed;
  } catch { error = "This record's data couldn't be read. Reload the page."; }
  if (error) return <p role="alert" className="admin-error">{error}</p>;
  const data = (content.data || {}) as Record<string, unknown>;
  const update = (key: string, next: unknown, nested = false) => onChange(JSON.stringify(updateEditorialField(content, key, next, nested), null, 2));
  const setData = (key: string, next: unknown) => {
    const nextData = { ...data };
    if (next === undefined || next === "" || (Array.isArray(next) && !next.length)) delete nextData[key]; else nextData[key] = next;
    onChange(JSON.stringify({ ...content, data: nextData }, null, 2));
  };
  const required = (key: string) => !allowIncomplete || ["name", "short_name", "stream"].includes(key);

  function field(key: string, label: string, options: { nested?: boolean; multiline?: boolean; number?: boolean; decimal?: boolean; required?: boolean; hint?: string; disabled?: boolean } = {}) {
    const current = (options.nested ? data : content)[key]; const id = `editor-${key}`;
    const props = { id, value: current == null ? "" : String(current), required: options.required && required(key), disabled: disabled || options.disabled, "aria-describedby": options.hint ? `${id}-hint` : undefined,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const raw = event.target.value;
        const next = options.number || options.decimal ? (raw === "" ? (options.nested ? undefined : null) : Number(raw)) : raw;
        if (options.nested && next === undefined) setData(key, undefined); else update(key, next, options.nested);
      } };
    return <div className={`field ${options.multiline ? "admin-span-2" : ""}`} key={key}><label htmlFor={id}>{label}</label>
      {options.multiline ? <textarea {...props} rows={4} /> : <input {...props} type={options.number || options.decimal ? "number" : "text"} min={options.number || options.decimal ? 0 : undefined} step={options.decimal ? "0.1" : options.number ? 1 : undefined} />}
      {options.hint ? <small id={`${id}-hint`}>{options.hint}</small> : null}
    </div>;
  }
  function list(key: string, label: string, hint: string) {
    const current = Array.isArray(data[key]) ? (data[key] as unknown[]).map(String).join("\n") : "";
    return <div className="field admin-span-2" key={key}><label htmlFor={`editor-${key}`}>{label}</label><textarea id={`editor-${key}`} rows={4} value={current} disabled={disabled} aria-describedby={`editor-${key}-hint`} onChange={event => update(key, event.target.value.split(/\r?\n/), true)} /><small id={`editor-${key}-hint`}>{hint}</small></div>;
  }
  // Rows of fixed columns: arrays of strings ([label, value]) or objects ({ title, note }).
  function rows(key: string, label: string, columns: Array<string | [string, string]>, options: { hint?: string; multiline?: number[] } = {}) {
    const keys = columns.map(column => Array.isArray(column) ? column[0] : null);
    const labels = columns.map(column => Array.isArray(column) ? column[1] : column);
    const objects = keys.every(Boolean);
    const current = Array.isArray(data[key]) ? data[key] as unknown[] : [];
    const cell = (row: unknown, j: number) => objects ? String((row as Record<string, unknown>)?.[keys[j]!] ?? "") : Array.isArray(row) ? String(row[j] ?? "") : "";
    const replace = (index: number, column: number, next: string) => update(key, current.map((row, i) => i !== index ? row : objects ? { ...(row as object), [keys[column]!]: next } : labels.map((_, j) => j === column ? next : cell(row, j))), true);
    const move = (index: number, offset: number) => { const next = [...current]; [next[index], next[index + offset]] = [next[index + offset], next[index]]; update(key, next, true); };
    return <section className="editor-rows admin-span-2" aria-label={label} key={key}><h4>{label}</h4>
      {options.hint ? <p className="admin-muted">{options.hint}</p> : null}
      {!current.length ? <p className="admin-muted">None yet.</p> : null}
      {current.map((row, index) => <div className="editor-row" key={index}>
        {labels.map((column, j) => {
          const id = `editor-${key}-${index}-${j}`;
          return <div className={`field ${options.multiline?.includes(j) ? "editor-row-wide" : ""}`} key={column}><label htmlFor={id}>{column} {index + 1}</label>
            {options.multiline?.includes(j) ? <textarea id={id} rows={3} value={cell(row, j)} disabled={disabled} onChange={event => replace(index, j, event.target.value)} /> : <input id={id} value={cell(row, j)} disabled={disabled} onChange={event => replace(index, j, event.target.value)} />}
          </div>;
        })}
        <div className="editor-row-actions">
          <button type="button" className="btn ghost" disabled={disabled || index === 0} aria-label={`Move ${label.toLowerCase()} ${index + 1} up`} onClick={() => move(index, -1)}>Up</button>
          <button type="button" className="btn ghost" disabled={disabled || index === current.length - 1} aria-label={`Move ${label.toLowerCase()} ${index + 1} down`} onClick={() => move(index, 1)}>Down</button>
          <button type="button" className="btn ghost" disabled={disabled} aria-label={`Remove ${label.toLowerCase()} ${index + 1}`} onClick={() => update(key, current.filter((_, i) => i !== index), true)}>Remove</button>
        </div>
      </div>)}
      <button type="button" className="btn ghost" disabled={disabled} onClick={() => update(key, [...current, objects ? Object.fromEntries(keys.map(k => [k!, ""])) : labels.map(() => "")], true)}>Add {label.toLowerCase().replace(/s$/, "")}</button>
    </section>;
  }
  function categoryFeesEditor() {
    const current = data.categoryFees && typeof data.categoryFees === "object" && !Array.isArray(data.categoryFees) ? data.categoryFees as Record<string, unknown> : null;
    const feeRows = Array.isArray(current?.rows) ? current!.rows as Array<Record<string, unknown>> : [];
    const save = (next: Record<string, unknown> | null) => setData("categoryFees", next && Array.isArray(next.rows) && next.rows.length ? next : undefined);
    const base = () => current || { checkedAt: new Date().toISOString().slice(0, 10), sourceUrl: "", sourceLabel: "", rows: [] };
    const editRow = (index: number, key: string, next: unknown) => save({ ...base(), rows: feeRows.map((row, i) => i === index ? { ...row, [key]: next } : row) });
    const num = (raw: string) => raw === "" ? null : Number(raw);
    return <section className="editor-rows admin-span-2" aria-label="Fee table by applicant group"><h4>Fee table by applicant group</h4>
      <p>Tuition per applicant group, in the university&apos;s own currency, from an official page or prospectus. The Indian applicants&apos; (INR) total must match the total fee above. Visitors outside India see the NRI or international row. Visitors from Nepal, Bhutan, Bangladesh and Sri Lanka see their own INR row when you add one; until then they see the NRI or international row.</p>
      {current ? <div className="editor-row">
        <div className="field"><label htmlFor="editor-cf-source">Official source URL</label><input id="editor-cf-source" type="url" value={String(current.sourceUrl ?? "")} disabled={disabled} onChange={event => save({ ...base(), sourceUrl: event.target.value })} placeholder="https://…" /></div>
        <div className="field"><label htmlFor="editor-cf-label">Source label</label><input id="editor-cf-label" value={String(current.sourceLabel ?? "")} disabled={disabled} onChange={event => save({ ...base(), sourceLabel: event.target.value })} placeholder="Program fee tab, read 30 November 2026" /></div>
      </div> : null}
      {feeRows.map((row, index) => <div className="editor-row" key={index}>
        <div className="field"><label htmlFor={`editor-cf-${index}-category`}>Applicant group {index + 1}</label><input id={`editor-cf-${index}-category`} value={String(row.category ?? "")} disabled={disabled} onChange={event => editRow(index, "category", event.target.value)} placeholder="International applicants" /></div>
        <div className="field"><label htmlFor={`editor-cf-${index}-currency`}>Currency {index + 1}</label><select id={`editor-cf-${index}-currency`} value={String(row.currency ?? "USD")} disabled={disabled} onChange={event => editRow(index, "currency", event.target.value)}><option value="INR">INR (₹)</option><option value="USD">USD (US$)</option></select></div>
        <div className="field"><label htmlFor={`editor-cf-${index}-total`}>Total {index + 1}</label><input id={`editor-cf-${index}-total`} type="number" min={1} step={1} value={row.total == null ? "" : String(row.total)} disabled={disabled} onChange={event => editRow(index, "total", num(event.target.value))} /></div>
        <div className="field"><label htmlFor={`editor-cf-${index}-semester`}>Per semester {index + 1}</label><input id={`editor-cf-${index}-semester`} type="number" min={1} step={1} value={row.perSemester == null ? "" : String(row.perSemester)} disabled={disabled} onChange={event => editRow(index, "perSemester", num(event.target.value))} /></div>
        <div className="field"><label htmlFor={`editor-cf-${index}-semesters`}>Semesters {index + 1}</label><input id={`editor-cf-${index}-semesters`} type="number" min={1} step={1} value={row.semesters == null ? "" : String(row.semesters)} disabled={disabled} onChange={event => editRow(index, "semesters", num(event.target.value))} /></div>
        <div className="editor-row-actions"><button type="button" className="btn ghost" disabled={disabled} aria-label={`Remove fee row ${index + 1}`} onClick={() => save({ ...base(), rows: feeRows.filter((_, i) => i !== index) })}>Remove</button></div>
      </div>)}
      <div className="editor-row-buttons">
        <button type="button" className="btn ghost" disabled={disabled} onClick={() => save({ ...base(), rows: [...feeRows, { category: "", currency: "USD", total: null, perSemester: null, semesters: null }] })}>Add fee row</button>
        {feeRows.some(row => isSaarcRow({ category: String(row.category ?? "") })) ? null : <button type="button" className="btn ghost" disabled={disabled} onClick={() => save({ ...base(), rows: [...feeRows, { category: SAARC_CATEGORY, currency: "INR", total: null, perSemester: null, semesters: feeRows.find(row => row.currency === "INR")?.semesters ?? null }] })}>Add fee for Nepal, Bhutan, Bangladesh, Sri Lanka</button>}
      </div>
    </section>;
  }
  // Confirmed intakes only: each one stops showing the day after its application deadline.
  function intakes() {
    const current = Array.isArray(data.intakes) ? data.intakes as Array<Record<string, unknown>> : [];
    const columns: Array<[string, string, string]> = [["label", "Intake name", "text"], ["applicationDeadline", "Apply by", "date"], ["sourceUrl", "Official source URL", "url"], ["checkedAt", "Checked on", "date"]];
    const edit = (index: number, key: string, next: string) => update("intakes", current.map((row, i) => i === index ? { ...row, [key]: next } : row), true);
    return <section className="editor-rows admin-span-2" aria-label="Confirmed intakes"><h4>Confirmed intakes</h4>
      <p>Add an intake only when the university has published it. Without one, the course page says the next intake is not yet announced.</p>
      {current.map((row, index) => <div className="editor-row" key={index}>
        {columns.map(([key, label, type]) => <div className="field" key={key}><label htmlFor={`editor-intake-${index}-${key}`}>{label} {index + 1}</label><input id={`editor-intake-${index}-${key}`} type={type} value={String(row[key] ?? "")} required disabled={disabled} onChange={event => edit(index, key, event.target.value)} /></div>)}
        <div className="editor-row-actions"><button type="button" className="btn ghost" disabled={disabled} aria-label={`Remove intake ${index + 1}`} onClick={() => update("intakes", current.filter((_, i) => i !== index), true)}>Remove</button></div>
      </div>)}
      <button type="button" className="btn ghost" disabled={disabled} onClick={() => update("intakes", [...current, { label: "", applicationDeadline: "", sourceUrl: "", checkedAt: "" }], true)}>Add intake</button>
    </section>;
  }
  function curriculum() {
    const terms = Array.isArray(data.curriculum) ? data.curriculum as Array<Record<string, unknown>> : [];
    const malformed = (data.curriculum !== undefined && !Array.isArray(data.curriculum)) || terms.some(term => !term || typeof term !== "object" || Array.isArray(term) || typeof term.term !== "string" || !Array.isArray(term.subjects) || term.subjects.some(subject => typeof subject !== "string"));
    if (malformed) return <p className="admin-error" role="alert">The curriculum has an unexpected structure. Ask the developer to repair it.</p>;
    const edit = (index: number, key: string, next: unknown) => update("curriculum", terms.map((term, i) => i === index ? { ...term, [key]: next } : term), true);
    const move = (index: number, offset: number) => { const next = [...terms]; [next[index], next[index + offset]] = [next[index + offset], next[index]]; update("curriculum", next, true); };
    return <fieldset className="admin-form-grid admin-catalog-fields"><legend>Curriculum</legend>
      {curriculumDraft ? <div className="admin-notice admin-span-2">
        <strong>Prepared semester overview</strong>
        <p>Source checked {curriculumDraft.checkedAt}. {curriculumDraft.scope}</p>
        <a href={curriculumDraft.sourceUrl} target="_blank" rel="noopener noreferrer">Open official program source</a>
        {curriculumDraft.notes.map(note => <p key={note}>{note}</p>)}
        <details><summary>Preview prepared outline</summary>{curriculumDraft.curriculum.map(term => <div key={term.term}><h4>{term.term}</h4><ul>{term.subjects.map((subject, index) => <li key={index}>{subject}</li>)}</ul></div>)}</details>
        <p>Loading replaces the outline in your unsaved changes and adds its source link. It doesn&apos;t save, publish or verify it.</p>
        <button type="button" className="btn ghost" disabled={disabled || loaded.curriculum} onClick={() => { onChange(JSON.stringify(loadPreparedCurriculum(content, curriculumDraft), null, 2)); markLoaded("curriculum"); }}>Load prepared outline</button>
        {loaded.curriculum ? <p role="status">Outline loaded. Review all {curriculumDraft.curriculum.length} terms, then save the draft.</p> : null}
      </div> : null}
      <p className="admin-span-2">Use the official syllabus and keep its semester order. Editing the outline marks it as needing a check.</p>
      {!terms.length ? <p className="admin-span-2">No curriculum sections yet. Add a semester or term to start.</p> : null}
      {terms.map((term, index) => <section className="editor-curriculum-term admin-span-2" key={index} aria-label={`Curriculum section ${index + 1}`}>
        <div className="field"><label htmlFor={`editor-term-${index}`}>Semester or term {index + 1}</label><input id={`editor-term-${index}`} value={term.term as string} required disabled={disabled} onChange={event => edit(index, "term", event.target.value)} /></div>
        <div className="field"><label htmlFor={`editor-subjects-${index}`}>Subjects for section {index + 1}</label><textarea id={`editor-subjects-${index}`} value={(term.subjects as string[]).join("\n")} rows={4} required disabled={disabled} aria-describedby="curriculum-subjects-hint" onChange={event => edit(index, "subjects", event.target.value.split(/\r?\n/))} /></div>
        <div className="editor-term-actions">
          <button type="button" className="btn ghost" disabled={disabled || index === 0} aria-label={`Move curriculum section ${index + 1} up`} onClick={() => move(index, -1)}>Move up</button>
          <button type="button" className="btn ghost" disabled={disabled || index === terms.length - 1} aria-label={`Move curriculum section ${index + 1} down`} onClick={() => move(index, 1)}>Move down</button>
          <button type="button" className="btn ghost" disabled={disabled} aria-label={`Remove curriculum section ${index + 1}`} onClick={() => update("curriculum", terms.filter((_, i) => i !== index), true)}>Remove</button>
        </div>
      </section>)}
      <small id="curriculum-subjects-hint" className="admin-span-2">One subject per line. Blank lines are removed when saving.</small>
      <div className="admin-span-2"><button type="button" className="btn ghost" disabled={disabled} onClick={() => update("curriculum", [...terms, { term: "", subjects: [] }], true)}>Add semester or term</button></div>
    </fieldset>;
  }
  function programDetails() {
    const labels = { study: "Classes and learning platform", assessment: "Assessment and exams", additionalCharges: "Charges beyond tuition", specialization: "Specialization choice" } as const;
    const current = data.programDetails && typeof data.programDetails === "object" && !Array.isArray(data.programDetails) ? data.programDetails as Record<string, unknown> : {};
    if (Object.values(current).some(block => !block || typeof block !== "object" || Array.isArray(block))) return <p className="admin-error" role="alert">Program detail blocks have an unexpected structure. Ask the developer to repair them.</p>;
    const edit = (key: keyof typeof labels, fieldName: string, next: unknown) => update("programDetails", { ...current, [key]: { ...(current[key] as Record<string, unknown> | undefined), [fieldName]: next } }, true);
    const remove = (key: keyof typeof labels) => { const next = { ...current }; delete next[key]; setData("programDetails", Object.keys(next).length ? next : undefined); };
    return <fieldset className="admin-form-grid admin-catalog-fields"><legend>Program-specific study and charges</legend>
      <p className="admin-span-2">Add only statements supported for this exact program. Each block needs its own official source, checked date and scope. Leave unknown details blank; the public page shows questions instead.</p>
      {programDetailsDraft ? <div className="admin-notice admin-span-2">
        <strong>Prepared program details</strong>
        <p>{Object.keys(programDetailsDraft.programDetails).length} sourced blocks are available. Loading copies them into your unsaved changes; it doesn&apos;t verify or publish them.</p>
        <ul>{programDetailsDraft.notes.map(note => <li key={note}>{note}</li>)}</ul>
        <button type="button" className="btn ghost" disabled={disabled || loaded.programDetails} onClick={() => { onChange(JSON.stringify(loadPreparedProgramDetails(content, programDetailsDraft), null, 2)); markLoaded("programDetails"); }}>Load prepared program details</button>
        {loaded.programDetails ? <p role="status">Details loaded. Compare each statement with its official page, then save the draft.</p> : null}
      </div> : null}
      {(Object.entries(labels) as Array<[keyof typeof labels, string]>).map(([key, label]) => {
        const block = current[key] as Record<string, unknown> | undefined;
        return block ? <section className="editor-curriculum-term admin-span-2" key={key} aria-label={label}>
          <h4>{label}</h4>
          <div className="field"><label htmlFor={`editor-program-${key}-scope`}>Applies to</label><input id={`editor-program-${key}-scope`} value={String(block.scope || "")} required disabled={disabled} onChange={event => edit(key, "scope", event.target.value)} /></div>
          <div className="field"><label htmlFor={`editor-program-${key}-date`}>Source checked</label><input id={`editor-program-${key}-date`} type="date" value={String(block.checkedAt || "")} required disabled={disabled} onChange={event => edit(key, "checkedAt", event.target.value)} /></div>
          <div className="field admin-span-2"><label htmlFor={`editor-program-${key}-source`}>Official source URL</label><input id={`editor-program-${key}-source`} type="url" value={String(block.sourceUrl || "")} required disabled={disabled} onChange={event => edit(key, "sourceUrl", event.target.value)} /></div>
          <div className="field admin-span-2"><label htmlFor={`editor-program-${key}-points`}>Points, one per line</label><textarea id={`editor-program-${key}-points`} rows={4} value={Array.isArray(block.points) ? block.points.join("\n") : ""} required disabled={disabled} onChange={event => edit(key, "points", event.target.value.split(/\r?\n/).map(point => point.trim()).filter(Boolean))} /></div>
          <button type="button" className="btn ghost" disabled={disabled} onClick={() => remove(key)}>Remove block</button>
        </section> : <div className="admin-span-2" key={key}><button type="button" className="btn ghost" disabled={disabled} onClick={() => update("programDetails", { ...current, [key]: { scope: "", checkedAt: "", sourceUrl: "", points: [] } }, true)}>Add {label.toLowerCase()}</button></div>;
      })}
    </fieldset>;
  }
  function recordFields() {
    return <>
      <div className="field"><label htmlFor="editor-slug">Page address (slug)</label><input id="editor-slug" value={String(content.slug ?? "")} pattern="[a-z0-9-]+" required disabled={disabled || slugLocked} aria-describedby="editor-slug-hint" onChange={event => update("slug", event.target.value)} /><small id="editor-slug-hint">{slugLocked ? "Locked because the page is live; changing it would break links." : "Lowercase words joined by hyphens."}</small></div>
      {entityType === "course" ? <>
        <div className="field"><label htmlFor="editor-university">University</label><select id="editor-university" value={String(content.university_id ?? "")} disabled={disabled} onChange={event => update("university_id", event.target.value)}>{universities.map(university => <option key={university.id} value={university.id}>{university.name}</option>)}</select></div>
        <div className="field"><label htmlFor="editor-level">Level</label><select id="editor-level" value={String(content.level ?? "UG")} disabled={disabled} onChange={event => update("level", event.target.value)}><option value="UG">Undergraduate (UG)</option><option value="PG">Postgraduate (PG)</option></select></div>
        <label className="admin-check field"><input type="checkbox" checked={content.ugc_approved === true} disabled={disabled} onChange={event => update("ugc_approved", event.target.checked)} />UGC approval confirmed for this program and admission session</label>
      </> : null}
    </>;
  }

  if (section === "overview") return <div className="catalog-content-editor">
    <fieldset className="admin-form-grid admin-catalog-fields"><legend>Basic details</legend>
      {field("name", entityType === "course" ? "Course name" : "University name", { required: true })}
      {field("short_name", "Short name", { required: true })}
      {recordFields()}
      {entityType === "course" ? <>
        {field("duration", "Duration", { required: true, hint: "The official duration, for example 24 months." })}
        {field("stream", "Stream", { required: true })}
        {field("overview", "Overview", { nested: true, multiline: true, hint: "Optional. A short paragraph for the course page." })}
        {field("weeklyHours", "Weekly study hours", { nested: true })}
        {field("credits", "Credits", { nested: true })}
        {list("specializations", "Specializations", "One specialization per line.")}
        {list("careerRoles", "Career roles", "One role per line. Keep unverified outcome claims out.")}
      </> : <>
        {field("city", "Location", { required: true })}
        {field("established", "Year established", { nested: true, number: true, required: true })}
        {field("about", "About the university", { nested: true, multiline: true, required: true })}
        {field("learners", "Learners", { nested: true, required: true, hint: "As published by the university, for example 1,00,000+." })}
        {field("feeFrom", "Fees from", { nested: true, required: true })}
        {field("placement", "Placement support (%)", { nested: true, decimal: true, required: true })}
        {field("avgPackage", "Average package", { nested: true, required: true })}
        {field("highestPackage", "Highest package", { nested: true, required: true })}
        {field("partners", "Hiring partners", { nested: true, number: true, required: true })}
        {list("approvals", "Approvals and recognition", "One item per line; check the regulator and admission cycle.")}
        {list("overview", "Overview paragraphs", "One paragraph per line.")}
        {list("placementSupport", "Placement support points", "One point per line.")}
      </>}
    </fieldset>
    {entityType === "course" ? <fieldset className="admin-form-grid admin-catalog-fields"><legend>Highlights</legend>{rows("highlights", "Highlights", ["Label", "Value"])}</fieldset> : <fieldset className="admin-form-grid admin-catalog-fields"><legend>Page sections</legend>
      {rows("factTiles", "Fact tiles", ["Label", "Value"])}
      {rows("rankings", "Rankings", [["title", "Ranking"], ["note", "Note"]])}
      {rows("admissionSteps", "Admission steps", [["title", "Step"], ["copy", "Description"]], { multiline: [1] })}
    </fieldset>}
    {entityType === "course" ? programDetails() : null}
    {entityType === "course" && recognitionDraft ? <fieldset className="admin-form-grid admin-catalog-fields"><legend>Recognition</legend>
      <div className="admin-notice admin-span-2">
        <strong>Prepared UGC-DEB {recognitionDraft.recognition.academicYear} result: {recognitionDraft.recognition.status === "listed" ? "listed" : "needs the awarding university confirmed"}</strong>
        <p>Checked {recognitionDraft.recognition.checkedAt} against the {recognitionDraft.recognition.listName}.</p>
        <dl className="admin-mini-list"><div><dt>Listed under</dt><dd>{recognitionDraft.recognition.listedUnder}</dd></div><div><dt>Programme as printed</dt><dd>{recognitionDraft.recognition.listedProgramme}</dd></div></dl>
        {recognitionDraft.recognition.note ? <p>{recognitionDraft.recognition.note}</p> : null}
        <a href={recognitionDraft.recognition.sourceUrl} target="_blank" rel="noopener noreferrer">Open the UGC-DEB list</a>
        <button type="button" className="btn ghost" disabled={disabled || loaded.recognition} onClick={() => { onChange(JSON.stringify(loadPreparedRecognition(content, recognitionDraft), null, 2)); markLoaded("recognition"); }}>Load recognition result</button>
        {loaded.recognition ? <p role="status">Recognition result loaded. Check the entry in the list, then save the draft.</p> : null}
      </div>
    </fieldset> : null}
  </div>;

  if (section === "fees") return <div className="catalog-content-editor">
    <fieldset className="admin-form-grid admin-catalog-fields"><legend>Fees and admission</legend>
      {feeCorrection ? <div className="admin-notice admin-span-2">
        <strong>Prepared fee correction</strong>
        <p>Source checked {feeCorrection.checkedAt}. Proposed total fee: ₹{feeCorrection.fee.toLocaleString("en-IN")}.</p>
        <a href={feeCorrection.sourceUrl} target="_blank" rel="noopener noreferrer">Open the official fee source</a>
        <ul>{feeCorrection.notes.map(note => <li key={note}>{note}</li>)}</ul>
        <button type="button" className="btn ghost" disabled={disabled || loaded.fee || content.fee_inr !== feeCorrection.expectedFee} onClick={() => { onChange(JSON.stringify(loadPreparedFeeCorrection(content, feeCorrection), null, 2)); markLoaded("fee"); }}>Load fee correction</button>
        {loaded.fee ? <p role="status">Fee correction loaded. Review the payment terms, then save the draft.</p> : content.fee_inr !== feeCorrection.expectedFee ? <p>The fee here already differs from this correction&apos;s starting value. Check the fee by hand.</p> : null}
      </div> : null}
      {categoryFeeDraft ? <div className="admin-notice admin-span-2">
        <strong>Prepared fee table</strong>
        <p>Checked {categoryFeeDraft.categoryFees.checkedAt} against the {categoryFeeDraft.categoryFees.sourceLabel} and the program fee tab.</p>
        <table className="admin-mini-table"><thead><tr><th scope="col">Applicant group</th><th scope="col">Total</th><th scope="col">Per semester</th></tr></thead>
          <tbody>{categoryFeeDraft.categoryFees.rows.map(row => <tr key={row.category}><th scope="row">{row.category}</th><td>{formatCategoryFee(row.currency, row.total)}</td><td>{formatCategoryFee(row.currency, row.perSemester)} × {row.semesters}</td></tr>)}</tbody></table>
        <a href={categoryFeeDraft.categoryFees.sourceUrl} target="_blank" rel="noopener noreferrer">Open the fee source</a>{" · "}<a href={categoryFeeDraft.programUrl} target="_blank" rel="noopener noreferrer">Open the program fee tab</a>
        <ul>{(categoryFeeDraft.categoryFees.notes || []).map(note => <li key={note}>{note}</li>)}</ul>
        <button type="button" className="btn ghost" disabled={disabled || loaded.category || content.fee_inr !== categoryFeeDraft.expectedFee} onClick={() => { onChange(JSON.stringify(loadPreparedCategoryFees(content, categoryFeeDraft), null, 2)); markLoaded("category"); }}>Load fee table</button>
        {loaded.category ? <p role="status">Fee table loaded. Check it against the prospectus, then save the draft.</p> : content.fee_inr !== categoryFeeDraft.expectedFee ? <p>The total fee differs from the prepared Indian fee. Fix the total fee first.</p> : null}
      </div> : null}
      <p className="admin-span-2">Use official fee information. Changing the total fee doesn&apos;t recalculate payment plans or highlights; check those below too.</p>
      {field("fee_inr", "Total fee for Indian applicants (₹)", { number: true, required: true })}
      {field("emi", "EMI information", { nested: true, required: true })}
      {field("applicationFee", "Application fee", { nested: true })}
      {field("lastAdmissionDate", "Admission deadline", { nested: true, hint: "Use a sourced date or say the current cycle needs checking." })}
      {categoryFeesEditor()}
      {rows("feePlans", "Payment plans", ["Plan name", "Total fee", "Payment terms"])}
      {rows("scholarships", "Scholarships", ["Scholarship", "Who qualifies", "Benefit"])}
      {intakes()}
    </fieldset>
  </div>;

  if (section === "eligibility") return <div className="catalog-content-editor">
    <fieldset className="admin-form-grid admin-catalog-fields"><legend>Eligibility</legend>
      {eligibilityDraft ? <PreparedEligibilityPanel draft={eligibilityDraft} content={content} onChange={onChange} disabled={disabled} /> : null}
      {field("eligibility", "Eligibility (shown on the course page)", { nested: true, multiline: true, required: true, hint: "Changing this text removes the checker rules below, so they can't contradict it." })}
    </fieldset>
    <EligibilityRuleEditor content={content} onChange={onChange} disabled={disabled} draft={eligibilityRuleDraft} />
  </div>;

  if (section === "curriculum") return <div className="catalog-content-editor">{curriculum()}</div>;

  if (section === "faqs") return <div className="catalog-content-editor">
    <fieldset className="admin-form-grid admin-catalog-fields"><legend>Frequently asked questions</legend>
      {rows("faqs", "Questions", ["Question", "Answer"], { multiline: [1], hint: "Shown on the page in this order." })}
    </fieldset>
    {entityType === "university" ? <fieldset className="admin-form-grid admin-catalog-fields"><legend>Scholarships</legend>{rows("scholarships", "Scholarships", ["Scholarship", "Who qualifies", "Benefit"])}</fieldset> : null}
  </div>;

  return <div className="catalog-content-editor">
    <fieldset className="admin-form-grid admin-catalog-fields"><legend>Sources</legend>
      <p className="admin-span-2">Changing curriculum, eligibility, specializations, career roles or the admission deadline marks that part as needing a check.</p>
      {list("sourceUrls", "Official source links", "One complete https:// link per line. Adding a link doesn't mark anything verified.")}
    </fieldset>
  </div>;
}
