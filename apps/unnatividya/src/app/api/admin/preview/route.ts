import { NextResponse } from "next/server";
import { draftMode } from "next/headers";
import { z } from "zod";
import { getAdminSession } from "@/lib/admin-auth";
import { loadPreviewSnapshot, PREVIEW_COOKIE } from "@/lib/catalog-preview";
import { entityTypeSchema } from "@/lib/catalog-revisions";
import { pool } from "@/lib/db";

// Preview a course or university with all saved drafts (plan Q5). The preview is checked first;
// a draft that would break the page is reported here instead of opening a broken page.
const schema = z.object({ entityType: entityTypeSchema, entityId: z.string().min(1).max(200) }).strict();

export async function POST(request: Request) {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "Sign in to the CMS again." }, { status: 401 });
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const { entityType, entityId } = parsed.data;
  const loaded = await loadPreviewSnapshot(pool, { type: entityType, id: entityId });
  const { snapshot, issues } = loaded;
  if (!snapshot || "previewFailed" in loaded) return NextResponse.json({ error: "The preview can't open: this draft isn't complete yet. Fill in these fields and save:", details: issues.slice(0, 8).map(issue => `${issue.field}: ${issue.message}`) }, { status: 409 });
  const record = entityType === "course" ? snapshot.courses.find(course => course.id === entityId) : snapshot.universities.find(university => university.id === entityId);
  if (!record) return NextResponse.json({ error: "This record is unpublished (taken off the site), so it can't be previewed. Publish it to show it again." }, { status: 409 });
  (await draftMode()).enable();
  const response = NextResponse.json({ url: `/${entityType === "course" ? "courses" : "universities"}/${record.slug}` });
  response.cookies.set(PREVIEW_COOKIE, `${entityType}:${entityId}`, { path: "/", sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 60 * 60 * 8 });
  return response;
}
