import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { getAdminSession, type AdminSession } from "@/lib/admin-auth";
import { pool } from "@/lib/db";
import { GuideError, lockGuides } from "@/lib/guide-revisions";

// One transaction per guide write, behind the DB-backed session check (only administrators can
// sign in to the CMS), as for articles.
export async function guideWrite(work: (db: PoolClient, session: AdminSession) => Promise<NextResponse>) {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "CMS login required" }, { status: 401 });
  const db = await pool.connect();
  try {
    await db.query("begin");
    await lockGuides(db);
    const response = await work(db, session);
    await db.query(response.ok ? "commit" : "rollback");
    return response;
  } catch (error) {
    await db.query("rollback").catch(() => {});
    if (error instanceof GuideError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  } finally { db.release(); }
}
