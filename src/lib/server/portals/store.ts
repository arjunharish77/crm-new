import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { documentSchema, type PortalDocument } from "@/lib/portals/document";
import type { ReadyWays } from "@/lib/forms/code-check";
import { isPackKey } from "@/lib/portals/packs";
import type { DueWhen } from "@/lib/portals/payments";
import { portalProblems, type PortalProblem } from "@/lib/portals/problems";
import { enquiryCheck, enquiryCodeProblem } from "@/lib/portals/enquiry-code";
import { defaultPortalSettings, portalSettingsSchema, readPortalSettings, type PortalSettings } from "@/lib/portals/settings";
import { starterDocument } from "@/lib/portals/starters";
import { writeAuditRow } from "@/lib/server/audit-write";
import { readyWays } from "@/lib/server/visitor-codes/ready";
import { assertNews } from "./news";
import { assertShownFields } from "./shown-fields";
import { assertMayPublishLive, assertPortals, findPortal, isPortalAdmin, portalCan, submissionScopeSql, type PortalRecord, type PortalUser } from "./access";
import { cleanDocument, documentHash } from "./clean";
import { PortalError, portalInputError } from "./errors";
import { forgetPortalHosts } from "./hosts";
import { siteOrigin } from "./site";

// Portals as the workspace keeps them: one draft everybody edits, and numbered versions that never change. Staging and
// live each point at a version; publishing moves that pointer and nothing else.

const via = (user: PortalUser) => (user.changeSource && ["AI_APP", "AI_AGENT"].includes(user.changeSource.kind) ? "MCP" : "BUILDER");
export const personOf = (user: PortalUser) => user.name?.trim() || user.email || "Someone";
const text = (max: number) => z.string().trim().min(1, "Write something here").max(max, `Up to ${max} characters`);

export async function logPortal(tx: Queryable | undefined, user: PortalUser, tenantId: string, portalId: string, action: string, versionId: string | null = null, details: Record<string, unknown> = {}) {
  await execute(`insert into "PortalLog" (id, "tenantId", "portalId", action, "versionId", details, "actorId", "actorName") values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [randomUUID(), tenantId, portalId, action, versionId, jsonbParam({ ...details, ...(via(user) === "MCP" ? { with: user.changeSource?.label ?? "an AI app" } : {}) }), user.id, personOf(user)], tx);
  await writeAuditRow({ ...user, tenantId } as never, { action: `PORTAL_${action}`, entityType: "PORTAL", entityId: portalId, after: { ...details, ...(versionId ? { versionId } : {}) } }, tx);
}

export async function listPortals(user: PortalUser) {
  const tenantId = await assertPortals(user, "read");
  const values: unknown[] = [tenantId], scope = submissionScopeSql(user, values);
  const rows = await query<any>(
    `select p.id, p.name, p."packKey", p.status, p."draftUpdatedAt", u.name as "draftUpdatedBy", lv.number as "liveVersion", sv.number as "stagingVersion",
            (select d.hostname from "PortalDomain" d where d."portalId" = p.id and d.environment = 'LIVE' and d."isMain" and d.status = 'CONNECTED') as "liveHost",
            (select d.hostname from "PortalDomain" d where d."portalId" = p.id and d.environment = 'STAGING' and d."isMain" and d.status = 'CONNECTED') as "stagingHost",
            coalesce(c.total, 0)::int as submissions, coalesce(c.open, 0)::int as "openSubmissions"
       from "Portal" p left join "User" u on u.id = p."draftUpdatedBy" and u."tenantId" = p."tenantId"
       left join "PortalVersion" lv on lv.id = p."liveVersionId" and lv."tenantId" = p."tenantId" left join "PortalVersion" sv on sv.id = p."stagingVersionId" and sv."tenantId" = p."tenantId"
       left join lateral (select count(*) as total, count(*) filter (where s.status in ('IN_PROGRESS', 'WAITING_CONFIRM', 'WAITING_PAYMENT', 'SUBMITTED', 'REOPENED')) as open from "PortalSubmission" s where s."tenantId" = $1 and s."portalId" = p.id and not s."isTest" and ${scope}) c on true
      where p."tenantId" = $1 and p.status <> 'ARCHIVED' order by p."createdAt" desc`, values);
  return { portals: rows.map(({ liveHost, stagingHost, ...row }) => ({ ...row, liveAddress: liveHost ? siteOrigin(liveHost) : null, stagingAddress: stagingHost ? siteOrigin(stagingHost) : null })), can: portalCan(user) };
}

const createInput = z.object({ name: text(120), packKey: z.string().refine(isPackKey, "Choose what the portal is for"), look: z.string().max(40).optional(), templateId: z.string().max(100).nullish(), copyOf: z.string().max(100).nullish() });
const MOST_PORTALS = 50;
export async function createPortal(user: PortalUser, raw: unknown): Promise<{ id: string }> {
  const tenantId = await assertPortals(user, "write");
  const checked = createInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const input = checked.data;
  let document: PortalDocument, settings = defaultPortalSettings(), packKey = input.packKey;
  if (input.copyOf) {
    const from = await findPortal(tenantId, input.copyOf);
    // Pictures belong to their own portal, so a copy starts without them (copyAssets below brings them along).
    document = cleanDocument(from.draft); settings = readPortalSettings(from.settings); packKey = from.packKey;
  } else if (input.templateId) {
    const template = await queryOne<{ content: unknown; packKey: string | null }>(`select content, "packKey" from "PortalTemplate" where "tenantId" = $1 and id = $2 and kind = 'PORTAL'`, [tenantId, input.templateId]);
    if (!template) throw new PortalError("This template isn't there any more. Choose another one.", 404);
    document = cleanDocument(template.content); packKey = template.packKey ?? packKey;
  } else document = starterDocument({ packKey: input.packKey, name: input.name, look: input.look });
  document = cleanDocument({ ...document, site: { ...document.site, title: input.name } });
  const id = randomUUID();
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portals:${tenantId}`], tx);
    const count = await queryOne<{ count: number }>(`select count(*)::int as count from "Portal" where "tenantId" = $1 and status <> 'ARCHIVED'`, [tenantId], tx);
    if ((count?.count ?? 0) >= MOST_PORTALS) throw new PortalError(`A workspace can have ${MOST_PORTALS} portals. Delete one you don't use first.`, 409);
    if (input.copyOf) document = await copyAssets(tx, user, tenantId, input.copyOf, id, document, () => insertPortal(tx, user, tenantId, id, input.name, packKey, settings, document));
    else await insertPortal(tx, user, tenantId, id, input.name, packKey, settings, document);
    if (input.copyOf) await execute(`update "Portal" set draft = $3 where "tenantId" = $1 and id = $2`, [tenantId, id, jsonbParam(document)], tx);
    await logPortal(tx, user, tenantId, id, "CREATED", null, { name: input.name, ...(input.copyOf ? { copyOf: input.copyOf } : {}) });
  });
  return { id };
}
const insertPortal = (tx: Queryable, user: PortalUser, tenantId: string, id: string, name: string, packKey: string, settings: unknown, document: PortalDocument) =>
  execute(`insert into "Portal" (id, "tenantId", name, "packKey", settings, draft, "draftUpdatedBy", "draftUpdatedVia", "createdBy") values ($1, $2, $3, $4, $5, $6, $7, $8, $7)`,
    [id, tenantId, name, packKey, jsonbParam(settings), jsonbParam(document), user.id, via(user)], tx);
/** The same files under new ids: a picture deleted in one portal stays in the other. */
async function copyAssets(tx: Queryable, user: PortalUser, tenantId: string, fromId: string, toId: string, document: PortalDocument, insert: () => Promise<unknown>): Promise<PortalDocument> {
  await insert();
  const assets = await query<{ id: string }>(`select id from "PortalAsset" where "tenantId" = $1 and "portalId" = $2 and "deletedAt" is null`, [tenantId, fromId], tx);
  let json = JSON.stringify(document);
  for (const asset of assets) {
    if (!json.includes(asset.id)) continue;
    const id = randomUUID();
    await execute(`insert into "PortalAsset" (id, "tenantId", "portalId", kind, name, alt, "fileObjectId", "contentType", "byteSize", width, height, checksum, "createdBy")
                   select $4, "tenantId", $3, kind, name, alt, "fileObjectId", "contentType", "byteSize", width, height, checksum, $5 from "PortalAsset" where "tenantId" = $1 and id = $2`, [tenantId, asset.id, toId, id, user.id], tx);
    json = json.split(asset.id).join(id);
  }
  return cleanDocument(JSON.parse(json));
}

export type PortalAssetView = { id: string; kind: "IMAGE" | "FONT" | "DOCUMENT"; name: string; alt: string; contentType: string; byteSize: number; width: number | null; height: number | null; url: string };
export const assetsOf = async (tenantId: string, portalId: string, client?: Queryable): Promise<PortalAssetView[]> =>
  (await query<PortalAssetView>(`select id, kind, name, alt, "contentType", "byteSize", width, height from "PortalAsset" where "tenantId" = $1 and "portalId" = $2 and "deletedAt" is null order by "createdAt" desc limit 2000`, [tenantId, portalId], client))
    .map((asset) => ({ ...asset, url: `/api/portals/${portalId}/assets/${asset.id}` }));

const versionRef = async (tenantId: string, portalId: string, id: string | null) => id ? queryOne<{ id: string; number: number; createdAt: Date }>(`select id, number, "createdAt" from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, portalId, id]) : null;
const nameOf = async (tenantId: string, userId: string | null) => userId ? (await queryOne<{ name: string }>(`select name from "User" where "tenantId" = $1 and id = $2`, [tenantId, userId]))?.name ?? null : null;

export async function getPortal(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "read");
  const row = await findPortal(tenantId, id);
  const [staging, live, assets, draftUpdatedBy] = await Promise.all([versionRef(tenantId, id, row.stagingVersionId), versionRef(tenantId, id, row.liveVersionId), assetsOf(tenantId, id), nameOf(tenantId, row.draftUpdatedBy)]);
  return {
    portal: { id, name: row.name, packKey: row.packKey, status: row.status, settings: readPortalSettings(row.settings), draft: documentSchema.parse(row.draft), draftRevision: row.draftRevision, draftUpdatedAt: row.draftUpdatedAt, draftUpdatedBy, draftUpdatedVia: row.draftUpdatedVia, staging, live },
    assets, can: portalCan(user),
  };
}

const changeInput = z.object({ name: text(120).optional(), settings: z.unknown().optional(), status: z.enum(["ACTIVE", "PAUSED"]).optional() }).strict();
export async function changePortal(user: PortalUser, id: string, raw: unknown) {
  const tenantId = await assertPortals(user, "full");
  const checked = changeInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { name, settings: given, status } = checked.data;
  const settings = given === undefined ? null : portalSettingsSchema.safeParse(given);
  if (settings && !settings.success) throw portalInputError(settings.error);
  // Closing or opening the live address is as public as publishing.
  if (status && !isPortalAdmin(user)) throw new PortalError("Only a workspace admin can close or open a portal.", 403);
  if (settings?.success) {
    const now = await findPortal(tenantId, id), before = readPortalSettings(now.settings);
    await assertSettingsBelongHere(tenantId, settings.data);
    await assertEnquiryCode(now, before, settings.data);
    await assertNews(tenantId, before.messages.phone, settings.data.messages.phone);
    await assertShownFields(user, tenantId, now.packKey, before.shownFields, settings.data.shownFields);
  }
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const row = await findPortal(tenantId, id, tx, true);
    await execute(`update "Portal" set name = coalesce($3, name), settings = coalesce($4::jsonb, settings), status = coalesce($5, status), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, name ?? null, settings ? jsonbParam(settings.data) : null, status ?? null], tx);
    if (status && status !== row.status) await logPortal(tx, user, tenantId, id, status === "PAUSED" ? "CLOSED" : "OPENED");
    if (settings) {
      const before = readPortalSettings(row.settings) as Record<string, unknown>, after = settings.data as Record<string, unknown>;
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
      if (changed.length) await logPortal(tx, user, tenantId, id, "SETTINGS_CHANGED", null, { changed });
    }
    if (name && name !== row.name) await logPortal(tx, user, tenantId, id, "RENAMED", null, { name });
  });
  forgetPortalHosts();
  return getPortal(user, id);
}
/** Ids in the settings are this workspace's own: a made-up one is refused, not stored. */
async function assertSettingsBelongHere(tenantId: string, settings: ReturnType<typeof defaultPortalSettings>) {
  const checks: Array<[string, string | null | undefined, string]> = [
    ["User", settings.lead.ownerId, "lead.ownerId"], ["OpportunityType", settings.pack.opportunityTypeId, "pack.opportunityTypeId"], ["StageDefinition", settings.pack.stageId, "pack.stageId"],
    ["CommunicationTemplate", settings.signIn.smsTemplateId, "signIn.smsTemplateId"], ["WhatsAppTemplate", settings.signIn.whatsappTemplateId, "signIn.whatsappTemplateId"], ["CaseType", settings.questions.categoryId, "questions.categoryId"],
  ];
  for (const [table, id, path] of checks) if (id && !(await queryOne(`select id from "${table}" where "tenantId" = $1 and id = $2`, [tenantId, id]))) throw new PortalError("One of the choices isn't there any more. Choose again.", 400, { fields: { [path]: "Choose again" } });
  if (settings.pack.programIds.length) {
    const found = await queryOne<{ count: number }>(`select count(*)::int as count from "Program" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, settings.pack.programIds]);
    if (found?.count !== new Set(settings.pack.programIds).size) throw new PortalError("One of the programmes isn't there any more. Choose again.", 400, { fields: { "pack.programIds": "Choose again" } });
  }
}

/** "Always ask for a code" only where every enquiry form people see can: the live ones, or the draft's before that. */
async function assertEnquiryCode(row: PortalRecord, before: PortalSettings, after: PortalSettings) {
  const check = enquiryCheck(after);
  if (check.mode !== "ALWAYS" || JSON.stringify(check) === JSON.stringify(enquiryCheck(before))) return;
  const live = row.liveVersionId ? await queryOne<{ document: unknown }>(`select document from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [row.tenantId, row.id, row.liveVersionId]) : null;
  const problem = enquiryCodeProblem(documentSchema.parse(live?.document ?? row.draft), check, await readyWays(row.tenantId));
  if (problem) throw new PortalError(problem.message, 400, { fields: { "enquiry.code": problem.message } });
}

/** Its addresses stop answering at once. What people sent in stays with their leads and can still be opened there. */
export async function archivePortal(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "full");
  if (!isPortalAdmin(user)) throw new PortalError("Only a workspace admin can delete a portal.", 403);
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    await findPortal(tenantId, id, tx, true);
    await execute(`update "Portal" set status = 'ARCHIVED', "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    await execute(`delete from "PortalDomain" where "tenantId" = $1 and "portalId" = $2`, [tenantId, id], tx);
    await execute(`update "PortalSession" set "revokedAt" = now() where "tenantId" = $1 and "portalId" = $2 and "revokedAt" is null`, [tenantId, id], tx);
    await execute(`update "PortalAccess" set "revokedAt" = now() where "tenantId" = $1 and "portalId" = $2 and "revokedAt" is null`, [tenantId, id], tx);
    await logPortal(tx, user, tenantId, id, "DELETED");
  });
  forgetPortalHosts();
}

const draftInput = z.object({ document: z.unknown(), baseRevision: z.number().int().min(1), force: z.boolean().optional() });
export async function saveDraft(user: PortalUser, id: string, raw: unknown) {
  const tenantId = await assertPortals(user, "write");
  const checked = draftInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const document = cleanDocument(checked.data.document);
  return withTransaction({ id: user.id, tenantId }, async (tx) => {
    const row = await findPortal(tenantId, id, tx, true);
    if (row.draftRevision !== checked.data.baseRevision && !checked.data.force) {
      throw new PortalError("Somebody else changed this portal in the meantime.", 409, { code: "DRAFT_CHANGED", extra: { by: await nameOf(tenantId, row.draftUpdatedBy), at: row.draftUpdatedAt, revision: row.draftRevision } });
    }
    return writeDraft(tx, user, row, document);
  });
}
export async function writeDraft(tx: Queryable, user: PortalUser, row: PortalRecord, document: PortalDocument) {
  const saved = await queryOne<{ draftRevision: number; draftUpdatedAt: Date }>(
    `update "Portal" set draft = $3, "draftRevision" = "draftRevision" + 1, "draftUpdatedBy" = $4, "draftUpdatedVia" = $5, "draftUpdatedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2 returning "draftRevision", "draftUpdatedAt"`,
    [row.tenantId, row.id, jsonbParam(document), user.id, via(user)], tx);
  return { revision: saved!.draftRevision, updatedAt: saved!.draftUpdatedAt, document };
}

/** The fees a step of a form can wait for: by name and when they are due, without amounts. */
export const knownFees = (tenantId: string, client?: Queryable) => query<{ id: string; name: string; dueWhen: DueWhen; portalId: string | null }>(`select id, name, "dueWhen", "portalId" from "PortalFee" where "tenantId" = $1 and "isActive" order by position, "createdAt"`, [tenantId], client);
/** What is wrong with a document, also with what only the database knows (deleted pictures, closed programmes). */
export async function problemsOf(tenantId: string, portalId: string, document: PortalDocument, client?: Queryable, knownWays?: ReadyWays): Promise<PortalProblem[]> {
  const assets = await query<{ id: string }>(`select id from "PortalAsset" where "tenantId" = $1 and "portalId" = $2 and "deletedAt" is null`, [tenantId, portalId], client);
  const programs = await query<{ id: string }>(`select id from "Program" where "tenantId" = $1 and "isActive"`, [tenantId], client);
  const fees = (await knownFees(tenantId, client)).filter((fee) => !fee.portalId || fee.portalId === portalId);
  const portal = await queryOne<{ on: boolean | null; enquiry: unknown }>(`select (settings -> 'interviews' ->> 'on')::boolean as on, settings -> 'enquiry' as enquiry from "Portal" where "tenantId" = $1 and id = $2`, [tenantId, portalId], client);
  const check = enquiryCheck(readPortalSettings(portal?.enquiry ? { enquiry: portal.enquiry } : {})), ready = check.mode === "ALWAYS" ? knownWays ?? (client ? undefined : await readyWays(tenantId)) : undefined;
  return portalProblems(document, { interviews: !!portal?.on, ...(ready ? { enquiryCode: { check, ready } } : {}), fees, assetIds: new Set(assets.map((row) => row.id)), programIds: new Set(programs.map((row) => row.id)) });
}
export async function draftProblems(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "read");
  return { problems: await problemsOf(tenantId, id, documentSchema.parse((await findPortal(tenantId, id)).draft)) };
}

export async function listVersions(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "read");
  const row = await findPortal(tenantId, id);
  const [versions, log] = await Promise.all([
    query<any>(`select v.id, v.number, v.note, v."createdAt", u.name as "createdBy", v."createdVia" as via from "PortalVersion" v left join "User" u on u.id = v."createdBy" and u."tenantId" = v."tenantId" where v."tenantId" = $1 and v."portalId" = $2 order by v.number desc limit 200`, [tenantId, id]),
    query<any>(`select l.id, l.action, v.number as version, l."actorName" as actor, l.details, l."createdAt" from "PortalLog" l left join "PortalVersion" v on v.id = l."versionId" and v."tenantId" = l."tenantId" where l."tenantId" = $1 and l."portalId" = $2 order by l."createdAt" desc limit 200`, [tenantId, id]),
  ]);
  return { versions: versions.map((version) => ({ ...version, isLive: version.id === row.liveVersionId, isStaging: version.id === row.stagingVersionId })), log };
}
export async function getVersion(user: PortalUser, id: string, versionId: string) {
  const tenantId = await assertPortals(user, "read");
  await findPortal(tenantId, id);
  const row = await queryOne<{ document: unknown; number: number }>(`select document, number from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, id, versionId]);
  if (!row) throw new PortalError("This version isn't there.", 404);
  return { number: row.number, document: documentSchema.parse(row.document) };
}

const publishInput = z.object({ to: z.enum(["STAGING", "LIVE"]), versionId: z.string().max(100).nullish(), note: z.string().trim().max(500).nullish(), baseRevision: z.number().int().optional() });
export async function publishPortal(user: PortalUser, id: string, raw: unknown) {
  const tenantId = await assertPortals(user, "write");
  const checked = publishInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { to, versionId, note, baseRevision } = checked.data;
  if (to === "LIVE") assertMayPublishLive(user);
  const ways = to === "LIVE" ? await readyWays(tenantId) : undefined; // Takes a connection of its own.
  const version = await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const row = await findPortal(tenantId, id, tx, true);
    if (baseRevision !== undefined && !versionId && baseRevision !== row.draftRevision) throw new PortalError("The draft changed since you looked at it. Look at it again before you publish.", 409, { code: "DRAFT_CHANGED", extra: { by: await nameOf(tenantId, row.draftUpdatedBy), at: row.draftUpdatedAt, revision: row.draftRevision } });
    const stored = versionId ? await queryOne<{ id: string; number: number; document: unknown; createdAt: Date }>(`select id, number, document, "createdAt" from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, id, versionId], tx) : null;
    if (versionId && !stored) throw new PortalError("This version isn't there.", 404);
    const document = documentSchema.parse(stored ? stored.document : row.draft);
    const problems = (await problemsOf(tenantId, id, document, tx, ways)).filter((problem) => problem.level === "stop");
    // Staging is for trying: only live has to be free of what would break for visitors.
    if (to === "LIVE" && problems.length) throw new PortalError(problems.length === 1 ? problems[0].message : `${problems.length} things have to be put right before this can go live.`, 422, { code: "HAS_PROBLEMS", extra: { problems } });
    let target = stored ? { id: stored.id, number: stored.number, createdAt: stored.createdAt } : null;
    if (!target) {
      const hash = documentHash(document);
      // Publishing the same thing twice doesn't make a second version.
      target = await queryOne(`select id, number, "createdAt" from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and "contentHash" = $3 and number = $4`, [tenantId, id, hash, row.nextVersion - 1], tx)
        ?? await queryOne(`insert into "PortalVersion" (id, "tenantId", "portalId", number, document, "contentHash", note, "createdBy", "createdVia") values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id, number, "createdAt"`,
          [randomUUID(), tenantId, id, row.nextVersion, jsonbParam(document), hash, note || null, user.id, via(user)], tx);
      if (target!.number === row.nextVersion) await execute(`update "Portal" set "nextVersion" = "nextVersion" + 1 where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    }
    const older = to === "LIVE" && row.liveVersionId ? (await queryOne<{ number: number }>(`select number from "PortalVersion" where id = $1`, [row.liveVersionId], tx))?.number ?? 0 : 0;
    await execute(`update "Portal" set "${to === "LIVE" ? "liveVersionId" : "stagingVersionId"}" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, target!.id], tx);
    await logPortal(tx, user, tenantId, id, to === "STAGING" ? "TO_STAGING" : target!.number < older ? "WENT_BACK" : "TO_LIVE", target!.id, { version: target!.number, ...(note ? { note } : {}) });
    return target!;
  });
  return { version };
}

export async function restoreVersion(user: PortalUser, id: string, versionId: unknown) {
  const tenantId = await assertPortals(user, "write");
  const { document, number } = await getVersion(user, id, String(versionId ?? ""));
  return withTransaction({ id: user.id, tenantId }, async (tx) => {
    const row = await findPortal(tenantId, id, tx, true);
    const saved = await writeDraft(tx, user, row, cleanDocument(document));
    await logPortal(tx, user, tenantId, id, "RESTORED", String(versionId), { version: number });
    return saved;
  });
}
