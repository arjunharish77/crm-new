import { NextResponse } from "next/server";
import { z } from "zod";
import { entityTypeSchema } from "@/lib/catalog-revisions";
import { cmsWrite, readJson } from "@/lib/cms-api";
import { publishCatalogRecord, unpublishCatalogRecord } from "@/lib/cms-catalog";

// Publish (the draft goes live, and an unpublished record is published) or Unpublish a course or
// university. Every publish is checked against the whole published catalog first.
const schema = z.object({ entityType: entityTypeSchema, entityId: z.string().min(1).max(200), action: z.enum(["PUBLISH", "UNPUBLISH"]),
  version: z.number().int().positive().nullable().optional() }).strict();

export async function POST(request: Request) {
  return cmsWrite(async (db, session) => {
    const parsed = schema.safeParse(await readJson(request));
    if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    const { entityType, entityId, action, version } = parsed.data;
    if (action === "UNPUBLISH") {
      const changed = await unpublishCatalogRecord(db, session.userId, entityType, entityId);
      return NextResponse.json({ outcome: changed ? "unpublished" : "unchanged" });
    }
    const outcome = await publishCatalogRecord(db, session.userId, entityType, entityId, { version });
    return NextResponse.json({ outcome });
  });
}
