import type { PoolClient } from "pg";
import { revisionContent } from "@/lib/catalog-revisions";
import { saveCatalogDraft, type Db } from "@/lib/cms-catalog";
import { applySheetRow, courseCsvRow, CSV_COLUMN_LABEL, CsvError, readSheet, toCsv, type CsvColumn } from "@/lib/facts-csv";
import { todayInIndia } from "@/lib/source-checks";

type CourseWorking = { id: string; universityName: string; content: Record<string, unknown>; draftVersion: number | null };

// Every course with the content the admin is working on: its draft if it has one, else live.
export async function workingCourses(db: Db) {
  const rows = (await db.query<{ id: string; snapshot: Record<string, unknown>; university_name: string | null; draft: Record<string, unknown> | null; version: number | null }>(`
    select c.id, to_jsonb(c) as snapshot, u.name as university_name, d.proposed_content as draft, d.version
    from course c left join university u on u.id=c.university_id
    left join catalog_working_draft d on d.entity_type='course' and d.entity_id=c.id
    order by u.name, c.name, c.id`)).rows;
  return rows.map(row => ({ id: row.id, universityName: row.university_name || row.snapshot.university_id as string, content: row.draft || revisionContent("course", row.snapshot), draftVersion: row.version })) as CourseWorking[];
}

export async function exportFactsCsv(db: Db) {
  return toCsv((await workingCourses(db)).map(course => courseCsvRow(course.id, course.universityName, course.content)));
}

export type ImportChange = { column: CsvColumn; label: string; before: string; after: string };
export type ImportRowResult = { line: number; courseId: string; name: string; changes: ImportChange[]; errors: string[] };

export async function planFactsImport(db: Db, csv: string) {
  const sheet = readSheet(csv);
  const courses = new Map((await workingCourses(db)).map(course => [course.id, course]));
  const today = todayInIndia();
  const results: ImportRowResult[] = [];
  const contents = new Map<string, Record<string, unknown>>();
  for (const { line, value } of sheet) {
    const course = courses.get(value.course_id);
    if (!course) { results.push({ line, courseId: value.course_id, name: value.course, changes: [], errors: [`No course has the ID "${value.course_id}". Don't change the course_id column.`] }); continue; }
    const original = courseCsvRow(course.id, course.universityName, course.content);
    const applied = applySheetRow(course.content, original, value, today);
    const changes = applied.changed.map(column => ({ column, label: CSV_COLUMN_LABEL[column], before: original[column], after: value[column] }));
    results.push({ line, courseId: course.id, name: String(course.content.name || course.id), changes, errors: applied.errors });
    if (changes.length && !applied.errors.length) contents.set(course.id, applied.content);
  }
  return { results, contents, courses };
}

// Saves every changed course as a draft. The list of changed courses must match the preview the
// admin saw; if the sheet or the CMS changed in between, nothing is saved.
export async function importFactsCsv(db: PoolClient, userId: string, csv: string, expectedIds: string[]) {
  const { results, contents, courses } = await planFactsImport(db, csv);
  if (results.some(result => result.errors.length)) throw new CsvError("Fix the rows with problems first; nothing was saved.");
  const ids = [...contents.keys()].sort();
  if (!ids.length) throw new CsvError("Nothing in the sheet differs from the CMS.");
  if (JSON.stringify(ids) !== JSON.stringify([...expectedIds].sort())) throw new CsvError("The CMS changed since the preview. Preview the sheet again.");
  for (const id of ids) {
    const changed = results.find(result => result.courseId === id)!.changes.map(change => change.label).join(", ");
    await saveCatalogDraft(db, userId, "course", id, { content: contents.get(id)!, version: courses.get(id)!.draftVersion, reason: `Imported from the fees and eligibility sheet: ${changed}.` });
  }
  return ids;
}
