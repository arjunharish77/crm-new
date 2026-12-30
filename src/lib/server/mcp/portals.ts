import { randomUUID } from "node:crypto";
import { blockWords, portalDiff, questionWords, type ChangeState } from "@/lib/portals/diff";
import { PORTAL_ICON_NAMES } from "@/components/portal-site/icon-names";
import { appBaseUrlString } from "@/lib/app-url";
import { jsonbParam, query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { documentSchema, parseDocument, walkNodes, type PortalDocument } from "@/lib/portals/document";
import { findNode } from "@/lib/portals/edit";
import { kitPart, type KitPart } from "@/lib/portals/kit";
import { PORTAL_PACKS, packOf } from "@/lib/portals/packs";
import { recordTargets } from "@/lib/portals/record-answers";
import { translatableTexts, type PortalProblem } from "@/lib/portals/problems";
import { stageNameKey, type PortalSettings } from "@/lib/portals/settings";
import { STARTER_LOOKS } from "@/lib/portals/starters";
import { listCustomFieldDefinitions } from "@/lib/repositories/custom-field-values-postgres";
import { hideContactsStrictly } from "@/lib/server/mcp/hide-text";
import { applyPortalEdits, documentRefusal, formOutline, outlineOf } from "@/lib/server/mcp/portals-edits";
import { assertPortals, findPortal, type PortalUser } from "@/lib/server/portals/access";
import { addPictureFromAddress, changeAsset, makeLink } from "@/lib/server/portals/assets";
import { cleanDocument, documentHash } from "@/lib/server/portals/clean";
import { listDomains } from "@/lib/server/portals/domains";
import { PortalError } from "@/lib/server/portals/errors";
import { changePortal, createPortal, getPortal, getVersion, listPortals, listVersions, logPortal, problemsOf, publishPortal, saveDraft } from "@/lib/server/portals/store";
import { portalOptions, recordFieldsFor } from "@/lib/server/portals/team";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { ToolError } from "@/mcp/types";

// Portals for AI apps (docs/crm/modules/mcp.md): the same functions as the builder, with answers an AI app can work
// with. Nothing here publishes to live, and nothing here reads what people sent in through a portal.

type User = PortalUser;
const STATE: Record<ChangeState, string> = { added: "new", removed: "goes away", changed: "changed" };
/** The page of the CRM where a person looks at a portal. */
export const portalPage = (id: string) => `${appBaseUrlString()}/dashboard/portals/${id}`;
/** What an answer about one page or form may take before it is given in parts. */
export const CONTENT_CHARACTERS = 60_000;

// ---- Ids that look like a phone number ---------------------------------------------------------------------------
// The last step before an AI app sees anything hides runs of ten digits, and a made-up block id can have one. Such an
// id is shown with letters for its digits, and put back when it is used.
const seemsNumber = (id: string) => hideContactsStrictly(id, { phone: true, email: true }) !== id;
const spelled = (id: string) => `id_${id.replace(/\d/g, (digit) => "abcdefghij"[Number(digit)])}`;
function idsIn(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((entry) => idsIn(entry, out));
  else if (value && typeof value === "object") for (const [key, inner] of Object.entries(value)) { if (key === "id" && typeof inner === "string") out.add(inner); else idsIn(inner, out); }
  return out;
}
const oddIds = (document: PortalDocument) => [...idsIn({ ...document, translations: {} })].filter(seemsNumber);
export function showIds<T>(document: PortalDocument, value: T): T {
  const odd = oddIds(document);
  return odd.length ? JSON.parse(odd.reduce((text, id) => text.split(id).join(spelled(id)), JSON.stringify(value))) : value;
}
export function readIds<T>(document: PortalDocument, value: T): T {
  const odd = oddIds(document);
  return odd.length ? JSON.parse(odd.reduce((text, id) => text.split(spelled(id)).join(id), JSON.stringify(value))) : value;
}

// ---- Problems ------------------------------------------------------------------------------------------------------
export function problemWords(document: PortalDocument, problems: readonly PortalProblem[], most = 40) {
  const title = new Map(document.pages.map((page) => [page.id, page.title])), part = new Map(document.parts.map((entry) => [entry.id, entry.name])), form = new Map(document.forms.map((entry) => [entry.id, entry.name]));
  const words = (problem: PortalProblem) => ({ problem: problem.message, ...(problem.pageId ? { page: title.get(problem.pageId), pageId: problem.pageId } : {}), ...(problem.partId ? { sharedPart: part.get(problem.partId), partId: problem.partId } : {}), ...(problem.formId ? { form: form.get(problem.formId), formId: problem.formId } : {}), ...(problem.nodeId ? { blockId: problem.nodeId } : {}) });
  const stop = problems.filter((problem) => problem.level === "stop"), look = problems.filter((problem) => problem.level === "look");
  return { mustFix: stop.slice(0, most).map(words), lookAt: look.slice(0, Math.max(10, most - stop.length)).map(words), count: { mustFix: stop.length, lookAt: look.length } };
}

// ---- Reading ---------------------------------------------------------------------------------------------------------
const pageLine = (page: PortalDocument["pages"][number]) => {
  let blocks = 0; walkNodes(page.sections, () => { blocks += 1; });
  return { id: page.id, title: page.title, path: `/${page.path}`, kind: page.kind, ...(page.param ? { param: page.param } : {}), blocks };
};
export async function portalList(user: User) {
  const { portals } = await listPortals(user);
  return portals.map((portal: any) => ({ id: portal.id, name: portal.name, for: packOf(portal.packKey).label, status: portal.status === "PAUSED" ? "closed for visitors" : "open", live: portal.liveVersion ? { version: portal.liveVersion, url: portal.liveAddress } : null, staging: portal.stagingVersion ? { version: portal.stagingVersion, url: portal.stagingAddress } : null, draftChangedAt: portal.draftUpdatedAt, draftChangedBy: portal.draftUpdatedBy }));
}
export async function portalOverview(user: User, id: string) {
  const [{ portal, assets }, { domains }] = await Promise.all([getPortal(user, id), listDomains(user, id)]);
  const { draft, settings } = portal;
  return { document: draft, answer: {
    id, name: portal.name, url: portalPage(id), kind: portal.packKey, for: packOf(portal.packKey).label, revision: portal.draftRevision,
    draft: { changedAt: portal.draftUpdatedAt, changedBy: portal.draftUpdatedBy, by: portal.draftUpdatedVia === "MCP" ? "with an AI app" : "in the builder" },
    staging: portal.staging ? { version: portal.staging.number } : null, live: portal.live ? { version: portal.live.number } : null, closedForVisitors: portal.status === "PAUSED",
    addresses: domains.map((domain) => ({ for: domain.environment === "LIVE" ? "live" : "staging", address: domain.hostname, status: domain.status.toLowerCase() })),
    site: { title: draft.site.title, description: draft.site.description ?? null, logoId: draft.site.logoId ?? null, privacyPageId: draft.site.privacyPageId ?? null, ownCss: draft.site.css.length > 0 },
    languages: draft.languages, headerPartId: draft.headerPartId ?? null, footerPartId: draft.footerPartId ?? null,
    pages: draft.pages.map(pageLine), sharedParts: draft.parts.map((part) => ({ id: part.id, name: part.name })),
    forms: draft.forms.map((form) => ({ id: form.id, name: form.name, purpose: form.purpose, steps: form.steps.length, questions: form.steps.reduce((sum, step) => sum + step.fields.length, 0) })),
    menus: Object.fromEntries(Object.entries(draft.menus).map(([menu, items]) => [menu, items.map((item) => item.label)])), files: assets.length,
    settings: {
      signIn: settings.signIn.mode === "EMAIL" ? "a code by email" : settings.signIn.mode === "EMAIL_PLUS" ? "a code by email, the phone confirmed as well" : "a code by email or phone",
      whoMaySignIn: settings.signIn.openToAll ? "everybody" : "people who are already known", questions: { OFF: "off", CASE: "become a case", CHAT: "a conversation" }[settings.questions.mode],
      programmes: settings.pack.programIds.length ? `${settings.pack.programIds.length} chosen` : "every active one", largestFileMb: settings.uploads.maxMb, ...(portal.packKey === "education" ? { requiredPapersBeforeSendingIn: settings.pack.papersFirst } : {}), texts: { consent: settings.privacy.consentText, marketing: settings.privacy.marketingText ?? null, guardian: settings.privacy.guardianAge ? settings.privacy.guardianText : null, closed: settings.closedText },
      onlineInterviews: settings.interviews.on ? "on" : "off", crmFieldsShownToPeople: settings.shownFields.length,
      note: "A person changes these in the CRM, in the portal's settings.",
    },
  } };
}

export type ContentAsked = { what: "PAGE" | "PART" | "FORM" | "LOOK" | "SITE" | "MENUS" | "TRANSLATIONS" | "CSS"; id?: string; blockId?: string; outline?: boolean; language?: string; missingOnly?: boolean; page?: number };
const PER_PAGE = 200;
const HIDDEN_LINKS = "A phone number or email that shows as null is hidden from you. Send null back and it stays as it is.";
/** One piece of the draft (or of a version) in full, or as an outline when it is too long for one answer. */
export async function portalContent(user: User, portalId: string, asked: ContentAsked, version?: number) {
  const { portal } = await getPortal(user, portalId);
  const document = version === undefined ? portal.draft : (await versionNumbered(user, portalId, version)).document;
  const given = readIds(document, asked), head = version === undefined ? { revision: portal.draftRevision } : { version };
  const full = (key: string, value: unknown, outline: () => string[]) => {
    if (!given.outline && JSON.stringify(value).length <= CONTENT_CHARACTERS) return { ...head, [key]: value, note: HIDDEN_LINKS };
    return { ...head, outline: outline(), note: given.outline ? "Each line is a block: its id, its type and its first words. Give blockId for one in full." : "This is too long for one answer, so here is its outline. Give blockId for one block in full." };
  };
  const answer = (() => {
    switch (given.what) {
      case "PAGE": case "PART": {
        if (given.blockId) {
          const found = findNode(document, given.blockId);
          if (!found) throw new ToolError(`There is no block "${given.blockId}" here.`);
          return { ...(found.pageId ? { pageId: found.pageId } : { partId: found.partId }), insideId: found.parent?.id ?? null, ...full("block", found.node, () => outlineOf([found.node], 600)) };
        }
        if (given.what === "PART") {
          const part = document.parts.find((entry) => entry.id === given.id);
          if (!part) throw new ToolError(`There is no shared part "${given.id ?? ""}". The shared parts: ${document.parts.map((entry) => entry.id).join(", ") || "none"}.`);
          return { id: part.id, name: part.name, ...full("node", part.node, () => outlineOf([part.node], 600)) };
        }
        const page = document.pages.find((entry) => entry.id === given.id);
        if (!page) throw new ToolError(`There is no page "${given.id ?? ""}". The pages: ${document.pages.slice(0, 60).map((entry) => entry.id).join(", ")}.`);
        const { sections, ...settings } = page;
        return { page: settings, ...full("sections", sections, () => outlineOf(sections, 600)) };
      }
      case "FORM": {
        const form = document.forms.find((entry) => entry.id === given.id);
        if (!form) throw new ToolError(`There is no form "${given.id ?? ""}". The forms: ${document.forms.map((entry) => entry.id).join(", ") || "none"}.`);
        return full("form", form, () => formOutline(form));
      }
      case "LOOK": return { ...head, theme: document.theme };
      case "SITE": return { ...head, site: { ...document.site, css: undefined, analytics: undefined }, languages: document.languages, headerPartId: document.headerPartId ?? null, footerPartId: document.footerPartId ?? null };
      case "CSS": return { ...head, css: document.site.css };
      case "MENUS": return { ...head, menus: document.menus, note: HIDDEN_LINKS };
      case "TRANSLATIONS": {
        const language = given.language ?? document.languages.others[0];
        if (!language || !document.languages.others.includes(language)) throw new ToolError(`Give one of the portal's other languages: ${document.languages.others.join(", ") || "there is none yet"}.`);
        const words = document.translations[language] ?? {}, all = translatableTexts(document, portal.settings.privacy, portal.settings.stageWords, portal.settings.interviews.text, portal.settings.shownFields).filter((entry) => !given.missingOnly || !words[entry.key]?.trim());
        const page = given.page ?? 1, pages = Math.max(1, Math.ceil(all.length / PER_PAGE));
        const texts: unknown[] = []; let size = 0, cut = false;
        for (const entry of all.slice((page - 1) * PER_PAGE, page * PER_PAGE)) { const line = { key: entry.key, text: entry.text, where: entry.where, translation: words[entry.key] ?? null }; size += JSON.stringify(line).length; if (size > CONTENT_CHARACTERS) { cut = true; break; } texts.push(line); }
        return { ...head, language, total: all.length, page, pages, texts, ...(cut ? { note: "The page was cut because its texts are long. Translate these, then ask again with missingOnly." } : {}) };
      }
    }
  })();
  return { document, answer };
}

export async function portalProblemList(user: User, id: string) {
  const { portal } = await getPortal(user, id);
  return { document: portal.draft, answer: { revision: portal.draftRevision, ...problemWords(portal.draft, await problemsOf(await assertPortals(user, "read"), id, portal.draft), 80) } };
}

// ---- The building kit -----------------------------------------------------------------------------------------------------
async function leadFieldsFor(user: User, tenantId: string) {
  return (await listCustomFieldDefinitions(tenantId, "LEAD")).filter((field) => !isFieldHidden(user as never, "leads", field.key));
}
const PER_CHOICE = 40;
export async function portalKit(user: User, asked: { part: KitPart; kind?: string; search?: string; page?: number }) {
  const tenantId = await assertPortals(user, "read"), kind = asked.kind ?? "education";
  if (asked.part === "icons") return { icons: PORTAL_ICON_NAMES };
  if (asked.part !== "choices") return { part: asked.part, kind, ...kitPart(asked.part, kind) };
  const targets = async () => recordTargets(kind, (await recordFieldsFor(user as never, tenantId))[packOf(kind).record]);
  const [options, fields] = await Promise.all([portalOptions(user), leadFieldsFor(user, tenantId)]);
  const words = asked.search?.toLowerCase(), found = options.programmes.filter((programme: any) => !words || `${programme.name} ${programme.university}`.toLowerCase().includes(words)), page = asked.page ?? 1;
  const names = (rows: Array<{ name: string }>) => [...new Set(rows.map((row) => row.name))].slice(0, 60);
  return {
    part: "choices", kinds: PORTAL_PACKS.map((pack) => ({ kind: pack.key, name: pack.label, does: pack.description })), looks: STARTER_LOOKS.map(({ key, label, description }) => ({ look: key, name: label, description })),
    programmes: found.slice((page - 1) * PER_CHOICE, page * PER_CHOICE).map((programme: any) => ({ id: programme.id, name: programme.name, university: programme.university, intakes: programme.intakes.slice(0, 12), documents: programme.documents.slice(0, 30) })), programmesTotal: found.length, page, pages: Math.max(1, Math.ceil(found.length / PER_CHOICE)),
    stages: kind === "education" ? names(options.programmes.flatMap((programme: any) => programme.stages)) : names(options.opportunityTypes.flatMap((type: any) => type.allStages)),
    fees: options.fees.filter((fee) => fee.dueWhen === "BEFORE_START" || fee.dueWhen === "BEFORE_SUBMIT").slice(0, 100).map((fee) => ({ id: fee.id, name: fee.name, onlyInPortal: fee.portalId })), leadFields: fields.slice(0, 150).map((field) => ({ mapTo: `lead.custom.${field.key}`, name: field.label, type: String(field.type).toLowerCase() })),
    recordFields: (await targets()).slice(0, 150).map((target) => ({ mapTo: target.key, name: target.label, types: target.types })),
    ready: { signInByWhatsApp: options.ready.whatsapp, signInBySms: options.ready.sms, uploads: options.ready.uploads, ownAddresses: options.ready.domains, questionsBecomeCases: options.ready.serviceDesk },
  };
}

// ---- Changing the draft ---------------------------------------------------------------------------------------------------------
const RUN_MINUTES = 60;
const changed = (row: { draftRevision: number; draftUpdatedAt: Date }, by: string | null) => new ToolError(`Nothing was changed: ${by ?? "somebody"} changed this portal at ${new Date(row.draftUpdatedAt).toISOString()}. It is at revision ${row.draftRevision} now. Read again what you want to change with get_portal or get_portal_content, then send your changes with that revision.`);
const personName = async (tenantId: string, id: string | null) => (id ? (await queryOne<{ name: string }>(`select name from "User" where "tenantId" = $1 and id = $2`, [tenantId, id]))?.name ?? null : null);

/**
 * Before an AI app's first change in a while: the draft as people left it becomes a version of its own, so that it
 * can be brought back in one step (Versions of the portal, and Undo under AI changes).
 */
export async function keepDraft(user: User, portalId: string, revision: number, options: { always?: boolean; note?: string } = {}): Promise<number | null> {
  const tenantId = await assertPortals(user, "write");
  return withTransaction({ id: user.id, tenantId }, async (tx) => {
    const row = await findPortal(tenantId, portalId, tx, true);
    if (row.draftRevision !== revision) throw changed(row, await personName(tenantId, row.draftUpdatedBy));
    const own = row.draftUpdatedVia === "MCP" && row.draftUpdatedBy === user.id && Date.now() - new Date(row.draftUpdatedAt).getTime() < RUN_MINUTES * 60_000;
    if (own && !options.always) return null;
    const document = documentSchema.parse(row.draft), hash = documentHash(document), withAi = ["AI_APP", "AI_AGENT"].includes(user.changeSource?.kind ?? "");
    let kept = await queryOne<{ id: string; number: number }>(`select id, number from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and "contentHash" = $3 and number = $4`, [tenantId, portalId, hash, row.nextVersion - 1], tx);
    if (!kept) {
      kept = await queryOne<{ id: string; number: number }>(
        `insert into "PortalVersion" (id, "tenantId", "portalId", number, document, "contentHash", note, "createdBy", "createdVia") values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id, number`,
        [randomUUID(), tenantId, portalId, row.nextVersion, jsonbParam(document), hash, (options.note ?? `The draft before changes with ${user.changeSource?.label ?? "an AI app"}`).slice(0, 500), user.id, withAi ? "MCP" : "BUILDER"], tx);
      await query(`update "Portal" set "nextVersion" = "nextVersion" + 1 where "tenantId" = $1 and id = $2`, [tenantId, portalId], tx);
    }
    await logPortal(tx, user, tenantId, portalId, "DRAFT_KEPT", kept!.id, { version: kept!.number });
    return kept!.number;
  });
}
async function saveChecked(user: User, portalId: string, revision: number, document: PortalDocument) {
  try { return await saveDraft(user, portalId, { document, baseRevision: revision }); } catch (error) {
    if (error instanceof PortalError && error.code === "DRAFT_CHANGED") throw changed({ draftRevision: Number(error.extra?.revision), draftUpdatedAt: error.extra?.at as Date }, error.extra?.by as string | null);
    throw error;
  }
}
/** What an AI app is told after a change: what it touched, as an outline, and what is still wrong. */
async function changeAnswer(tenantId: string, portalId: string, before: PortalDocument, saved: { revision: number; document: PortalDocument }, more: Record<string, unknown> = {}) {
  const { document } = saved, diff = portalDiff(before, document);
  let room = 260;
  const lines = <T,>(entries: T[], make: (entry: T, most: number) => { lines: string[] }) => entries.map((entry) => { const made = make(entry, Math.max(12, Math.min(90, room))); room -= made.lines.length; return made; });
  const pages = lines(diff.pages.filter((page) => page.state !== "removed").slice(0, 30), (entry, most) => { const page = document.pages.find((candidate) => candidate.id === entry.id)!; return { ...pageLine(page), state: STATE[entry.state], lines: outlineOf(page.sections, most) }; });
  const parts = lines(diff.parts.filter((part) => part.state !== "removed").slice(0, 20), (entry, most) => { const part = document.parts.find((candidate) => candidate.id === entry.id)!; return { id: part.id, name: part.name, state: STATE[entry.state], lines: outlineOf([part.node], most) }; });
  const forms = lines(diff.forms.filter((form) => form.state !== "removed").slice(0, 10), (entry, most) => { const form = document.forms.find((candidate) => candidate.id === entry.id)!, all = formOutline(form); return { id: form.id, name: form.name, state: STATE[entry.state], lines: all.length > most ? [...all.slice(0, most), `and ${all.length - most} more lines`] : all }; });
  const also = ([[diff.theme, "theme"], [diff.menus, "menus, header or footer"], [diff.site, "site details"], [diff.css, "CSS"], [diff.languages, "languages"], [diff.order, "order of the pages"]] as const).filter(([on]) => on).map(([, name]) => name);
  return {
    ...more, revision: saved.revision,
    changed: { ...(pages.length ? { pages } : {}), ...(parts.length ? { sharedParts: parts } : {}), ...(forms.length ? { forms } : {}), ...(also.length ? { also } : {}), ...(diff.translations ? { translations: diff.translations } : {}), ...([...diff.pages, ...diff.parts, ...diff.forms].some((entry) => entry.state === "removed") ? { removed: [...diff.pages, ...diff.parts].filter((entry) => entry.state === "removed").map((entry) => entry.title).concat(diff.forms.filter((entry) => entry.state === "removed").map((entry) => entry.name)) } : {}), ...(diff.same ? { nothing: true } : {}) },
    problems: problemWords(document, await problemsOf(tenantId, portalId, document), 25),
  };
}
const guarded = (raw: PortalDocument): PortalDocument => {
  const checked = parseDocument(raw);
  if (!checked.ok) throw documentRefusal(raw, checked.issues);
  return cleanDocument(raw);
};

export async function editPortal(user: User, portalId: string, input: { revision: number; edits: Array<Record<string, unknown>> }) {
  const tenantId = await assertPortals(user, "write"), { portal } = await getPortal(user, portalId);
  if (portal.draftRevision !== input.revision) throw changed(portal, portal.draftUpdatedBy);
  const edits = readIds(portal.draft, input.edits), asksDocuments = JSON.stringify(edits).includes("documentTypeId");
  const [fields, documents] = await Promise.all([leadFieldsFor(user, tenantId), asksDocuments ? query<{ id: string }>(`select id from "ApplicationChecklist" where "tenantId" = $1 and "isActive"`, [tenantId]) : []]);
  const recordFields = JSON.stringify(edits).includes(".custom.") ? recordTargets(portal.packKey, (await recordFieldsFor(user as never, tenantId))[packOf(portal.packKey).record]) : [];
  const { document, notes } = applyPortalEdits(portal.draft, edits, { packKey: portal.packKey, recordFields, leadFields: new Set(fields.map((field) => field.key)), documentIds: new Set(documents.map((row) => row.id)), privacy: portal.settings.privacy, stageWords: portal.settings.stageWords, shownFields: portal.settings.shownFields, interviewText: portal.settings.interviews.text });
  const ready = guarded(document), same = documentHash(ready) === documentHash(portal.draft);
  // Nothing new: no new revision, and nothing to go back to.
  const kept = same ? null : await keepDraft(user, portalId, input.revision), saved = same ? { revision: portal.draftRevision, document: portal.draft } : await saveChecked(user, portalId, input.revision, ready);
  return { document: saved.document, answer: await changeAnswer(tenantId, portalId, portal.draft, saved, { done: edits.length, ...(notes.length ? { notes } : {}), ...(kept ? { before: `The draft as it was is version ${kept}. restore_portal_version brings it back.` } : {}) }) };
}

export async function createPortalDraft(user: User, input: { name: string; kind: string; look?: string }) {
  if (input.look && !STARTER_LOOKS.some((look) => look.key === input.look)) throw new ToolError(`There is no look "${input.look.slice(0, 40)}". The looks: ${STARTER_LOOKS.map((look) => look.key).join(", ")}.`);
  const { id } = await createPortal(user, { name: input.name, packKey: input.kind, look: input.look });
  const { portal } = await getPortal(user, id), problems = await problemsOf(await assertPortals(user, "write"), id, portal.draft);
  return { document: portal.draft, answer: {
    id, name: portal.name, url: portalPage(id), kind: portal.packKey, revision: portal.draftRevision, made: "a complete simple portal, as a draft that nobody outside sees",
    pages: portal.draft.pages.map((page) => ({ ...pageLine(page), lines: outlineOf(page.sections, 40) })), sharedParts: portal.draft.parts.map((part) => ({ id: part.id, name: part.name, lines: outlineOf([part.node], 20) })), forms: portal.draft.forms.map((form) => ({ id: form.id, name: form.name, purpose: form.purpose, lines: formOutline(form) })),
    problems: problemWords(portal.draft, problems, 25), next: "Read get_portal_kit (overview, advice, edits), then change it with edit_portal.",
  } };
}

/** Texts that aren't part of the pages. They count at once, so not for a portal that visitors already see. */
export type TextsInput = { consent?: string; marketing?: string | null; guardian?: string; closed?: string; stages?: Array<{ stage: string; label: string; text?: string; hidden?: boolean }> };
export async function changeTexts(user: User, portalId: string, input: TextsInput) {
  const tenantId = await assertPortals(user, "full"), { portal } = await getPortal(user, portalId);
  if (portal.live) throw new ToolError("Nothing was changed: these texts count at once, and this portal is live. A person changes them in the CRM, in the portal's settings.");
  const settings: PortalSettings = structuredClone(portal.settings);
  if (input.consent !== undefined) settings.privacy.consentText = input.consent;
  if (input.marketing !== undefined) settings.privacy.marketingText = input.marketing;
  if (input.guardian !== undefined) settings.privacy.guardianText = input.guardian;
  if (input.closed !== undefined) settings.closedText = input.closed;
  if (input.stages?.length) {
    const options = await portalOptions(user), stages: Array<{ id: string; name: string }> = portal.packKey === "education" ? options.programmes.flatMap((programme: any) => programme.stages) : options.opportunityTypes.flatMap((type: any) => type.allStages);
    for (const words of input.stages) {
      const key = stageNameKey(words.stage), same = stages.filter((stage) => stageNameKey(stage.name) === key);
      if (!same.length) throw new ToolError(`Nothing was changed: there is no stage "${words.stage.slice(0, 60)}". The stages: ${[...new Set(stages.map((stage) => stage.name))].slice(0, 40).join(", ") || "none"}.`);
      // One entry by its name counts for every programme that has a stage of this name.
      for (const stage of same) delete settings.stageWords[stage.id];
      settings.stageWords[key] = { label: words.label, ...(words.text ? { text: words.text } : {}), ...(words.hidden ? { hidden: true } : {}) };
    }
  }
  await changePortal(user, portalId, { settings });
  return { done: "The texts are changed. They count at once, on staging too.", consent: settings.privacy.consentText, marketing: settings.privacy.marketingText ?? null, guardian: settings.privacy.guardianText, closed: settings.closedText, stages: Object.entries(settings.stageWords).filter(([key]) => key.startsWith("name:")).map(([key, words]) => ({ stage: key.slice(5), ...words })) };
}

// ---- Files and links -----------------------------------------------------------------------------------------------------------------
const PER_FILES = 60;
const fileView = (file: { id: string; kind: string; name: string; alt: string; width: number | null; height: number | null; byteSize: number }) => ({ id: file.id, kind: file.kind, name: file.name, alt: file.alt, ...(file.width ? { width: file.width, height: file.height } : {}), kilobytes: Math.ceil(file.byteSize / 1024) });
export async function portalFiles(user: User, portalId: string, asked: { search?: string; kind?: string; page: number }) {
  const { portal, assets } = await getPortal(user, portalId), draft = JSON.stringify(portal.draft), words = asked.search?.toLowerCase();
  const found = assets.filter((file) => (!asked.kind || file.kind === asked.kind) && (!words || `${file.name} ${file.alt}`.toLowerCase().includes(words)));
  return { total: found.length, page: asked.page, pages: Math.max(1, Math.ceil(found.length / PER_FILES)), files: found.slice((asked.page - 1) * PER_FILES, asked.page * PER_FILES).map((file) => ({ ...fileView(file), usedInDraft: draft.includes(file.id) })) };
}
export const addPicture = async (user: User, portalId: string, input: { url: string; alt?: string; name?: string }) => fileView(await addPictureFromAddress(user, portalId, input));
export const changeFile = async (user: User, portalId: string, fileId: string, input: { name?: string; alt?: string }) => fileView(await changeAsset(user, portalId, fileId, input));
export async function portalLink(user: User, portalId: string, kind: "PREVIEW" | "UPLOAD", version?: number) {
  const versionId = version === undefined ? null : (await versionNumbered(user, portalId, version)).id;
  let link = await makeLink(user, portalId, { kind, versionId });
  // The code in a link is made by chance: one that looks like a phone number would be hidden on its way out.
  for (let tries = 0; seemsNumber(link.url) && tries < 5; tries += 1) link = await makeLink(user, portalId, { kind, versionId });
  return { url: link.url, worksUntil: link.expiresAt };
}
/** A page for the person, and the same link for a program that can send files itself. */
export async function uploadWays(user: User, portalId: string) {
  const link = await portalLink(user, portalId, "UPLOAD");
  return {
    forThePerson: { ...link, files: 40, how: "Open this page and drop the files on it. It needs no sign-in. Files can also be added in the builder, under Files." },
    forAProgram: { url: link.url.replace("/portal-upload/", "/api/public/portal-upload/"), worksUntil: link.worksUntil, files: 40, how: "Not a page to open. Send one file per request: POST, multipart/form-data, with the file as \"file\", and \"kind\" (IMAGE, FONT or DOCUMENT), \"alt\" and \"name\" as text. The answer has its assetId." },
  };
}

// ---- Versions ------------------------------------------------------------------------------------------------------------------------------
async function versionNumbered(user: User, portalId: string, number: number) {
  const tenantId = await assertPortals(user, "read");
  await findPortal(tenantId, portalId);
  const row = await queryOne<{ id: string }>(`select id from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and number = $3`, [tenantId, portalId, number]);
  if (!row) throw new ToolError(`This portal has no version ${number}. list_portal_versions has them.`);
  return { id: row.id, number, document: (await getVersion(user, portalId, row.id)).document };
}
export async function portalVersions(user: User, portalId: string, page: number) {
  const { versions } = await listVersions(user, portalId), PER = 30;
  return { total: versions.length, page, pages: Math.max(1, Math.ceil(versions.length / PER)), versions: versions.slice((page - 1) * PER, page * PER).map((version: any) => ({ version: version.number, madeAt: version.createdAt, by: version.createdBy, ...(version.via === "MCP" ? { with: "an AI app" } : {}), note: version.note, ...(version.isLive ? { live: true } : {}), ...(version.isStaging ? { staging: true } : {}) })) };
}
export type VersionRef = number | "DRAFT" | "STAGING" | "LIVE";
/** What visitors would notice if `to` took the place of `from`, in the words of the publish window. */
export async function compareVersions(user: User, portalId: string, from: VersionRef, to: VersionRef) {
  const { portal } = await getPortal(user, portalId);
  const open = async (ref: VersionRef) => {
    if (ref === "DRAFT") return { name: "the draft", document: portal.draft };
    const number = typeof ref === "number" ? ref : ref === "LIVE" ? portal.live?.number : portal.staging?.number;
    if (!number) throw new ToolError(ref === "LIVE" ? "Nothing is live yet." : "Nothing is on staging yet.");
    return { name: `version ${number}`, document: (await versionNumbered(user, portalId, number)).document };
  };
  const [before, after] = [await open(from), await open(to)], diff = portalDiff(before.document, after.document);
  const list = (entries: string[]) => (entries.length > 80 ? [...entries.slice(0, 80), `and ${entries.length - 80} more`] : entries);
  return { document: after.document, answer: {
    from: before.name, to: after.name, ...(diff.same ? { same: true } : {}),
    pages: list(diff.pages.map((page) => `${page.title}: ${page.state === "changed" ? blockWords(page.blocks, page.settings) : STATE[page.state]}`)), sharedParts: list(diff.parts.map((part) => `${part.title}: ${part.state === "changed" ? blockWords(part.blocks, part.settings, "its name") : STATE[part.state]}`)),
    forms: list(diff.forms.map((form) => `${form.name}: ${form.state === "changed" ? questionWords(form) : STATE[form.state]}`)),
    also: ([[diff.order, "order of the pages"], [diff.theme, "theme"], [diff.menus, "menus, top and bottom"], [diff.site, "portal name, logo and search texts"], [diff.css, "custom CSS"], [diff.languages, "languages"], [diff.translations, `translations (${diff.translations})`]] as const).filter(([on]) => on).map(([, name]) => name),
  } };
}
/** A version into the draft; the draft as it is becomes a version first, so neither way loses anything. */
export async function bringBack(user: User, portalId: string, number: number, revision: number, note?: string) {
  const tenantId = await assertPortals(user, "write"), version = await versionNumbered(user, portalId, number);
  const kept = await keepDraft(user, portalId, revision, { always: true, note }), saved = await saveChecked(user, portalId, revision, cleanDocument(version.document));
  await logPortal(undefined, user, tenantId, portalId, "RESTORED", version.id, { version: number });
  return { kept, saved };
}
export async function restorePortal(user: User, portalId: string, number: number, revision: number) {
  const tenantId = await assertPortals(user, "write"), { portal } = await getPortal(user, portalId);
  if (portal.draftRevision !== revision) throw changed(portal, portal.draftUpdatedBy);
  const { kept, saved } = await bringBack(user, portalId, number, revision);
  return { document: saved.document, answer: await changeAnswer(tenantId, portalId, portal.draft, saved, { done: `Version ${number} is in the draft now.`, before: `The draft as it was is version ${kept}.` }) };
}
export async function putOnline(user: User, portalId: string, input: { to: "STAGING" | "LIVE"; version?: number; revision?: number; note?: string }) {
  const tenantId = await assertPortals(user, "write");
  const versionId = input.version === undefined ? undefined : (await versionNumbered(user, portalId, input.version)).id;
  // The CRM's own function decides: it takes staging from an AI app and refuses live.
  const { version } = await publishPortal(user, portalId, { to: input.to, versionId, note: input.note, baseRevision: input.revision });
  const { document } = await getVersion(user, portalId, version.id), { domains } = await listDomains(user, portalId), address = domains.find((domain) => domain.environment === "STAGING" && domain.status === "CONNECTED");
  return { document, answer: {
    done: `Version ${version.number} is on staging.`, version: version.number, problems: problemWords(document, await problemsOf(tenantId, portalId, document), 25), crm: { url: portalPage(portalId) },
    staging: address ? { url: `https://${address.hostname}`, who: "Only the portal's testers can sign in there. A person adds them in the CRM." } : { url: null, note: "No staging address is connected yet, so use a preview link. A person connects addresses in the CRM, in the portal's settings." },
    next: "A workspace admin looks at it and publishes it to live, in the CRM.",
  } };
}
