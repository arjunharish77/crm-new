import { randomUUID } from "crypto";
import { queryOne } from "@/lib/db/query";

type Queryable = Parameters<typeof queryOne>[2];

/**
 * A new workspace gets its "lead", "opportunity" and "activity" definitions on first use. A page asks
 * for several things at once, so two requests can both find none: the second one waits for the
 * first and uses its row, instead of failing on the unique name.
 */
export async function createObjectDefinition(tenantId: string | null | undefined, name: string, label: string, client?: Queryable): Promise<string> {
  const created = await queryOne<{ id: string }>(
    `insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, false, $5, $5)
     on conflict ("tenantId", name) do nothing
     returning id`,
    [randomUUID(), tenantId ?? null, name, label, new Date().toISOString()],
    client,
  );
  if (created?.id) return created.id;
  const existing = await queryOne<{ id: string }>(`select id from "ObjectDefinition" where "tenantId" = $1 and name = $2`, [tenantId, name], client);
  if (!existing?.id) throw new Error(`Missing object definition for ${name}`);
  return existing.id;
}
