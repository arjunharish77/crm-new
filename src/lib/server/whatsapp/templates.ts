import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { createAuditLog, getLeadForTenant } from "@/lib/server/crm";
import { chatBlankContext, hiddenSources, mergeCatalogue } from "@/lib/server/whatsapp/blanks";
import { BLANK_SOURCE, blankRules, blankSettings, idList, isMergeSource, NO_DEFAULT, setupState, shownBlanks, templateOnNumber, templateType, TEMPLATE_TYPES, usesOpportunity, type BlankSetting, type SetupState, type TemplateType } from "@/lib/whatsapp/blanks";
import { checkHeaderFile, checkHeaderFileSize, storeHeaderFile, type KeptFile } from "@/lib/server/whatsapp/template-files";
import { inTenant, requireWhatsApp, usesLeads, WhatsAppError, writesThroughOpportunity, type WhatsAppErrorCode, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { logEvent } from "@/lib/server/logger";
import { safeFileName } from "@/lib/storage/attachment-policy";
import { loadConnection, metaSetupError, openConnectionSecrets, parseInput, setHealth, storedAppId } from "@/lib/server/whatsapp/connections";
import { metaCreateTemplate, metaTemplates, metaUploadSample, type SampleUploadOutcome } from "@/lib/server/whatsapp/meta-client";
import { checkFile, sampleFileFits } from "@/lib/whatsapp/files";
import type { StepVariable } from "@/lib/whatsapp/automation-step";
import {
  draftComponents, draftProblems, FLOW_NOTE, hasFlowButton, isLoginCodeTemplate, locationValue, metaTemplateRequest, parseExpiry, templateBlockedReason, templateFields,
  type TemplateComponent, type TemplateDraft, type TemplateField,
} from "@/lib/whatsapp/templates";

/** What fills one blank: `editable` is "Users may change this value" (W12; src/lib/whatsapp/blanks.ts has the rules). */
export type TemplateVariable = StepVariable & { editable?: boolean };

// Templates are approved by Meta. They can be written in Meta and synced, or written in the CRM and
// sent to Meta from here (owner, 23 Dec 2026). The CRM keeps a copy, and an admin sets what fills each
// blank and whether the person sending may change it (W12, 25 Dec 2026). A template can be limited to
// some of its account's numbers (W14).

export type TemplateRow = {
  id: string; connectionId: string; name: string; language: string; category: "MARKETING" | "UTILITY" | "AUTHENTICATION"; status: string;
  components: TemplateComponent[]; variables: Record<string, TemplateVariable>; isHidden: boolean; syncedAt: Date | null;
  /** There before blanks could be locked and not saved since: an unmatched blank is still typed by the sender. */
  legacyBlanks?: boolean;
  /** The numbers it may be sent from (a list of ids); null for every number of its account. */
  numberIds?: unknown;
};
export const TEMPLATE_COLUMNS = `t.id, t."connectionId", t.name, t.language, t.category, t.status, t.components, t.variables, t."isHidden", t."syncedAt", t."legacyBlanks", t."numberIds"`;
/** "This template may be sent from this number" for a query with "WhatsAppTemplate" as t and "WhatsAppNumber" as n. */
export const TEMPLATE_ON_NUMBER_SQL = `(t."connectionId" = n."connectionId" and (t."numberIds" is null or t."numberIds" @> to_jsonb(n.id)))`;

const CATEGORIES = new Set(["MARKETING", "UTILITY", "AUTHENTICATION"]);
const variableSchema = z.object({
  source: z.string().regex(BLANK_SOURCE), value: z.string().max(1024).optional(), fallback: z.string().max(1024).optional(), editable: z.boolean().optional(),
  // W15. A heading's place. A heading's file is never taken from here: it is uploaded on its own (saveTemplateFile), and what the browser echoes back is ignored.
  location: z.object({ latitude: z.union([z.number(), z.string().max(40)]), longitude: z.union([z.number(), z.string().max(40)]), name: z.string().max(200).optional(), address: z.string().max(300).optional() }).strict().optional(),
  file: z.unknown().optional(),
}).strict();
type GivenSetting = z.infer<typeof variableSchema>;

/**
 * The settings an admin sent, as they are kept: each blank's choice has to fit what the blank is (W15).
 * A heading's file stays the stored one, with the ids Meta gave it; a file blank the request doesn't
 * mention keeps its setting. Anything that doesn't fit is refused, not corrected.
 */
function settingsToKeep(fields: TemplateField[], stored: Record<string, BlankSetting>, given: Record<string, GivenSetting>): Record<string, BlankSetting> {
  const invalid = () => new WhatsAppError("TEMPLATE_VARIABLES_INVALID");
  const out: Record<string, BlankSetting> = {};
  for (const field of fields) {
    const item = given[field.key], kind = field.kind ?? "text";
    const editable = item && typeof item.editable === "boolean" ? { editable: item.editable } : {};
    if (kind === "file") {
      const kept = stored[field.key]?.source === "file" && stored[field.key].file ? stored[field.key] : null;
      if (!item) { if (kept) out[field.key] = kept; continue; }
      if (item.source !== "file" && item.source !== NO_DEFAULT) throw invalid();
      out[field.key] = item.source === "file" && kept ? { source: "file", file: kept.file, ...(kept.uploads ? { uploads: kept.uploads } : {}), ...editable } : { source: NO_DEFAULT, ...editable };
      continue;
    }
    if (!item) continue;
    if (kind === "location") {
      const place = item.source === "location" ? locationValue(item.location) : null;
      if (item.source !== NO_DEFAULT && !place) throw invalid();
      out[field.key] = place ? { source: "location", location: place, ...editable } : { source: NO_DEFAULT, ...editable };
    } else if (kind === "expiry") {
      const ends = item.source === "after" || item.source === "at" ? parseExpiry(`${item.source}:${item.value ?? ""}`) : null;
      if (item.source !== NO_DEFAULT && !ends) throw invalid();
      out[field.key] = ends ? { source: item.source, value: item.value!, ...editable } : { source: NO_DEFAULT, ...editable };
    } else {
      if (item.source !== NO_DEFAULT && item.source !== "text" && !isMergeSource(item.source)) throw invalid();
      // A coupon or login code written here can't be longer than Meta takes.
      if (item.source === "text" && field.maxLength && (item.value ?? "").trim().length > field.maxLength) throw new WhatsAppError("VALUE_TOO_LONG");
      out[field.key] = { source: item.source, ...(item.source === "text" ? { value: item.value ?? "" } : {}), ...(isMergeSource(item.source) && item.fallback?.trim() ? { fallback: item.fallback } : {}), ...editable };
    }
  }
  return out;
}

/** The settings as a browser gets them: a file by its name, type and size, never where it is stored or the ids Meta gave it. */
export function settingsForBrowser(raw: unknown): Record<string, BlankSetting> {
  return Object.fromEntries(Object.entries(blankSettings(raw)).map(([key, item]) => {
    const { uploads: _uploads, file, ...rest } = item;
    void _uploads;
    return [key, file ? { ...rest, file: { mimeType: file.mimeType, fileName: file.fileName, size: file.size } } : rest];
  }));
}
const templateChange = z.object({
  variables: z.record(z.string().max(120), variableSchema).optional(), isHidden: z.boolean().optional(),
  /** "Use on these numbers": a list of the account's numbers, or null for every number of the account. */
  numberIds: z.array(z.string().min(1).max(100)).max(200).nullable().optional(),
}).strict();

export async function syncTemplates(user: WhatsAppUser, connectionId: string) {
  const row = await inTenant(user, async (tx) => loadConnection(tx, await requireWhatsApp(tx, user, "admin"), connectionId));
  if (row.status !== "ACTIVE" || row.provider !== "META") throw new WhatsAppError("CONNECTION_OFF");
  let found: Array<Record<string, unknown>>;
  try {
    found = await metaTemplates(openConnectionSecrets(row), row.accountId);
  } catch (error) {
    const refusal = metaSetupError(error);
    if (refusal.code !== "META_UNAVAILABLE") await inTenant(user, (tx) => setHealth(tx, row.tenantId, connectionId, refusal.code));
    throw refusal;
  }
  const rows = found.map((item) => ({
    externalId: String(item.id ?? ""), name: String(item.name ?? ""), language: String(item.language ?? ""), category: String(item.category ?? "").toUpperCase(),
    status: String(item.status ?? "").toUpperCase(), components: Array.isArray(item.components) ? item.components : [],
  })).filter((item) => /^[A-Za-z0-9_]{1,512}$/.test(item.name) && /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8})?$/.test(item.language) && CATEGORIES.has(item.category) && /^[A-Z][A-Z_]{1,39}$/.test(item.status));
  await inTenant(user, async (tx) => {
    for (const item of rows) {
      await tx.query(
        // A template that is new here was never matched under the old rule: its blanks need set-up (W12).
        `insert into public."WhatsAppTemplate" (id, "tenantId", "connectionId", source, "externalId", name, language, category, status, components, "syncedAt", "legacyBlanks")
         values ($1, $2, $3, 'SYNCED', $4, $5, $6, $7, $8, $9, now(), false)
         on conflict ("connectionId", name, language) do update set "externalId" = excluded."externalId", category = excluded.category, status = excluded.status,
           components = excluded.components, "syncedAt" = now(), "updatedAt" = now()`,
        [randomUUID(), row.tenantId, connectionId, item.externalId, item.name, item.language, item.category, item.status, JSON.stringify(item.components)]);
    }
    await tx.query(
      `update public."WhatsAppTemplate" set status = 'REMOVED', "updatedAt" = now()
        where "tenantId" = $1 and "connectionId" = $2 and source = 'SYNCED' and status <> 'REMOVED' and not ((name || '|' || language) = any($3::text[]))`,
      [row.tenantId, connectionId, rows.map((item) => `${item.name}|${item.language}`)]);
    await tx.query(`update public."WhatsAppConnection" set "templatesSyncedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, connectionId]);
    await setHealth(tx, row.tenantId, connectionId, null);
  });
  return { synced: rows.length, skipped: found.length - rows.length };
}

const view = (row: TemplateRow) => ({
  id: row.id, connectionId: row.connectionId, name: row.name, language: row.language, category: row.category, status: row.status,
  components: row.components, variables: settingsForBrowser(row.variables), isHidden: row.isHidden, syncedAt: row.syncedAt,
  /** `blockedReason`: why a person can't send it from a chat or a campaign; null when they can. */
  fields: templateFields(row.components, row.category), blockedReason: templateBlockedReason(row),
  /** A login-code template: never from a chat or a campaign, but an automation step can send it (W15). */
  automationOnly: isLoginCodeTemplate(row) && !templateBlockedReason(row, "automation"),
  /** Something to know about a template that can be sent (its form button goes without data). */
  note: hasFlowButton(row.components) && !templateBlockedReason(row) ? FLOW_NOTE : null,
  /** Whether every blank can be filled, and whether it still runs under the rule from before locks (W12). */
  setup: setupState(row), type: templateType(row),
  /** The numbers it may be sent from; null for every number of its account (W14). */
  numberIds: idList(row.numberIds),
});
export type TemplateView = ReturnType<typeof view>;

const text = (max: number) => z.string().max(max);
const draftSchema = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/), language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/), category: z.enum(["MARKETING", "UTILITY"]),
  header: text(200).optional(), body: text(4000), footer: text(200).optional(),
  /** A picture, video or file on top (owner, 26 Dec 2026); its sample file travels beside the draft, see `createTemplateFromForm`. */
  headerMedia: z.enum(["IMAGE", "VIDEO", "DOCUMENT"]).optional(),
  buttons: z.array(z.union([
    z.object({ type: z.literal("QUICK_REPLY"), text: text(100) }).strict(),
    z.object({ type: z.literal("URL"), text: text(100), url: text(2000) }).strict(),
    z.object({ type: z.literal("PHONE_NUMBER"), text: text(100), phone: text(40) }).strict(),
  ])).max(10).optional(),
  examples: z.record(z.string().max(120), text(400)).optional(),
  variables: z.record(z.string().max(120), variableSchema).optional(),
}).strict();

/** The sample file of a new template's picture, video or file heading. `keep`: also make it the template's default file. */
export type TemplateSample = { name: string; bytes: Buffer; keep: boolean };

// Meta's refusal of a sample file, as the admin who can fix it reads it.
const SAMPLE_REFUSALS: Record<Extract<SampleUploadOutcome, { ok: false }>["reason"], WhatsAppErrorCode> = {
  UNAVAILABLE: "META_UNAVAILABLE", TOKEN: "ACCESS_TOKEN_REFUSED", APP_SECRET: "APP_SECRET_INVALID", APP_ID: "APP_ID_REFUSED", PERMISSION: "SAMPLE_UPLOAD_NOT_ALLOWED", FILE: "SAMPLE_FILE_REFUSED",
};

/**
 * Writes a template in the CRM and sends it to Meta for review. Meta's refusal comes back in its own words.
 * With a picture, video or file on top (`headerMedia`) Meta reviews the template with a sample file: the
 * sample is checked here, given to Meta under the connection's App ID, and the handle Meta returns goes
 * into the request. A connection without an App ID is refused before anything is sent to Meta. With
 * `sample.keep` the same file becomes the template's default file, so the admin doesn't upload it twice.
 */
export async function createTemplate(user: WhatsAppUser, connectionId: string, input: unknown, sample: TemplateSample | null = null) {
  const { variables, ...given } = parseInput(draftSchema, input);
  const media = given.headerMedia ?? null;
  if (sample && !media) throw new WhatsAppError("REQUEST_INVALID");
  // The sample's own refusals come first, in their own words: a wrong type, too large, content that isn't what its name says.
  let sampleType: string | null = null;
  if (sample && media) {
    sampleType = checkHeaderFile(media, sample.name, sample.bytes);
    const checked = checkFile(sample.name, sample.bytes.length);
    if (!checked.ok || !sampleFileFits(media, checked.type.mimeType, checked.type.kind)) throw new WhatsAppError("SAMPLE_FILE_TYPE");
  }
  const draft: TemplateDraft = { ...given, sample: sample ? { name: sample.name, size: sample.bytes.length } : null };
  if (draftProblems(draft).length) throw new WhatsAppError("TEMPLATE_DRAFT_INVALID");
  const components = draftComponents(draft);
  const fields = templateFields(components, draft.category);
  const known = new Set(fields.map((field) => field.key));
  if (variables && Object.keys(variables).some((key) => !known.has(key))) throw new WhatsAppError("TEMPLATE_VARIABLES_INVALID");
  const settings = settingsToKeep(fields, {}, variables ?? {});
  const row = await inTenant(user, async (tx) => loadConnection(tx, await requireWhatsApp(tx, user, "admin"), connectionId));
  if (row.status !== "ACTIVE" || row.provider !== "META") throw new WhatsAppError("CONNECTION_OFF");
  const secrets = openConnectionSecrets(row);
  let handle: string | undefined;
  let kept: KeptFile | null = null;
  if (sample && media && sampleType) {
    const appId = storedAppId(row);
    if (!appId) throw new WhatsAppError("APP_ID_MISSING");
    // Kept before Meta is asked: a full storage or a failed write stops here, not after Meta has the template.
    if (sample.keep) kept = await storeHeaderFile(user, media, sample.name, sample.bytes, `templates/${randomUUID()}`);
    const uploaded = await metaUploadSample(secrets, appId, { bytes: sample.bytes, mimeType: sampleType, fileName: kept?.file.fileName ?? safeFileName(sample.name) });
    if (!uploaded.ok) { await kept?.discard(); throw new WhatsAppError(SAMPLE_REFUSALS[uploaded.reason]); }
    handle = uploaded.handle;
    if (kept) settings["header.media"] = { source: "file", file: kept.file, editable: settings["header.media"]?.editable === true };
  }
  const outcome = await metaCreateTemplate(secrets, row.accountId, metaTemplateRequest(draft, handle));
  if (!outcome.ok) {
    await kept?.discard();
    if (outcome.unavailable) throw new WhatsAppError("META_UNAVAILABLE");
    return { created: false as const, reason: outcome.message ?? "Meta didn't accept this template." };
  }
  const created = await inTenant(user, async (tx) => {
    const category = CATEGORIES.has(outcome.category) ? outcome.category : draft.category;
    const saved = (await tx.query<{ id: string }>(
      `insert into public."WhatsAppTemplate" (id, "tenantId", "connectionId", source, "externalId", name, language, category, status, components, variables, "updatedBy", "syncedAt", "legacyBlanks")
       values ($1, $2, $3, 'SYNCED', $4, $5, $6, $7, $8, $9, $10, $11, now(), false)
       on conflict ("connectionId", name, language) do update set "externalId" = excluded."externalId", category = excluded.category, status = excluded.status,
         components = excluded.components, variables = excluded.variables, "updatedBy" = excluded."updatedBy", "syncedAt" = now(), "updatedAt" = now(), "legacyBlanks" = false
       returning id`,
      [randomUUID(), row.tenantId, connectionId, outcome.id || null, draft.name, draft.language, category, outcome.status, JSON.stringify(components), JSON.stringify(settings), user.id])).rows[0];
    await createAuditLog(user as never, "CREATE", "WHATSAPP_TEMPLATE", saved.id, null, null, {
      name: draft.name, language: draft.language, category, status: outcome.status,
      ...(media && sample ? { heading: media, sample: { fileName: safeFileName(sample.name), size: sample.bytes.length, keptAsDefault: !!kept } } : {}),
    }, tx as never);
    return { created: true as const, template: view(await loadTemplate(tx, row.tenantId, saved.id)) };
  }).catch(async (error) => { await kept?.discard(); throw error; });
  // Counted towards the workspace's storage. Meta already has the template, so a failure here doesn't undo it.
  await kept?.record("WHATSAPP_TEMPLATE", created.template.id).catch((error) => logEvent("error", "whatsapp_template_file_not_recorded", { tenantId: row.tenantId, templateId: created.template.id, code: (error as { code?: string })?.code ?? "RECORD_FAILED" }));
  return created;
}

/** The largest sample is a 25 MB PDF; the rest is room for the draft beside it and the form's own lines. */
const MAX_FORM_BYTES = 26 * 1024 * 1024;

/**
 * "New template" with a picture, video or file on top: a form with `draft` (the same JSON the plain request
 * carries), `sample` (the file Meta reviews the template with) and `keepSample` ("true": also the
 * template's default file). Who is asking comes first: someone who isn't an admin is told so, whatever they
 * sent, and their file is never read. `sizeSaid`: the request's own length; one that says it is larger than
 * any sample may be is refused before it is read, and a file over its type's limit before it is copied.
 */
export async function createTemplateFromForm(user: WhatsAppUser, connectionId: string, readForm: () => Promise<FormData>, sizeSaid: number | null = null) {
  await inTenant(user, (tx) => requireWhatsApp(tx, user, "admin"));
  if (sizeSaid !== null && sizeSaid > MAX_FORM_BYTES) throw new WhatsAppError("FILE_TOO_LARGE");
  const form = await readForm().catch(() => null);
  const upload = form?.get("sample") ?? null, draft = form?.get("draft");
  if (!form || typeof draft !== "string" || draft.length > 100_000 || (upload !== null && !(upload instanceof File))) throw new WhatsAppError("REQUEST_INVALID");
  let input: unknown;
  try { input = JSON.parse(draft); } catch { throw new WhatsAppError("REQUEST_INVALID"); }
  if (!upload) return createTemplate(user, connectionId, input);
  const checked = checkFile(upload.name, upload.size);
  if (!checked.ok) throw new WhatsAppError(checked.code);
  return createTemplate(user, connectionId, input, { name: upload.name, bytes: Buffer.from(await upload.arrayBuffer()), keep: form.get("keepSample") === "true" });
}

/** Every template, for the settings page. */
export async function listTemplatesForAdmin(user: WhatsAppUser) {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const rows = (await tx.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t where t."tenantId" = $1 order by t.name, t.language`, [tenantId])).rows;
    return rows.map(view);
  });
}

export async function updateTemplate(user: WhatsAppUser, id: string, input: unknown) {
  const data = parseInput(templateChange, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const row = await loadTemplate(tx, tenantId, id);
    const fields = templateFields(row.components, row.category);
    const known = new Set(fields.map((field) => field.key));
    if (data.variables && Object.keys(data.variables).some((key) => !known.has(key))) throw new WhatsAppError("TEMPLATE_VARIABLES_INVALID");
    // Each choice has to fit its blank; a heading's file stays the one that was uploaded (W15).
    const settings = data.variables ? settingsToKeep(fields, blankSettings(row.variables), data.variables) : null;
    if (data.numberIds) {
      // Only numbers of the template's own account: Meta keeps templates per account.
      const own = new Set((await tx.query<{ id: string }>(`select id from public."WhatsAppNumber" where "tenantId" = $1 and "connectionId" = $2`, [tenantId, row.connectionId])).rows.map((number) => number.id));
      if (data.numberIds.some((numberId) => !own.has(numberId))) throw new WhatsAppError("NUMBERS_INVALID");
    }
    // Saving the blanks once puts the template under the new rule: a blank left without a default and
    // without its switch now needs set-up, instead of being typed by whoever sends it.
    await tx.query(
      `update public."WhatsAppTemplate" set variables = coalesce($3::jsonb, variables), "isHidden" = coalesce($4, "isHidden"), "updatedBy" = $5, "updatedAt" = now(),
          "legacyBlanks" = case when $3::jsonb is null then "legacyBlanks" else false end, "numberIds" = case when $6 then $7::jsonb else "numberIds" end
        where "tenantId" = $1 and id = $2`,
      [tenantId, id, settings ? JSON.stringify(settings) : null, data.isHidden ?? null, user.id, data.numberIds !== undefined, data.numberIds ? JSON.stringify([...new Set(data.numberIds)]) : null]);
    await createAuditLog(user as never, "UPDATE", "WHATSAPP_TEMPLATE", id, null, null, { name: row.name, language: row.language, ...data, ...(settings ? { variables: settingsForBrowser(settings) } : {}) }, tx as never);
    return view(await loadTemplate(tx, tenantId, id));
  });
}

/**
 * The default picture, video or file of a heading (or of a carousel's card), W15. Saved at once, on its
 * own: checked against what the heading takes and WhatsApp's limits, kept in private storage, and set as
 * that blank's default. The blank's switch ("Users may change this value") stays as it was. An earlier
 * default file is kept: messages already sent with it still show it.
 */
export async function saveTemplateFile(user: WhatsAppUser, id: string, form: FormData | null) {
  // Who is asking comes first: someone who isn't an admin is told so, whatever they sent.
  const row = await inTenant(user, async (tx) => loadTemplate(tx, await requireWhatsApp(tx, user, "admin"), id));
  const key = String(form?.get("key") ?? ""), upload = form?.get("file");
  if (!form || !(upload instanceof File) || !key || key.length > 120) throw new WhatsAppError("REQUEST_INVALID");
  const field = templateFields(row.components, row.category).find((item) => item.key === key && item.kind === "file");
  if (!field?.media) throw new WhatsAppError("TEMPLATE_NO_FILE_BLANK");
  checkHeaderFileSize(field.media, upload.name, upload.size);
  const kept = await storeHeaderFile(user, field.media, upload.name, Buffer.from(await upload.arrayBuffer()), `templates/${id}`);
  let saved;
  try {
    saved = await inTenant(user, async (tx) => {
      const tenantId = await requireWhatsApp(tx, user, "admin");
      const now = (await tx.query<{ variables: unknown }>(`select variables from public."WhatsAppTemplate" where "tenantId" = $1 and id = $2 for update`, [tenantId, id])).rows[0];
      if (!now) throw new WhatsAppError("TEMPLATE_UNAVAILABLE");
      const before = blankSettings(now.variables)[key];
      const setting: BlankSetting = { source: "file", file: kept.file, editable: before?.editable === true };
      await tx.query(`update public."WhatsAppTemplate" set variables = coalesce(variables, '{}'::jsonb) || jsonb_build_object($3::text, $4::jsonb), "updatedBy" = $5, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
        [tenantId, id, key, JSON.stringify(setting), user.id]);
      await createAuditLog(user as never, "UPDATE", "WHATSAPP_TEMPLATE", id, null, null, { name: row.name, language: row.language, file: { blank: key, fileName: kept.file.fileName, size: kept.file.size } }, tx as never);
      return view(await loadTemplate(tx, tenantId, id));
    });
  } catch (error) {
    await kept.discard();
    throw error;
  }
  // Counted towards the workspace's storage. The template points at the file by now, so a failure here must not remove it.
  await kept.record("WHATSAPP_TEMPLATE", id).catch((error) => logEvent("error", "whatsapp_template_file_not_recorded", { tenantId: user.tenantId, templateId: id, code: (error as { code?: string })?.code ?? "RECORD_FAILED" }));
  return saved;
}

export async function loadTemplate(client: Queryable, tenantId: string, id: string): Promise<TemplateRow> {
  const row = (await client.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t where t."tenantId" = $1 and t.id = $2`, [tenantId, id])).rows[0];
  if (!row) throw new WhatsAppError("TEMPLATE_UNAVAILABLE");
  return row;
}

/**
 * What the chat's template form shows for one number and lead (W12 to W14): the templates this number may
 * send, each blank as this person sees it (a locked one filled in, one from a field hidden from them as a
 * placeholder), the fields they may insert into a blank they can change, and the lead's open opportunities.
 * A template whose blanks aren't set up is listed last with `setupNeeded`; the server refuses to send it.
 */
export async function chatTemplateForm(user: WhatsAppUser, input: { numberId: string; leadId: string | null; opportunityId?: string | null }) {
  const lead = input.leadId ? ((await getLeadForTenant(user as never, input.leadId)) as Record<string, unknown> | null) : null;
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    const rows = (await tx.query<TemplateRow>(
      `select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t join public."WhatsAppNumber" n on n."tenantId" = t."tenantId" and ${TEMPLATE_ON_NUMBER_SQL}
        where t."tenantId" = $1 and n.id = $2 and n."isActive" and not t."isHidden" and t.status = 'APPROVED' order by t.name, t.language`, [tenantId, input.numberId])).rows;
    // Their lead, or the lead of an opportunity they work on (owner decision, 27 Dec 2026): its other fields are then placeholders.
    if (input.leadId && !(lead && usesLeads(user, "write")) && !(await writesThroughOpportunity(tx, user, input.leadId, input.opportunityId))) throw new WhatsAppError("LEAD_NOT_FOUND");
    const usable = rows.filter((row) => !templateBlockedReason(row)).map((row) => ({ row, rules: blankRules(row) }));
    const catalogue = await mergeCatalogue(tx, tenantId);
    const context = await chatBlankContext(tx, user, tenantId, {
      leadId: input.leadId, opportunityId: input.opportunityId ?? null,
      sources: [...catalogue.map((field) => field.source), ...usable.flatMap((item) => item.rules.map((rule) => rule.source))],
    });
    const templates = usable.map(({ row, rules }) => {
      const shown = shownBlanks(rules, context.values, context.hidden);
      return {
        id: row.id, name: row.name, language: row.language, category: row.category, components: row.components, fields: templateFields(row.components, row.category),
        // A place travels as JSON text, an offer's end as "after:48h" or "at:2027-01-05T18:00", a file by its name.
        values: Object.fromEntries(shown.map((blank) => [blank.key, blank.value])),
        blanks: shown.map((blank) => ({ key: blank.key, editable: blank.editable, masked: blank.masked, ...(blank.kind !== "text" ? { kind: blank.kind } : {}), ...(blank.media ? { media: blank.media } : {}), ...(blank.file !== undefined ? { file: blank.file } : {}) })),
        note: hasFlowButton(row.components) ? FLOW_NOTE : null,
        setupNeeded: rules.some((rule) => !rule.ready), usesOpportunity: usesOpportunity(rules.map((rule) => rule.source)),
      };
    });
    return {
      templates: [...templates.filter((item) => !item.setupNeeded), ...templates.filter((item) => item.setupNeeded)],
      // What this person may put into a blank they can change: only fields they may see that hold something for this lead.
      insertable: catalogue.filter((field) => isMergeSource(field.source) && !context.hidden.has(field.source) && context.values[field.source]).map((field) => ({ ...field, value: context.values[field.source] })),
      opportunities: context.opportunities, opportunityId: context.opportunityId, chooseOpportunity: context.mustChoose,
    };
  });
}

/** Templates a person can send from one number, with the blanks filled for the lead they're writing to. */
export async function listTemplatesForChat(user: WhatsAppUser, input: { numberId: string; leadId: string | null; opportunityId?: string | null }) {
  return (await chatTemplateForm(user, input)).templates;
}

const pageQuery = z.object({
  connectionId: z.string().max(100).optional(), numberId: z.string().max(100).optional(), provider: z.enum(["META", "ENGATI"]).optional(),
  category: z.enum(["MARKETING", "UTILITY", "AUTHENTICATION"]).optional(), status: z.string().regex(/^[A-Z][A-Z_]{1,39}$/).optional(),
  type: z.enum(Object.keys(TEMPLATE_TYPES) as [TemplateType, ...TemplateType[]]).optional(), setup: z.enum(["READY", "NEEDS_SETUP", "OLD_RULE"]).optional(),
  search: z.string().trim().max(80).optional(), page: z.coerce.number().int().min(1).max(10_000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();
/** The most templates one workspace's list reads; Meta allows a few thousand per account at most. */
const LIST_LIMIT = 5000;

/**
 * One page of the settings list (W14), with what each filter can offer. A template's type and whether
 * it needs set-up are worked out from its parts, so the workspace's templates are read and narrowed
 * here, and only the asked-for page goes to the browser.
 */
export async function listTemplatesPage(user: WhatsAppUser, input: unknown) {
  const filter = parseInput(pageQuery, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const rows = (await tx.query<TemplateRow & { provider: string }>(
      `select ${TEMPLATE_COLUMNS}, c.provider from public."WhatsAppTemplate" t join public."WhatsAppConnection" c on c.id = t."connectionId" and c."tenantId" = t."tenantId"
        where t."tenantId" = $1 order by t.name, t.language, t.id limit ${LIST_LIMIT}`, [tenantId])).rows;
    const number = filter.numberId ? (await tx.query<{ id: string; connectionId: string }>(`select id, "connectionId" from public."WhatsAppNumber" where "tenantId" = $1 and id = $2`, [tenantId, filter.numberId])).rows[0] ?? null : null;
    const all = rows.map((row) => ({ ...view(row), provider: row.provider }));
    const needle = filter.search?.toLowerCase() ?? "";
    const matching = all.filter((row) =>
      (!filter.connectionId || row.connectionId === filter.connectionId) && (!filter.numberId || (!!number && templateOnNumber(row, number))) && (!filter.provider || row.provider === filter.provider)
      && (!filter.category || row.category === filter.category) && (!filter.status || row.status === filter.status) && (!filter.type || row.type === filter.type)
      // "Needs set-up" is about templates that could otherwise be sent.
      && (!filter.setup || (row.setup === filter.setup && !row.blockedReason)) && (!needle || `${row.name} ${row.name.replace(/_/g, " ")}`.toLowerCase().includes(needle)));
    const count = (state: SetupState) => all.filter((row) => row.setup === state && !row.blockedReason).length;
    const start = (filter.page - 1) * filter.pageSize;
    return {
      templates: matching.slice(start, start + filter.pageSize), total: matching.length, page: filter.page, pageSize: filter.pageSize,
      // What the filters offer: only what this workspace's templates have.
      facets: {
        statuses: [...new Set(all.map((row) => row.status))].sort(), categories: [...new Set(all.map((row) => row.category))].sort(),
        types: (Object.keys(TEMPLATE_TYPES) as TemplateType[]).filter((type) => all.some((row) => row.type === type)), providers: [...new Set(all.map((row) => row.provider))].sort(),
        needsSetup: count("NEEDS_SETUP"), oldRule: count("OLD_RULE"), all: all.length,
      },
    };
  });
}

/**
 * Every field a blank can read, for the screens where what fills a blank is chosen (Settings › Templates,
 * the automation step). Someone who isn't an admin is not told about fields hidden from them.
 */
export async function templateMergeFields(user: WhatsAppUser) {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const fields = await mergeCatalogue(tx, tenantId);
    if (user.isTenantAdmin === true || user.isPlatformAdmin === true) return { fields };
    const hidden = hiddenSources(user, fields.map((field) => field.source));
    return { fields: fields.filter((field) => !hidden.has(field.source)) };
  });
}
