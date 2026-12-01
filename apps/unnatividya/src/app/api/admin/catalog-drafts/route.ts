import { NextResponse } from "next/server";
import { z } from "zod";
import { entityTypeSchema } from "@/lib/catalog-revisions";
import { cmsWrite, readJson } from "@/lib/cms-api";
import { discardCatalogDraft, saveCatalogDraft } from "@/lib/cms-catalog";

// Save draft and Discard draft for a course or university (plan Q5). Publishing is
// /api/admin/catalog-publish.
const saveSchema = z.object({ entityType: entityTypeSchema, entityId: z.string().min(1).max(200),
  content: z.record(z.string(), z.unknown()), reason: z.string().max(2000).optional(), version: z.number().int().positive().nullable(),
  liveSeen: z.string().max(100).optional() }).strict();
const discardSchema = z.object({ entityType: entityTypeSchema, entityId: z.string().min(1).max(200), version: z.number().int().positive().nullable().optional() }).strict();

export async function PUT(request: Request) {
  return cmsWrite(async (db, session) => {
    const parsed = saveSchema.safeParse(await readJson(request));
    if (!parsed.success) return NextResponse.json({ error: "The draft couldn't be read. Reload the page and try again." }, { status: 400 });
    const value = parsed.data;
    const draft = await saveCatalogDraft(db, session.userId, value.entityType, value.entityId, { content: value.content, reason: value.reason, version: value.version, liveSeen: value.liveSeen });
    return NextResponse.json({ version: draft.version });
  });
}

export async function DELETE(request: Request) {
  return cmsWrite(async (db, session) => {
    const parsed = discardSchema.safeParse(await readJson(request));
    if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    await discardCatalogDraft(db, session.userId, parsed.data.entityType, parsed.data.entityId, parsed.data.version);
    return NextResponse.json({ discarded: true });
  });
}
