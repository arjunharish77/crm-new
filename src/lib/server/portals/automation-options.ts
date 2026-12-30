import { query } from "@/lib/db/query";
import { assertPortals, type PortalUser } from "./access";

// What a portal trigger can be kept to: the workspace's portals with their forms, and its fees. Names only, for the
// automation builder and the AI apps' tools.

export type PortalChoices = { portals: Array<{ id: string; name: string; forms: Array<{ id: string; name: string }> }>; fees: Array<{ id: string; name: string; portalId: string | null }> };

export async function portalChoices(user: PortalUser): Promise<PortalChoices> {
  const tenantId = await assertPortals(user, "read");
  const [portals, fees] = await Promise.all([
    // The forms people fill in now, and the ones of the draft: an automation is often made before the form is live.
    query<{ id: string; name: string; forms: Array<{ id?: unknown; name?: unknown }> | null }>(
      `select p.id, p.name, (select jsonb_agg(jsonb_build_object('id', f.form ->> 'id', 'name', f.form ->> 'name') order by f.source, f.position)
          from (select 1 as source, e.position, e.form from "PortalVersion" v cross join lateral jsonb_array_elements(case when jsonb_typeof(v.document -> 'forms') = 'array' then v.document -> 'forms' else '[]'::jsonb end) with ordinality e(form, position) where v."tenantId" = p."tenantId" and v.id = p."liveVersionId"
                union all select 2, e.position, e.form from jsonb_array_elements(case when jsonb_typeof(p.draft -> 'forms') = 'array' then p.draft -> 'forms' else '[]'::jsonb end) with ordinality e(form, position)) f) as forms
         from "Portal" p where p."tenantId" = $1 and p.status <> 'ARCHIVED' order by p.name, p.id limit 200`, [tenantId]),
    query<{ id: string; name: string; portalId: string | null }>(`select id, name, "portalId" from "PortalFee" where "tenantId" = $1 and "isActive" order by position, "createdAt" limit 200`, [tenantId]),
  ]);
  return {
    portals: portals.map(({ id, name, forms }) => {
      const byId = new Map<string, string>();
      for (const form of forms ?? []) if (form.id && !byId.has(String(form.id))) byId.set(String(form.id), String(form.name ?? "Form"));
      return { id, name, forms: [...byId].map(([formId, formName]) => ({ id: formId, name: formName })) };
    }),
    fees,
  };
}
