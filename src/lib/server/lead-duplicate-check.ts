import { query, queryOne } from "@/lib/db/query";
import { duplicateFieldSql, duplicateRuleKey } from "@/lib/lead-identity";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { fieldPermissionMap, maskFieldsForUser } from "@/lib/server/field-permissions";
import { tenantPhoneColumns } from "@/lib/server/phone";
import type { LeadDuplicateCheck } from "@/lib/lead-duplicate-check";

const MOST_LEADS = 3;
const SAME: Record<string, string> = { name: "name", email: "email", phone: "phone number", company: "company", source: "source", status: "status" };

type Rule = { name: string; fields: string[]; action: string };

/**
 * What saving this draft lead would meet: the workspace's own duplicate rules, matched the way the
 * lead_duplicate_rules trigger matches them (migration 0117), before the person presses Create.
 *
 * It says no more than the save does. The save names the rule and nothing about the other lead, so a
 * matching lead this person can't open is only "there is one". Leads they can open are named, also
 * when no rule covers them but the email or phone number is the same.
 */
export async function checkDuplicateLead(user: Parameters<typeof buildLeadWhere>[0], draft: Record<string, unknown>): Promise<LeadDuplicateCheck> {
  const tenantId = user.tenantId;
  if (!tenantId) return { fields: [], rules: [], leads: [], hiddenMatch: false };
  const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 500) : null);
  const [rules, phone, status] = await Promise.all([
    query<Rule>(`select name, fields, action from "DuplicateRule" where "tenantId" = $1 and entity = 'Lead' and enabled order by (action = 'BLOCK') desc, id`, [tenantId]),
    // Half a phone number, or a status that no longer exists, is no match yet; the save says what's wrong with it.
    tenantPhoneColumns(tenantId, text(draft.phone)).then((columns) => columns.phone, () => null),
    resolveLeadStatusForWrite(tenantId, text(draft.status)).catch(() => null),
  ]);
  const candidate: Record<string, unknown> = { name: text(draft.name), email: text(draft.email), company: text(draft.company), source: text(draft.source), phone, status };
  const fields = [...new Set(["email", "phone", ...rules.flatMap((rule) => rule.fields)])];

  const permissions = fieldPermissionMap(user as any, "leads");
  const readable = (names: readonly string[]) => names.every((name) => permissions[name] !== "hidden");
  const sets: Array<{ fields: string[]; rule: Rule | null }> = [
    ...rules.map((rule) => ({ fields: rule.fields, rule })),
    ...["email", "phone"].filter((field) => !rules.some((rule) => rule.fields.length === 1 && rule.fields[0] === field)).map((field) => ({ fields: [field], rule: null })),
  ];
  const checks = sets.flatMap((set) => {
    const key = duplicateRuleKey(candidate, set.fields);
    // A hidden field would let someone test values against a lead they see without it, so then the
    // lead isn't named; the rule still says there is a match.
    const named = readable(set.fields);
    if (!key || (!set.rule && !named)) return [];
    return [{ ...set, key, named }];
  });
  if (!checks.length) return { fields, rules: [], leads: [], hiddenMatch: false };

  const conditions = (list: typeof checks, values: unknown[]) => list.map((check) => `(${check.fields.map((field, index) => `${duplicateFieldSql(field)} = $${values.push(check.key[index])}`).join(" and ")})`);
  const values: unknown[] = [tenantId];
  const found = await queryOne<{ matched: boolean[] }>(
    `select array[${conditions(checks, values).map((sql) => `exists(select 1 from "Lead" t where t."tenantId" = $1 and t."mergedIntoId" is null and t."deletedAt" is null and ${sql})`).join(", ")}] as matched`,
    values,
  );
  const matched = checks.filter((_, index) => found?.matched[index]);
  const matchedRules = matched.flatMap((check) => (check.rule ? [check] : []));
  const nameable = matched.filter((check) => check.named);
  if (!matched.length) return { fields, rules: [], leads: [], hiddenMatch: false };

  // The same leads this person's list would show.
  const scope = buildLeadWhere(user, null);
  const all = [...scope.values];
  const same = conditions(nameable, all);
  const open = (sql: string) => `from "Lead" t ${scope.sql} and t."deletedAt" is null and ${sql}`;
  const [leads, openable] = nameable.length
    ? await Promise.all([
      query<any>(`select t.id, t.name, t.email, t.phone, t.company, t.source, t.status, t."ownerId" ${open(`(${same.join(" or ")})`)} order by t."createdAt" limit ${MOST_LEADS}`, all),
      queryOne<{ matched: boolean[] }>(`select array[${same.map((sql) => `exists(select 1 ${open(sql)})`).join(", ")}] as matched`, all),
    ])
    : [[], null];
  const owners = leads.length ? await query<{ id: string; name: string | null }>(`select id, coalesce(nullif(btrim(name), ''), 'No name') as name from "User" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, leads.map((lead: any) => lead.ownerId).filter(Boolean)]) : [];
  const ownerNames = new Map(owners.map((owner) => [owner.id, owner.name]));

  return {
    fields,
    rules: matchedRules.map((check) => ({ name: check.rule!.name, blocks: check.rule!.action === "BLOCK" })),
    leads: leads.map((lead: any) => {
      const sameFields = new Set(nameable.filter((check) => duplicateRuleKey(lead, check.fields)?.every((value, index) => value === check.key[index])).flatMap((check) => check.fields));
      const shown: any = maskFieldsForUser(user as any, "leads", lead);
      return {
        id: lead.id,
        name: shown.name || "A lead",
        status: shown.status ?? null,
        ownerName: shown.ownerId ? ownerNames.get(shown.ownerId) ?? null : null,
        ownerShown: permissions.ownerId !== "hidden",
        same: [...sameFields].map((field) => SAME[field] ?? field).join(" and "),
      };
    }),
    hiddenMatch: matchedRules.some((check) => !check.named || !openable?.matched[nameable.indexOf(check)]),
  };
}
