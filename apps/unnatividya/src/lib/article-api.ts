import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { getAdminSession, type AdminSession } from "@/lib/admin-auth";
import { pool } from "@/lib/db";
import { ArticleError, lockArticles } from "@/lib/article-revisions";

// One transaction per article write, behind the authoritative DB-backed session check (only
// administrators can sign in to the CMS).
export async function articleWrite(work: (db: PoolClient, session: AdminSession) => Promise<NextResponse>) {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "CMS login required" }, { status: 401 });
  const db = await pool.connect();
  try {
    await db.query("begin");
    await lockArticles(db);
    const response = await work(db, session);
    await db.query(response.ok ? "commit" : "rollback");
    return response;
  } catch (error) {
    await db.query("rollback").catch(() => {});
    if (error instanceof ArticleError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  } finally { db.release(); }
}
