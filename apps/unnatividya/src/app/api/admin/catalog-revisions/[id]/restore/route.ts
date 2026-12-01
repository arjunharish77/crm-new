import { NextResponse } from "next/server";
import { z } from "zod";
import { cmsWrite } from "@/lib/cms-api";
import { restoreCatalogVersion } from "@/lib/cms-catalog";

// Restore: an earlier version becomes the record's draft. Nothing goes live until Publish.
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return cmsWrite(async (db, session) => {
    if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    const restored = await restoreCatalogVersion(db, session.userId, id);
    return NextResponse.json(restored);
  });
}
