import { randomUUID } from "crypto";
import { jsonbParam, type Queryable } from "@/lib/db/query";

/**
 * Writes some values of one part of a workspace's settings column and leaves everything else in it alone, in one
 * statement: that column holds unrelated settings side by side, and two admins can save two of them at the same time
 * (audit January 2027, INT-18). Never read the column, change it and write it back.
 */
export async function mergeTenantFlags(tx: Queryable, tenantId: string, part: "generalSettings" | "onboarding", values: Record<string, unknown>) {
  await tx.query(
    `insert into "TenantConfig" as c (id, "tenantId", "featureFlags") values ($1, $2, jsonb_build_object($3::text, $4::jsonb))
     on conflict ("tenantId") do update
       set "featureFlags" = coalesce(c."featureFlags", '{}'::jsonb) || jsonb_build_object($3::text,
             case when jsonb_typeof(c."featureFlags" -> $3::text) = 'object' then c."featureFlags" -> $3::text else '{}'::jsonb end || $4::jsonb)`,
    [randomUUID(), tenantId, part, jsonbParam(values)],
  );
}
