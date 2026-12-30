import { isFieldHidden } from "@/lib/server/record-privacy";
import { listCustomFieldDefinitions } from "@/lib/repositories/custom-field-values-postgres";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, jsonbParam, query, queryOne } from "@/lib/db/query";
import { nodeSchema } from "@/lib/portals/blocks";
import { nodeId } from "@/lib/portals/forms";
import { isPackKey } from "@/lib/portals/packs";
import { pageSchema } from "@/lib/portals/document";
import { cleanPortalHtml } from "@/lib/portals/html";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { smsReady } from "@/lib/server/sms/code";
import { whatsAppState } from "@/lib/server/whatsapp/access";
import { isLoginCodeTemplate, type TemplateComponent } from "@/lib/whatsapp/templates";
import { withTransaction } from "@/lib/db/transaction";
import { assertPortals, findPortal, portalCan, type PortalUser } from "./access";
import { cleanDocument } from "./clean";
import { PortalError, portalInputError } from "./errors";
import { portalHostsEnabled } from "./hosts";
import { newsTemplates } from "./news";
import { phoneFor } from "./people";
import { scannerReady } from "./scan";
import { activePartners } from "./site";
import { knownFees, logPortal, personOf } from "./store";

// ---- Testers: the only people who can sign in on staging, and the only ones its messages go to --------------
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
const testerInput = z.object({ name: z.string().trim().min(1, "Write a name").max(120), email: z.string().trim().toLowerCase().max(254).nullish(), phone: z.string().trim().max(30).nullish() });
export async function listTesters(user: PortalUser, portalId: string) {
  const tenantId = await assertPortals(user, "read");
  await findPortal(tenantId, portalId);
  return { testers: await query(`select id, name, email, phone, "createdAt" from "PortalTester" where "tenantId" = $1 and "portalId" = $2 order by name`, [tenantId, portalId]) };
}
export async function addTester(user: PortalUser, portalId: string, raw: unknown) {
  const tenantId = await assertPortals(user, "write");
  const checked = testerInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  await findPortal(tenantId, portalId);
  const { name } = checked.data, email = checked.data.email || null;
  if (email && !EMAIL.test(email)) throw new PortalError("Enter an email address such as name@example.com.", 400, { fields: { email: "Check this address" } });
  const phone = checked.data.phone ? await phoneFor(tenantId, checked.data.phone) : null;
  if (checked.data.phone && !phone) throw new PortalError("Check the phone number.", 400, { fields: { phone: "Check this number" } });
  if (!email && !phone) throw new PortalError("Enter an email or a phone number.", 400, { fields: { email: "Enter an email or a phone number" } });
  const count = await queryOne<{ count: number }>(`select count(*)::int as count from "PortalTester" where "tenantId" = $1 and "portalId" = $2`, [tenantId, portalId]);
  if ((count?.count ?? 0) >= 100) throw new PortalError("A portal can have 100 testers.", 409);
  const added = await queryOne<{ id: string }>(`insert into "PortalTester" (id, "tenantId", "portalId", name, email, phone, "createdBy") values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing returning id`, [randomUUID(), tenantId, portalId, name, email, phone, user.id]);
  if (!added) throw new PortalError("This person is already a tester.", 409);
  await logPortal(undefined, user, tenantId, portalId, "TESTER_ADDED", null, { name });
  return listTesters(user, portalId);
}
export async function removeTester(user: PortalUser, portalId: string, id: string) {
  const tenantId = await assertPortals(user, "write");
  const row = await queryOne<{ name: string }>(`delete from "PortalTester" where "tenantId" = $1 and "portalId" = $2 and id = $3 returning name`, [tenantId, portalId, id]);
  if (row) await logPortal(undefined, user, tenantId, portalId, "TESTER_REMOVED", null, { name: row.name });
  return listTesters(user, portalId);
}

// ---- Remarks on pages ----------------------------------------------------------------------------------------
const commentInput = z.object({ body: z.string().trim().min(1, "Write something").max(4000), pageId: nodeId.nullish(), nodeId: nodeId.nullish() });
export async function listComments(user: PortalUser, portalId: string) {
  const tenantId = await assertPortals(user, "read");
  await findPortal(tenantId, portalId);
  return { comments: await query(`select id, "pageId", "nodeId", body, "authorId", "authorName", "resolvedAt", "createdAt" from "PortalComment" where "tenantId" = $1 and "portalId" = $2 order by "createdAt" desc limit 500`, [tenantId, portalId]) };
}
export async function addComment(user: PortalUser, portalId: string, raw: unknown) {
  const tenantId = await assertPortals(user, "read");
  const checked = commentInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  await findPortal(tenantId, portalId);
  await execute(`insert into "PortalComment" (id, "tenantId", "portalId", "pageId", "nodeId", body, "authorId", "authorName") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [randomUUID(), tenantId, portalId, checked.data.pageId ?? null, checked.data.nodeId ?? null, checked.data.body, user.id, personOf(user)]);
  return listComments(user, portalId);
}
export async function resolveComment(user: PortalUser, portalId: string, id: string, raw: unknown) {
  const tenantId = await assertPortals(user, "read");
  const checked = z.object({ resolved: z.boolean() }).safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const changed = await execute(`update "PortalComment" set "resolvedAt" = case when $4 then now() end, "resolvedBy" = case when $4 then $5 end where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, portalId, id, checked.data.resolved, user.id]);
  if (!changed) throw new PortalError("This remark isn't there any more.", 404);
  return listComments(user, portalId);
}

// ---- Saved templates -------------------------------------------------------------------------------------------
const templateInput = z.object({ kind: z.enum(["PORTAL", "PAGE", "SECTION"]), name: z.string().trim().min(1, "Give it a name").max(120), description: z.string().trim().max(500).nullish(), packKey: z.string().refine(isPackKey).nullish(), content: z.unknown() });
function cleanNodes(content: unknown): unknown {
  // Formatted text in a saved page or section is cleaned like in a portal (clean.ts does whole documents).
  if (Array.isArray(content)) return content.map(cleanNodes);
  if (!content || typeof content !== "object") return content;
  const entry = Object.fromEntries(Object.entries(content).map(([key, value]) => [key, cleanNodes(value)])) as Record<string, any>;
  if ((entry.type === "text" || entry.type === "html") && typeof entry.props?.html === "string") entry.props.html = cleanPortalHtml(entry.props.html, entry.type);
  return entry;
}
export async function listTemplates(user: PortalUser) {
  const tenantId = await assertPortals(user, "read");
  return { templates: await query(`select t.id, t.kind, t."packKey", t.name, t.description, t.content, t."createdAt", u.name as "createdBy" from "PortalTemplate" t left join "User" u on u.id = t."createdBy" and u."tenantId" = t."tenantId" where t."tenantId" = $1 order by t.kind, lower(t.name) limit 300`, [tenantId]) };
}
export async function saveTemplate(user: PortalUser, raw: unknown) {
  const tenantId = await assertPortals(user, "write");
  const checked = templateInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { kind, name, description, packKey } = checked.data;
  if (JSON.stringify(checked.data.content ?? null).length > 3_000_000) throw new PortalError("This is too large for a template.", 413);
  let content: unknown;
  if (kind === "PORTAL") content = cleanDocument(checked.data.content);
  else {
    const found = (kind === "PAGE" ? pageSchema : nodeSchema).safeParse(checked.data.content);
    if (!found.success) throw new PortalError(found.error.issues[0]?.message ?? "This can't be saved as a template.", 422);
    content = cleanNodes(found.data);
  }
  const count = await queryOne<{ count: number }>(`select count(*)::int as count from "PortalTemplate" where "tenantId" = $1`, [tenantId]);
  if ((count?.count ?? 0) >= 300) throw new PortalError("A workspace can keep 300 templates. Delete one first.", 409);
  const id = randomUUID();
  await execute(`insert into "PortalTemplate" (id, "tenantId", kind, "packKey", name, description, content, "createdBy") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, tenantId, kind, packKey ?? null, name, description || null, jsonbParam(content), user.id]);
  return { id };
}
export async function deleteTemplate(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "write");
  if (!(await execute(`delete from "PortalTemplate" where "tenantId" = $1 and id = $2`, [tenantId, id]))) throw new PortalError("This template isn't there any more.", 404);
}

/** The workspace's own fields of applications and opportunities an answer can go to, without those hidden from this person. */
export async function recordFieldsFor(user: PortalUser, tenantId: string): Promise<Record<"application" | "opportunity", Array<{ key: string; label: string; type: string; program: string | null }>>> {
  const rows = await query<{ record: "application" | "opportunity"; key: string; label: string; type: string; program: string | null }>(
    `select o.name as record, f.key, f.label, f.type, coalesce(p.name, t.name) as program from "FieldDefinition" f join "ObjectDefinition" o on o.id = f."objectId" and o."tenantId" = f."tenantId"
       left join "Program" p on o.name = 'application' and p.id = f."entityTypeId" and p."tenantId" = f."tenantId" left join "OpportunityType" t on o.name = 'opportunity' and t.id = f."entityTypeId" and t."tenantId" = f."tenantId"
      where f."tenantId" = $1 and o.name in ('application', 'opportunity') and f."isCustom" and f."isActive" and f."deletedAt" is null order by f."entityTypeId" nulls first, f."order", f."createdAt" limit 1000`, [tenantId]);
  const of = (record: "application" | "opportunity") => rows.filter((row) => row.record === record && !isFieldHidden(user as never, record === "application" ? "applications" : "opportunities", row.key)).map(({ key, label, type, program }) => ({ key, label, type, program }));
  return { application: of("application"), opportunity: of("opportunity") };
}

// ---- What the builder's and the settings' choices are ------------------------------------------------------------
export async function portalOptions(user: PortalUser) {
  const tenantId = await assertPortals(user, "read");
  const on = (key: string) => isModuleEnabledForTenant(tenantId, key as never);
  const [catalogue, serviceDesk, opportunities] = await Promise.all([on("PRODUCT_CATALOG"), on("SERVICE_DESK"), on("OPPORTUNITIES")]);
  const [programs, intakes, stages, checklist, types, typeStages, statuses, users, senders, sms, whatsapp, categories, sms_ready, whatsapp_state, scanner, leadFields, recordFields, partners, fees] = await Promise.all([
    catalogue ? query<any>(`select p.id, p.name, u.name as university from "Program" p join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId" where p."tenantId" = $1 and p."isActive" and u."isActive" order by u.name, p.name limit 2000`, [tenantId]) : [],
    catalogue ? query<any>(`select id, name, "programId" from "Intake" where "tenantId" = $1 and "isActive" order by "startDate" desc nulls last, name limit 5000`, [tenantId]) : [],
    catalogue ? query<any>(`select id, name, "programId", "isClosed", "isWon" from "ApplicationStage" where "tenantId" = $1 order by "order", name limit 5000`, [tenantId]) : [],
    catalogue ? query<any>(`select id, name, "programId" from "ApplicationChecklist" where "tenantId" = $1 and "isActive" order by "order", name limit 5000`, [tenantId]) : [],
    opportunities ? query<any>(`select id, name from "OpportunityType" where "tenantId" = $1 and "isActive" order by "order", name`, [tenantId]) : [],
    opportunities ? query<any>(`select id, name, "opportunityTypeId", "isClosed" from "StageDefinition" where "tenantId" = $1 and "archivedAt" is null order by "order", name`, [tenantId]) : [],
    query<any>(`select id, key, label as name from "LeadStatusDefinition" where "tenantId" = $1 and "isActive" order by "order", label`, [tenantId]),
    query<any>(`select u.id, u.name from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole', 'false') <> 'true' order by u.name limit 2000`, [tenantId]),
    query<any>(`select id, name, address from "SenderIdentity" where "tenantId" = $1 and kind = 'SHARED' and status = 'ACTIVE' order by name, address`, [tenantId]),
    query<any>(`select id, name, body from "CommunicationTemplate" where "tenantId" = $1 and channel = 'SMS' and "isActive" order by name limit 500`, [tenantId]),
    query<any>(`select id, name, language, category, components from "WhatsAppTemplate" where "tenantId" = $1 and status = 'APPROVED' and not "isHidden" order by name, language limit 500`, [tenantId]),
    serviceDesk ? query<any>(`select id, name from "CaseType" where "tenantId" = $1 and "isActive" order by "order", name`, [tenantId]) : [],
    smsReady(tenantId).catch(() => false), withTransaction({ id: user.id, tenantId }, (tx) => whatsAppState(tx, tenantId)).catch(() => "OFF"), scannerReady(), listCustomFieldDefinitions(tenantId, "LEAD"), recordFieldsFor(user, tenantId),
    portalCan(user).manage ? activePartners(tenantId) : undefined, knownFees(tenantId),
  ]);
  const of = (rows: any[], key: string, id: string) => rows.filter((row) => row[key] === id).map((row) => ({ id: row.id, name: row.name }));
  const codes = whatsapp.filter((template: any) => isLoginCodeTemplate({ category: template.category, components: (template.components ?? []) as TemplateComponent[] }));
  return {
    programmes: programs.map((program: any) => ({ ...program, intakes: of(intakes, "programId", program.id), stages: of(stages, "programId", program.id), documents: of(checklist, "programId", program.id) })),
    opportunityTypes: types.map((type: any) => ({ ...type, stages: of(typeStages.filter((stage: any) => !stage.isClosed), "opportunityTypeId", type.id), allStages: of(typeStages, "opportunityTypeId", type.id) })),
    statuses, users, senders, smsTemplates: sms.filter((template: any) => /\{\{\s*code\s*(?:\||\}\})/.test(template.body ?? "")).map(({ id, name }: any) => ({ id, name })),
    whatsappTemplates: codes.map(({ id, name, language }: any) => ({ id, name: `${name} (${language})` })), caseCategories: categories, partners, fees, news: portalCan(user).manage ? await newsTemplates(tenantId) : undefined, leadFields: leadFields.map(({ key, label, type }) => ({ key, label, type })), recordFields,
    ready: { whatsapp: whatsapp_state === "ON" && codes.length > 0, sms: sms_ready, whatsappNews: whatsapp_state === "ON", email: true, uploads: scanner, domains: portalHostsEnabled(), serviceDesk },
  };
}
