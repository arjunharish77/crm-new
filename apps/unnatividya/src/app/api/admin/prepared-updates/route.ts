import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminSession } from "@/lib/admin-auth";
import { pool } from "@/lib/db";
import { PreparedUpdatesChangedError, stagePreparedUpdates } from "@/lib/prepared-updates-batch";

const schema = z.object({ courseIds: z.array(z.string().min(1).max(200)).min(1).max(100), reviewedSources: z.literal(true) }).strict();

// Loads every prepared, source-checked fact into its course's draft (facts plan Wave 1; drafts
// since Wave 2). Nothing goes live until Publish.
export async function POST(request: Request) {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "CMS login required" }, { status: 401 });
  if (!request.headers.get("content-type")?.startsWith("application/json")) return NextResponse.json({ error: "JSON request required." }, { status: 415 });
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || new Set(parsed.data.courseIds).size !== parsed.data.courseIds.length) return NextResponse.json({ error: "Tick that you reviewed the sources, and refresh the list before loading." }, { status: 400 });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const staged = await stagePreparedUpdates(client, session.userId, parsed.data.courseIds);
    await client.query("commit");
    return NextResponse.json({ staged: staged.length, courseIds: staged }, { status: 201 });
  } catch (error) {
    await client.query("rollback").catch(() => {});
    if (error instanceof PreparedUpdatesChangedError) return NextResponse.json({ error: error.message }, { status: 409 });
    throw error;
  } finally { client.release(); }
}
