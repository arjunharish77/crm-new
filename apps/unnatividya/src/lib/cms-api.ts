import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { getAdminSession, type AdminSession } from "@/lib/admin-auth";
import { ArticleError } from "@/lib/article-revisions";
import { CatalogApplyConflict } from "@/lib/catalog-apply";
import { CatalogValidationError } from "@/lib/catalog-write";
import { CmsError, validationDetails } from "@/lib/cms-catalog";
import { pool } from "@/lib/db";
import { GuideError } from "@/lib/guide-revisions";

export function cmsFailure(error: unknown) {
  if (error instanceof CmsError) return NextResponse.json({ error: error.message, details: error.details }, { status: error.status });
  if (error instanceof CatalogValidationError) return NextResponse.json({ error: "This change would leave a published page incomplete, so nothing was changed.", details: validationDetails(error) }, { status: 409 });
  if (error instanceof CatalogApplyConflict) return NextResponse.json({ error: error.message }, { status: 409 });
  if (error instanceof ArticleError || error instanceof GuideError) return NextResponse.json({ error: error.message }, { status: error.status });
  const code = String((error as { code?: string })?.code || "");
  if (code === "23505") return NextResponse.json({ error: "Another tab or window saved this at the same moment. Reload and try again." }, { status: 409 });
  if (code === "23503") return NextResponse.json({ error: "A linked record (for example the university) doesn't exist." }, { status: 409 });
  return null;
}

// One transaction per CMS write, behind the database-backed admin session check.
export async function cmsWrite(work: (db: PoolClient, session: AdminSession) => Promise<NextResponse>) {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "Sign in to the CMS again." }, { status: 401 });
  const db = await pool.connect();
  try {
    await db.query("begin");
    const response = await work(db, session);
    await db.query(response.ok ? "commit" : "rollback");
    return response;
  } catch (error) {
    await db.query("rollback").catch(() => {});
    const failure = cmsFailure(error);
    if (failure) return failure;
    throw error;
  } finally { db.release(); }
}

export async function readJson(request: Request) {
  return request.json().catch(() => null);
}
