import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminSession } from "@/lib/admin-auth";
import { withCatalogWrite } from "@/lib/catalog-write";

// Weekly-check evidence is marked reviewed or skipped. It never changes a course: facts change
// through a draft and Publish (one-person CMS, plan Q5).
const schema = z.object({
  action: z.enum(["MARK_REVIEWED", "SKIP"]),
});

type ImportItem = {
  id: string;
  entity_type: string;
  entity_key: string;
  source_url: string;
  raw_data: Record<string, unknown>;
  review_status: string;
};

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  // F26 fix (WP16): DB-backed session check -- see getAdminSession in src/lib/admin-auth.ts for
  // why proxy.ts's cookie-only check on /api/admin/* isn't sufficient by itself.
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "CMS admin login required" }, { status: 401 });
  }

  const { id } = await params;
  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid source import action" }, { status: 400 });
  }

  return withCatalogWrite(async (query) => {
  const itemResult = await query<ImportItem>(
    `select id, entity_type, entity_key, source_url, raw_data, review_status
     from source_import_item
     where id = $1
     limit 1`,
    [id],
  );
  const item = itemResult.rows[0];
  if (!item) {
    return NextResponse.json({ error: "Source import item not found" }, { status: 404 });
  }

  if (parsed.data.action === "SKIP") {
    await query("update source_import_item set review_status = 'SKIPPED' where id = $1", [id]);
    await audit(query, "SOURCE_IMPORT_ITEM_SKIPPED", item);
    return NextResponse.json({ message: "Import item skipped." });
  }

  await query("update source_import_item set review_status = 'REVIEWED' where id = $1", [id]);
  await audit(query, "SOURCE_IMPORT_ITEM_REVIEWED", item);
  return NextResponse.json({ message: "Import item marked reviewed." });
  });
}

async function audit(query: typeof import("@/lib/db").query, action: string, item: ImportItem, metadata: Record<string, unknown> = {}) {
  await query(
    `insert into cms_audit_log (action, entity_type, entity_id, metadata)
     values ($1, 'source_import_item', $2, $3)`,
    [action, item.id, { entityType: item.entity_type, entityKey: item.entity_key, ...metadata }],
  );
}
