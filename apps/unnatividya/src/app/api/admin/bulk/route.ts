import { NextResponse } from "next/server";
import { z } from "zod";
import { lockArticles } from "@/lib/article-revisions";
import { cmsWrite, readJson } from "@/lib/cms-api";
import { BULK_ACTIONS, bulkItemSchema, planBulk, runBulk } from "@/lib/cms-bulk";
import { lockGuides } from "@/lib/guide-revisions";

// Bulk Publish / Unpublish / Discard drafts / Mark verified. "preview" shows what each item will
// do without changing anything; the run repeats the same checks.
const schema = z.object({
  action: z.enum(BULK_ACTIONS), items: z.array(bulkItemSchema).min(1).max(200), preview: z.boolean().optional(),
  confirmedSources: z.boolean().optional(),
}).strict();

export async function POST(request: Request) {
  return cmsWrite(async (db, session) => {
    const parsed = schema.safeParse(await readJson(request));
    if (!parsed.success) return NextResponse.json({ error: "Choose at least one item and an action." }, { status: 400 });
    const { action, items, preview, confirmedSources } = parsed.data;
    if (preview) return NextResponse.json({ plans: await planBulk(db, action, items) });
    if (action === "verify" && confirmedSources !== true) return NextResponse.json({ error: "Confirm that you checked the official pages first." }, { status: 400 });
    await lockArticles(db);
    await lockGuides(db);
    return NextResponse.json({ results: await runBulk(db, session.userId, action, items) });
  });
}
