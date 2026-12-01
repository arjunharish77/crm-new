"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// New course or university: the few fields that identify it. It starts unpublished; the rest is
// filled in on its page, then published there.
export function CatalogCreateForm({ entityType, universities = [] }: { entityType: "course" | "university"; universities?: { id: string; name: string }[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const missingUniversity = entityType === "course" && !universities.length;
  async function create(form: FormData) {
    if (busy || missingUniversity) return;
    setMessage("");
    const slug = String(form.get("slug") || "").trim();
    const text = (name: string) => String(form.get(name) || "").trim();
    const body = entityType === "course"
      ? { id: slug, slug, name: text("name"), shortName: text("shortName"), universityId: text("universityId"), level: text("level") || "UG", programType: "DEGREE", ugcApproved: false, stream: text("stream"), feeInr: null, duration: text("duration"), data: { sourceUrls: [], specializations: [], careerRoles: [] } }
      : { id: slug, slug, name: text("name"), shortName: text("shortName"), city: text("city"), data: { sourceUrls: [], approvals: [] } };
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/catalog/${entityType === "course" ? "courses" : "universities"}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Couldn't create it. Check the page address isn't already used.");
      router.push(`/admin/${entityType === "course" ? "courses" : "universities"}/${encodeURIComponent(result.id)}`);
    } catch (error) {
      setMessage(error instanceof TypeError ? "Connection lost. Check the list before retrying; it may have been created." : (error as Error).message);
      setBusy(false);
    }
  }
  return <form onSubmit={event => { event.preventDefault(); void create(new FormData(event.currentTarget)); }} className="admin-form-grid" aria-busy={busy}>
    <p className="admin-notice admin-span-2">It starts unpublished. You fill in the rest on its page, check it with Preview and publish it when ready.</p>
    {missingUniversity ? <p className="admin-error admin-span-2">Add a university first, then its courses.</p> : null}
    <fieldset className="admin-form-grid admin-catalog-fields admin-span-2" disabled={busy}>
      <legend>{entityType === "course" ? "New course" : "New university"}</legend>
      <div className="field"><label htmlFor="new-name">{entityType === "course" ? "Course name" : "University name"}</label><input id="new-name" name="name" required minLength={2} /></div>
      <div className="field"><label htmlFor="new-short">Short name</label><input id="new-short" name="shortName" required /></div>
      <div className="field"><label htmlFor="new-slug">Page address (slug)</label><input id="new-slug" name="slug" required minLength={2} pattern="[a-z0-9-]+" placeholder={entityType === "course" ? "mba-example" : "example-university"} aria-describedby="new-slug-help" /><small id="new-slug-help">Lowercase words joined by hyphens. It becomes the permanent ID and can&apos;t change once the page is live.</small></div>
      {entityType === "course" ? <>
        <div className="field"><label htmlFor="new-university">University</label><select id="new-university" name="universityId" required defaultValue=""><option value="" disabled>Choose a university</option>{universities.map(university => <option value={university.id} key={university.id}>{university.name}</option>)}</select></div>
        <div className="field"><label htmlFor="new-level">Level</label><select id="new-level" name="level" defaultValue="UG"><option value="UG">Undergraduate</option><option value="PG">Postgraduate</option></select></div>
        <div className="field"><label htmlFor="new-stream">Stream</label><input id="new-stream" name="stream" required minLength={2} placeholder="Management" /></div>
        <div className="field"><label htmlFor="new-duration">Duration</label><input id="new-duration" name="duration" placeholder="24 months" /></div>
      </> : <div className="field"><label htmlFor="new-city">Location</label><input id="new-city" name="city" /></div>}
    </fieldset>
    <button className="btn primary" disabled={busy || missingUniversity}>{busy ? "Creating…" : `Create ${entityType}`}</button>
    {message ? <p role="alert" className="admin-error admin-span-2">{message}</p> : null}
  </form>;
}
