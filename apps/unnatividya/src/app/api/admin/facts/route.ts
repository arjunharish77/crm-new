import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminSession } from "@/lib/admin-auth";
import { cmsFailure, cmsWrite, readJson } from "@/lib/cms-api";
import { pool } from "@/lib/db";
import { checkSourceNow, FACT_BLOCKS, markVerified } from "@/lib/cms-facts";

// Mark verified and Check source now for one fact block of a course (plan Q2).
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("VERIFY"), courseId: z.string().min(1).max(200), block: z.enum(FACT_BLOCKS), sourceUrl: z.string().trim().max(500).optional() }).strict(),
  z.object({ action: z.literal("CHECK"), courseId: z.string().min(1).max(200), block: z.enum(FACT_BLOCKS) }).strict(),
]);

export async function POST(request: Request) {
  const parsed = schema.safeParse(await readJson(request));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const value = parsed.data;
  if (value.action === "VERIFY") return cmsWrite(async (db, session) => NextResponse.json(await markVerified(db, session.userId, value.courseId, value.block, { sourceUrl: value.sourceUrl })));
  // The page fetch runs outside a transaction; only the result is written.
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "Sign in to the CMS again." }, { status: 401 });
  try { return NextResponse.json(await checkSourceNow(pool, session.userId, value.courseId, value.block)); }
  catch (error) { const failure = cmsFailure(error); if (failure) return failure; throw error; }
}
