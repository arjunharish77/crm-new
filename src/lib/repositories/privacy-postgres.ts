import { personKeys } from "@/lib/server/capture/capture";
import { eraseCaptures } from "@/lib/server/capture/gone";
import { randomUUID } from "crypto";
import { addressSpellings } from "@/lib/lead-identity";
import { execute, query, queryOne } from "@/lib/db/query";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { maskFieldsForUser } from "@/lib/server/field-permissions";
import { maskLinkedColumns } from "@/lib/server/record-privacy";
import { createAuditLog } from "@/lib/server/crm";
import { forgetMessages } from "@/lib/server/forget-messages";
import { clearLeadAnswersSql } from "@/lib/server/internal-tickets/lead-answers";
import { erasePortalPerson, portalDataAbout } from "@/lib/server/portals/erase";
import { bookingsAbout, eraseBookingCodes } from "@/lib/server/booking/erase";
import { eraseVisitorCodes } from "@/lib/server/visitor-codes/erase";
import { forgetDeletedRecordsOfLead } from "@/lib/server/recycle-bin";
import { writePrivateFile, deletePrivateFile } from "@/lib/storage/file-storage";
import { assertAccountActiveForDownload } from "@/lib/server/file-download-guards";
import { keepDoNotContact } from "@/lib/server/privacy-do-not-contact";
import { assertNotImpersonating } from "@/lib/server/sessions";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { PRIVACY_MAX_LEADS, type PrivacyLead, type PrivacyLeadState, type PrivacyRequestResult } from "@/lib/privacy-requests";

type TenantUser = { id: string; tenantId: string | null; isPlatformAdmin?: boolean; isImpersonating?: boolean };

const REQUEST_COLUMNS =
  'id, "tenantId", "requestType", "entityType", "entityId", status, "resultFileObjectId", "resultSummary", error, "requestedBy", "completedAt", "createdAt", "updatedAt"';

export async function listPrivacyRequestsForTenant(user: TenantUser) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  // Left-joined, not inner -- a completed DELETE request's Lead row is gone by design, so
  // contactEmail is only best-effort (real for EXPORT requests and any DELETE that ended up
  // PARTIAL/FAILED with the Lead still present).
  const rows = await query<any>(
    `select pr.id, pr."tenantId", pr."requestType", pr."entityType", pr."entityId", pr.status,
            pr."resultFileObjectId", pr."resultSummary", pr.error, pr."requestedBy", pr."completedAt", pr."createdAt", pr."updatedAt",
            l.email as "contactEmail"
     from "PrivacyRequest" pr
     left join "Lead" l on l.id = pr."entityId" and l."tenantId" = pr."tenantId"
     where pr."tenantId" = $1
     order by pr."createdAt" desc
     limit 100`,
    [user.tenantId],
  );
  return maskLinkedColumns(user as any, rows, { lead: { contactEmail: "email" } });
}

// A request arrives with the person's email, not a record id. It covers every lead with that email (owner
// decision, 27 Dec 2026): in the lists, merged into another lead, or waiting in the recycle bin. Leads merged
// into one of them are the same person and would come back to the lists once it is gone, so they are covered too.
type PersonLead = {
  id: string;
  state: PrivacyLeadState;
  record: Record<string, any>;
  /** Merged into a lead with another email, which this request doesn't cover. */
  mergedElsewhere: boolean;
};

const emailKey = (email: unknown) => (typeof email === "string" ? email.trim().toLowerCase() : "");

async function leadsOfPerson(tenantId: string, email: string): Promise<PersonLead[]> {
  const inLists = await query<any>(
    `with recursive found as (
       select id from "Lead" where "tenantId" = $1 and lower(btrim(email)) = $2
       union
       select merged.id from "Lead" merged join found on merged."mergedIntoId" = found.id where merged."tenantId" = $1
     ) select l.* from "Lead" l where l."tenantId" = $1 and l.id in (select id from found) order by l."createdAt", l.id`, [tenantId, email]);
  const ids = inLists.map((lead) => lead.id);
  const inBin = await query<{ record: any }>(
    `select b.snapshot -> 'record' as record from "RecycleBinItem" b
      where b."tenantId" = $1 and b."recordType" = 'LEAD' and not (b."recordId" = any($3::text[]))
        and (lower(btrim(b.snapshot -> 'record' ->> 'email')) = $2 or b.snapshot -> 'record' ->> 'mergedIntoId' = any($3::text[]))
      order by b."deletedAt", b."recordId"`, [tenantId, email, ids]);
  const people: PersonLead[] = [
    ...inLists.map((record) => ({ id: record.id, state: record.mergedIntoId ? "MERGED" as const : "ACTIVE" as const, record, mergedElsewhere: !!record.mergedIntoId && !ids.includes(record.mergedIntoId) })),
    ...inBin.map(({ record }) => ({ id: record.id, state: "RECYCLE_BIN" as const, record, mergedElsewhere: false })),
  ];
  if (!people.length) throw new Error("NO_MATCHING_RECORD");
  // An address on this many leads is a stand-in someone typed, not one person's.
  if (people.length > PRIVACY_MAX_LEADS) throw new Error("PRIVACY_TOO_MANY_LEADS");
  return people;
}

function contactEmailOf(input: { contactEmail?: unknown }) {
  const email = emailKey(input.contactEmail);
  if (!email) throw new Error("CONTACT_EMAIL_REQUIRED");
  return email;
}

/** The first step of a request: what it would cover, as this person may see it. */
export async function findPrivacyLeadsForContact(user: TenantUser, input: { contactEmail?: unknown }): Promise<PrivacyLead[]> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const people = await leadsOfPerson(user.tenantId, contactEmailOf(input));
  const ids = people.map((lead) => lead.id);
  const values: unknown[] = [user.tenantId, ids];
  const clauses = ['l."tenantId" = $1', "l.id = any($2::text[])"];
  applyRecordScopeClause(clauses, values, user as any, "LEAD", 1, "l");
  const [visible, owners, counts] = await Promise.all([
    query<{ id: string }>(`select l.id from "Lead" l where ${clauses.join(" and ")}`, values),
    query<{ id: string; name: string | null }>(`select id, coalesce(nullif(btrim(name), ''), 'No name') as name from "User" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, people.map((lead) => lead.record.ownerId).filter(Boolean)]),
    query<{ leadId: string; count: number }>(
      `select o."leadId", count(*)::int as count from (
         select "leadId" from "Opportunity" where "tenantId" = $1 and "leadId" = any($2::text[])
         union all
         select snapshot -> 'record' ->> 'leadId' from "RecycleBinItem" where "tenantId" = $1 and "recordType" = 'OPPORTUNITY' and snapshot -> 'record' ->> 'leadId' = any($2::text[])
       ) o group by o."leadId"`, [user.tenantId, ids]),
  ]);
  return people.map(({ id, state, record, mergedElsewhere }) => {
    // A lead outside this person's record access is counted, never described. (The recycle bin is open to every admin.)
    const closed = state !== "RECYCLE_BIN" && !visible.some((row) => row.id === id);
    if (closed) return { id, state, mergedElsewhere, closed, name: null, email: null, createdAt: null, ownerName: null, opportunities: null };
    const shown = maskFieldsForUser(user as any, "leads", {
      name: record.name ?? null, email: record.email ?? null, createdAt: new Date(record.createdAt).toISOString() as string | null,
      ownerId: record.ownerId ?? null, ownerName: owners.find((owner) => owner.id === record.ownerId)?.name ?? null,
    });
    return { id, state, mergedElsewhere, closed, name: shown.name, email: shown.email, createdAt: shown.createdAt, ownerName: shown.ownerName, opportunities: counts.find((row) => row.leadId === id)?.count ?? 0 };
  });
}

/**
 * The second step: `leadIds` are the leads the person was shown and agreed to. If those aren't exactly the leads
 * with this email any more, nothing is done and they must look again. An export goes into one file and one
 * request; a deletion is one request for each lead, because each can end differently.
 */
export async function createPrivacyRequestForContact(user: TenantUser, input: { contactEmail?: unknown; type?: unknown; leadIds?: unknown }): Promise<PrivacyRequestResult> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const email = contactEmailOf(input);
  const erase = input.type === "DELETE";
  if (erase) assertNotImpersonating(user, "privacy_delete");
  const confirmed = Array.isArray(input.leadIds) ? new Set(input.leadIds.filter((id): id is string => typeof id === "string" && !!id)) : null;
  if (erase && !confirmed?.size) throw new Error("PRIVACY_LEADS_NOT_CONFIRMED");

  const people = await leadsOfPerson(user.tenantId, email);
  if (confirmed && (confirmed.size !== people.length || people.some((lead) => !confirmed.has(lead.id)))) throw new Error("PRIVACY_LEADS_CHANGED");

  if (!erase) {
    const result = await exportLeads(user, people.map((lead) => lead.record));
    return { status: "COMPLETED", requestId: result.requestId, leads: [] };
  }

  const leads: PrivacyRequestResult["leads"] = [];
  // Merged leads first: a lead that goes before the ones merged into it would bring those back to the lists.
  for (const lead of [...people].sort((a, b) => Number(b.state === "MERGED") - Number(a.state === "MERGED"))) {
    try {
      const result = await runPrivacyDeleteForLead(user, lead.id);
      leads.push({ id: lead.id, requestId: result.requestId, status: result.status as "COMPLETED" | "PARTIAL", reason: result.blockedReason });
    } catch (error) {
      // Its own request says FAILED. The others still go.
      logEvent("error", "PRIVACY_DELETE_LEAD_FAILED", { tenantId: user.tenantId, leadId: lead.id, ...errorDetail(error) });
      leads.push({ id: lead.id, requestId: null, status: "FAILED", reason: "Something went wrong. Start the request again to delete what is left." });
    }
  }
  const all = (status: string) => leads.every((lead) => lead.status === status);
  return { status: all("COMPLETED") ? "COMPLETED" : all("FAILED") ? "FAILED" : "PARTIAL", requestId: leads.find((lead) => lead.requestId)?.requestId ?? null, leads };
}

export async function getPrivacyRequestDownload(user: TenantUser, requestId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertAccountActiveForDownload(user);
  // The file holds everything about the person, so it is only for someone who may see every field.
  // That goes for opportunity fields too: the file holds the opportunities and the WhatsApp messages as they
  // were sent, and a message can carry an opportunity field's value (owner, 26 Dec 2026).
  if (Object.values(fieldPermissionMap(user as any, "leads")).includes("hidden") || hidesOpportunityField(user)) throw new Error("PRIVACY_FILE_HAS_HIDDEN_FIELDS");
  const request = await queryOne<any>(`select * from "PrivacyRequest" where "tenantId" = $1 and id = $2 limit 1`, [user.tenantId, requestId]);
  if (!request) throw new Error("PRIVACY_REQUEST_NOT_FOUND");
  if (!request.resultFileObjectId) throw new Error("PRIVACY_REQUEST_HAS_NO_FILE");
  const file = await queryOne<{ storageKey: string; originalFilename: string; contentType: string }>(
    `select "storageKey", "originalFilename", "contentType" from "FileObject" where "tenantId" = $1 and id = $2 limit 1`,
    [user.tenantId, request.resultFileObjectId],
  );
  if (!file) throw new Error("PRIVACY_REQUEST_HAS_NO_FILE");
  const { readPrivateFile } = await import("@/lib/storage/file-storage");
  const buffer = await readPrivateFile(file.storageKey);
  await createAuditLog(user as any, "DOWNLOAD", "PRIVACY_REQUEST", requestId, null, { filename: file.originalFilename }, null).catch(() => undefined);
  return { filename: file.originalFilename || `${requestId}.json`, contentType: file.contentType || "application/json", buffer };
}

/** Whether any opportunity field, of any type, is hidden from this person. */
function hidesOpportunityField(user: TenantUser): boolean {
  const templates = (user as { permissionTemplates?: Array<{ permissions?: { fieldPermissions?: Record<string, unknown> } }> }).permissionTemplates;
  const types = (Array.isArray(templates) ? templates : []).flatMap((template) => Object.keys(template?.permissions?.fieldPermissions ?? {}))
    .filter((scope) => scope.startsWith("opportunity:")).map((scope) => scope.slice("opportunity:".length));
  return [undefined, ...new Set(types)].some((typeId) => Object.values(fieldPermissionMap(user as any, "opportunities", typeId)).includes("hidden"));
}

async function insertPrivacyRequest(tenantId: string, requestType: "EXPORT" | "DELETE", entityId: string, requestedBy: string) {
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "PrivacyRequest" (id, "tenantId", "requestType", "entityType", "entityId", status, "requestedBy", "createdAt", "updatedAt")
     values ($1, $2, $3, 'LEAD', $4, 'PROCESSING', $5, $6, $6)
     returning ${REQUEST_COLUMNS}`,
    [randomUUID(), tenantId, requestType, entityId, requestedBy, now],
  );
  if (!row) throw new Error("PRIVACY_REQUEST_INSERT_FAILED");
  return row;
}

async function completeRequest(id: string, patch: { status: "COMPLETED" | "PARTIAL" | "FAILED"; resultFileObjectId?: string | null; resultSummary?: unknown; error?: string | null }) {
  const now = new Date().toISOString();
  return execute(
    `update "PrivacyRequest" set status = $1, "resultFileObjectId" = $2, "resultSummary" = $3, error = $4, "completedAt" = $5, "updatedAt" = $5 where id = $6`,
    [patch.status, patch.resultFileObjectId ?? null, patch.resultSummary ?? null, patch.error ?? null, now, id],
  );
}

/** What of this lead waits in the recycle bin: itself, its opportunities, and rows that lost their link to them. */
async function deletedRecordsOf(tenantId: string, leadId: string) {
  const items = await query<{ recordType: string; recordId: string; deletedAt: Date; snapshot: any }>(
    `select "recordType", "recordId", "deletedAt", snapshot from "RecycleBinItem" where "tenantId" = $1
       and (("recordType" = 'LEAD' and "recordId" = $2) or ("recordType" = 'OPPORTUNITY' and snapshot -> 'record' ->> 'leadId' = $2))`, [tenantId, leadId]);
  const lostLinks = (table: string): string[] => items.flatMap(({ snapshot }) => Object.entries(snapshot?.links ?? {}).filter(([key]) => key.startsWith(`${table}.`)).flatMap(([, ids]) => ids as string[]));
  return {
    items,
    opportunityIds: items.filter((item) => item.recordType === "OPPORTUNITY").map((item) => item.recordId),
    activityIds: lostLinks("Activity"),
    formSubmissionIds: lostLinks("FormSubmission"),
  };
}

// Right-to-access export: bundles everything this app knows about one Lead -- and everything
// tied to its Opportunities -- into a single JSON file. Deliberately NOT reusing the
// module-scoped CSV export pipeline (exports.ts): that system produces one CSV per module per
// request and has no concept of "every module's rows for one specific person," so this is
// new, purpose-built orchestration rather than a CSV-shaped export.
export async function runPrivacyExportForLead(user: TenantUser, leadId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const lead = await queryOne<any>(`select * from "Lead" where "tenantId" = $1 and id = $2 limit 1`, [user.tenantId, leadId]);
  if (!lead) throw new Error("LEAD_NOT_FOUND");
  return exportLeads(user, [lead]);
}

/** Everything the CRM holds about one lead. `lead`: its row, or the copy of it in the recycle bin. */
async function everythingAbout(tenantId: string, lead: Record<string, any>) {
  const leadId: string = lead.id;
  const deleted = await deletedRecordsOf(tenantId, leadId);
  const opportunities = await query<any>(`select * from "Opportunity" where "tenantId" = $1 and "leadId" = $2`, [tenantId, leadId]);
  const opportunityIds = [...opportunities.map((o) => o.id), ...deleted.opportunityIds];

  const [activities, tasks, notesLead, notesOpps, consent, consentHistory, emailLogsLead, emailLogsOpps, outboxLead, outboxOpps, fileObjectsLead, fileObjectsOpps] = await Promise.all([
    query<any>(`select * from "Activity" where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]) or (id = any($4::text[]) and "leadId" is null))`, [tenantId, leadId, opportunityIds, deleted.activityIds]),
    query<any>(`select * from "Task" where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]))`, [tenantId, leadId, opportunityIds]),
    query<any>(`select * from "Note" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId]),
    query<any>(`select * from "Note" where "tenantId" = $1 and "entityType" = 'OPPORTUNITY' and "entityId" = any($2::text[])`, [tenantId, opportunityIds]),
    query<any>(`select * from "CommunicationConsent" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId]),
    query<any>(`select * from "CommunicationConsentHistory" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2 order by "createdAt" desc`, [tenantId, leadId]),
    query<any>(`select * from "EmailLog" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId]),
    query<any>(`select * from "EmailLog" where "tenantId" = $1 and "entityType" = 'OPPORTUNITY' and "entityId" = any($2::text[])`, [tenantId, opportunityIds]),
    query<any>(`select * from "CommunicationOutbox" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId]),
    query<any>(`select * from "CommunicationOutbox" where "tenantId" = $1 and "entityType" = 'OPPORTUNITY' and "entityId" = any($2::text[])`, [tenantId, opportunityIds]),
    query<any>(`select id, "originalFilename", "contentType", "byteSize", "createdAt" from "FileObject" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId]),
    query<any>(`select id, "originalFilename", "contentType", "byteSize", "createdAt" from "FileObject" where "tenantId" = $1 and "entityType" = 'OPPORTUNITY' and "entityId" = any($2::text[])`, [tenantId, opportunityIds]),
  ]);

  const whatsappChats = await query<any>(`select id, "contactPhone", "contactName", "contactUsername", "createdAt" from "WhatsAppConversation" where "tenantId" = $1 and "leadId" = $2`, [tenantId, leadId]);
  const whatsappMessages = await query<any>(
    `select id, "conversationId", direction, kind, body, media, status, "occurredAt", "deliveredAt", "readAt" from "WhatsAppMessage" where "tenantId" = $1 and "conversationId" = any($2::text[]) order by "occurredAt"`,
    [tenantId, whatsappChats.map((chat) => chat.id)]);

  const suppressionAddresses = addressSpellings([lead.email, lead.phone]);
  const suppressions = suppressionAddresses.length
    ? await query<any>(`select * from "CommunicationSuppression" where "tenantId" = $1 and address = any($2::text[])`, [tenantId, suppressionAddresses])
    : [];

  // What was pushed into the CRM about this person: values and what became of them, and what was refused or waits.
  const captures = await query<any>(
    `select id, way, origin, campaign, status, reason, "leadResult", "leadFields", "opportunityResult", "opportunityFields", payload, "createdAt" from "CaptureEvent"
      where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]) or ("leadId" is null and "personKeys" && $4::text[])) order by "createdAt"`,
    [tenantId, leadId, opportunityIds, personKeys(lead)]);

  const portals = await portalDataAbout(tenantId, leadId), bookings = await bookingsAbout(tenantId, leadId);
  const firstCalls = await query(`select start, "createdAt", calls, "reachedAt", "endedAt", "endReason", "endNote", "botNotes"->>'summary' as "voiceBotSummary" from "FirstCall" where "tenantId" = $1 and "leadId" = $2 order by "createdAt"`, [tenantId, leadId]);

  // Messages and calls above the daily number of public entries: what waited, and what became of it.
  const heldContact = await query(`select "kind", "what", "source", "state", "createdAt", "decidedAt", "note" from "HeldContact" where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[])) order by "createdAt"`, [tenantId, leadId, opportunityIds]);

  return {
    lead,
    opportunities,
    activities,
    tasks,
    notes: [...notesLead, ...notesOpps],
    communicationConsent: consent,
    communicationConsentHistory: consentHistory,
    communicationSuppressions: suppressions,
    emailLogs: [...emailLogsLead, ...emailLogsOpps],
    communicationOutbox: [...outboxLead, ...outboxOpps],
    attachments: [...fileObjectsLead, ...fileObjectsOpps],
    whatsappChats,
    whatsappMessages,
    ...(captures.length ? { captures } : {}),
    ...(portals ? { portals } : {}),
    ...(bookings.length ? { bookings } : {}),
    ...(firstCalls.length ? { firstCalls } : {}),
    ...(heldContact.length ? { heldContact } : {}),
    // Deleted, but still kept for a restore, with the tasks and notes that went along.
    ...(deleted.items.length ? { recycleBin: deleted.items } : {}),
  };
}

// One request and one file for all of them. A single lead's file keeps the shape it always had.
async function exportLeads(user: TenantUser, leads: Record<string, any>[]) {
  const tenantId = user.tenantId!;
  const leadId: string = leads[0].id;
  const request = await insertPrivacyRequest(tenantId, "EXPORT", leadId, user.id);

  try {
    const bundles: Awaited<ReturnType<typeof everythingAbout>>[] = [];
    for (const lead of leads) bundles.push(await everythingAbout(tenantId, lead));
    const exportedAt = new Date().toISOString();

    const json = JSON.stringify(bundles.length === 1 ? { exportedAt, ...bundles[0] } : { exportedAt, leads: bundles }, null, 2);
    const filename = `privacy-export-${leadId}-${Date.now()}.json`;
    const storageKey = `privacy-exports/${tenantId}/${request.id}/${filename}`;
    const stored = await writePrivateFile(storageKey, Buffer.from(json, "utf8"), { bucket: "privacy-exports", contentType: "application/json" });

    const fileObjectId = randomUUID();
    const now = new Date().toISOString();
    await execute(
      `insert into "FileObject"
        (id, "tenantId", "storageDriver", bucket, "storageKey", "originalFilename", "contentType", "byteSize", checksum, "entityType", "entityId", visibility, metadata, "createdBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PRIVACY_REQUEST', $10, 'PRIVATE', $11, $12, $13, $13)`,
      [fileObjectId, tenantId, stored.driver, stored.bucket, stored.storageKey, filename, stored.contentType, stored.byteSize, stored.checksum, request.id, {}, user.id, now],
    );

    const total = (count: (bundle: (typeof bundles)[number]) => number) => bundles.reduce((sum, bundle) => sum + count(bundle), 0);
    const summary = {
      leads: bundles.length,
      opportunities: total((bundle) => bundle.opportunities.length),
      activities: total((bundle) => bundle.activities.length),
      tasks: total((bundle) => bundle.tasks.length),
      notes: total((bundle) => bundle.notes.length),
      communicationRecords: total((bundle) => bundle.emailLogs.length + bundle.communicationOutbox.length),
      attachments: total((bundle) => bundle.attachments.length),
    };
    await completeRequest(request.id, { status: "COMPLETED", resultFileObjectId: fileObjectId, resultSummary: summary });
    await createAuditLog(user as any, "EXPORT", "PRIVACY_REQUEST", request.id, null, summary, { entityType: "LEAD", entityId: leadId, leadIds: leads.map((lead) => lead.id) }).catch(() => undefined);

    return { requestId: request.id, status: "COMPLETED", summary };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await completeRequest(request.id, { status: "FAILED", error: message });
    throw error;
  }
}

// Right-to-delete: hard-deletes everything that can safely be deleted (no other row's FK
// depends on it), in dependency order, and anonymizes-by-deletion the communication records
// tied to this person. What it does NOT force through: Opportunity/Lead rows blocked by a
// RESTRICT foreign key it can't safely ignore (e.g. a commission ledger entry referencing the
// Opportunity -- CommissionLedger is enforced append-only by DB trigger and is exactly the
// kind of settled financial record real-world erasure requests are routinely allowed to
// exclude). Reported honestly as PARTIAL with the specific blocking reason, rather than
// silently succeeding or throwing an opaque 500.
// What it keeps on purpose: the person's "don't contact" (keepDoNotContact), by address only.
export async function runPrivacyDeleteForLead(user: TenantUser, leadId: string) {
  assertNotImpersonating(user, "privacy_delete");
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const tenantId = user.tenantId;
  const deleted = await deletedRecordsOf(tenantId, leadId);
  const lead = await queryOne<any>(`select * from "Lead" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, leadId])
    ?? deleted.items.find((item) => item.recordType === "LEAD")?.snapshot.record;
  if (!lead) throw new Error("LEAD_NOT_FOUND");

  const request = await insertPrivacyRequest(tenantId, "DELETE", leadId, user.id);
  // Storage keys of files whose rows have been deleted; the files go last (see removeStoredFiles).
  const storedFilesToRemove: string[] = [];

  try {
    const opportunities = await query<{ id: string }>(`select id from "Opportunity" where "tenantId" = $1 and "leadId" = $2`, [tenantId, leadId]);
    // Those in the recycle bin too: their messages, files and scores are still in place.
    const opportunityIds = [...opportunities.map((o) => o.id), ...deleted.opportunityIds];

    // First, so that a stop part-way never loses it.
    const doNotContactKept = await keepDoNotContact(user, tenantId, lead, opportunityIds);

    const deletedCounts: Record<string, number> = {};
    deletedCounts.tasks = await execute(`delete from "Task" where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]))`, [tenantId, leadId, opportunityIds]);
    // Custom field values of those activities, and of the lead, its opportunities and its applications, go too.
    deletedCounts.customFieldValues = await execute(
      `delete from "CustomFieldValue" where "tenantId" = $1 and ("recordId" = $2 or "recordId" = any($3::text[])
         or "recordId" in (select id from "Activity" where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]) or (id = any($4::text[]) and "leadId" is null)))
         or "recordId" in (select id from "Application" where "tenantId" = $1 and "leadId" = $2))`,
      [tenantId, leadId, opportunityIds, deleted.activityIds],
    );
    deletedCounts.activities = await execute(`delete from "Activity" where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]) or (id = any($4::text[]) and "leadId" is null))`, [tenantId, leadId, opportunityIds, deleted.activityIds]);
    deletedCounts.notes =
      (await execute(`delete from "Note" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId])) +
      (await execute(`delete from "Note" where "tenantId" = $1 and "entityType" = 'OPPORTUNITY' and "entityId" = any($2::text[])`, [tenantId, opportunityIds]));
    deletedCounts.opportunityStageHistory = await execute(`delete from "OpportunityStageHistory" where "tenantId" = $1 and "opportunityId" = any($2::text[])`, [tenantId, opportunityIds]);
    deletedCounts.formSubmissions = await execute(`delete from "FormSubmission" where "tenantId" = $1 and ("leadId" = $2 or (id = any($3::text[]) and "leadId" is null))`, [tenantId, leadId, deleted.formSubmissionIds]);
    deletedCounts.captures = await eraseCaptures(`"tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]) or ("leadId" is null and "personKeys" && $4::text[]))`, [tenantId, leadId, opportunityIds, personKeys(lead)]);
    deletedCounts.internalTicketAnswers = await execute(clearLeadAnswersSql(`t."leadId" = $2 or t."opportunityId" = any($3::text[])`), [tenantId, leadId, opportunityIds]);
    // Steps of automations that wait, for their time or for an admin, with the copy of the lead in them: nothing goes out
    // any more. Of a case only the ones after a public entry: what else its automations do goes on.
    const waitingSteps = await execute(`delete from "AutomationQueue" where "tenantId" = $1 and status in ('PENDING', 'HELD') and ("entityId" = $2 or "entityId" = any($3::text[]) or record->>'leadId' = $2 or (record ? '__entryHold' and record->>'relatedLeadId' = $2))`, [tenantId, leadId, opportunityIds]);
    const heldContact = await execute(`delete from "HeldContact" where "tenantId" = $1 and ("leadId" = $2 or "opportunityId" = any($3::text[]))`, [tenantId, leadId, opportunityIds]);
    if (waitingSteps) deletedCounts.waitingAutomationSteps = waitingSteps;
    if (heldContact) deletedCounts.heldContact = heldContact;
    deletedCounts.leadListMemberships = await execute(`delete from "LeadListMember" where "tenantId" = $1 and "leadId" = $2`, [tenantId, leadId]);
    deletedCounts.recordScores =
      (await execute(`delete from "RecordScore" where "tenantId" = $1 and "recordType" = 'LEAD' and "recordId" = $2`, [tenantId, leadId])) +
      (await execute(`delete from "RecordScore" where "tenantId" = $1 and "recordType" = 'OPPORTUNITY' and "recordId" = any($2::text[])`, [tenantId, opportunityIds]));
    deletedCounts.recordScoreHistory =
      (await execute(`delete from "RecordScoreHistory" where "tenantId" = $1 and "recordType" = 'LEAD' and "recordId" = $2`, [tenantId, leadId])) +
      (await execute(`delete from "RecordScoreHistory" where "tenantId" = $1 and "recordType" = 'OPPORTUNITY' and "recordId" = any($2::text[])`, [tenantId, opportunityIds]));

    // The chats go with their messages and read marks (foreign keys), and the files sent in them.
    const whatsappFiles = await query<{ storageKey: string }>(
      `select m.media ->> 'storageKey' as "storageKey" from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" and c."tenantId" = m."tenantId"
        where c."tenantId" = $1 and c."leadId" = $2 and m.media ->> 'storageKey' is not null`, [tenantId, leadId]);
    whatsappFiles.push(...(await chosenHeadingFiles(tenantId, leadId)));
    await execute(`delete from "FileObject" where "tenantId" = $1 and "entityType" = 'WHATSAPP_MESSAGE' and "storageKey" = any($2::text[])`, [tenantId, whatsappFiles.map((file) => file.storageKey)]);
    deletedCounts.whatsappChats = await execute(`delete from "WhatsAppConversation" where "tenantId" = $1 and "leadId" = $2`, [tenantId, leadId]);
    // Rows first, stored files after (below): a stop part-way then leaves no row pointing at a file that is gone.
    storedFilesToRemove.push(...whatsappFiles.map((file) => file.storageKey));

    const fileObjects = await query<{ id: string; storageKey: string | null }>(
      `select id, "storageKey" from "FileObject" where "tenantId" = $1 and (("entityType" = 'LEAD' and "entityId" = $2) or ("entityType" = 'OPPORTUNITY' and "entityId" = any($3::text[])))`,
      [tenantId, leadId, opportunityIds],
    );
    deletedCounts.attachments = await execute(
      `delete from "FileObject" where "tenantId" = $1 and (("entityType" = 'LEAD' and "entityId" = $2) or ("entityType" = 'OPPORTUNITY' and "entityId" = any($3::text[])))`,
      [tenantId, leadId, opportunityIds],
    );
    storedFilesToRemove.push(...fileObjects.flatMap((file) => (file.storageKey ? [file.storageKey] : [])));

    // The bookings themselves go with the lead.
    const bookingCodes = await eraseBookingCodes(tenantId, leadId);
    if (bookingCodes) deletedCounts.bookingCodes = bookingCodes;
    const visitorCodes = await eraseVisitorCodes(tenantId, leadId);
    if (visitorCodes) deletedCounts.visitorCodes = visitorCodes;
    const portals = await erasePortalPerson(user, tenantId, leadId);
    if (portals.accounts) deletedCounts.portalAccounts = portals.accounts;
    if (portals.submissions) deletedCounts.portalSubmissions = portals.submissions;
    storedFilesToRemove.push(...portals.storedFiles);

    deletedCounts.emailLogs =
      (await execute(`delete from "EmailLog" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId])) +
      (await execute(`delete from "EmailLog" where "tenantId" = $1 and "entityType" = 'OPPORTUNITY' and "entityId" = any($2::text[])`, [tenantId, opportunityIds]));
    deletedCounts.communicationOutbox = await forgetMessages(tenantId, `(o."entityType" = 'LEAD' and o."entityId" = $2) or (o."entityType" = 'OPPORTUNITY' and o."entityId" = any($3::text[]))`, [leadId, opportunityIds]);
    deletedCounts.consent = await execute(`delete from "CommunicationConsent" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId]);
    deletedCounts.consentHistory = await execute(`delete from "CommunicationConsentHistory" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2`, [tenantId, leadId]);

    // Opportunities of this lead, and duplicates of it, that were deleted and wait in the recycle bin.
    deletedCounts.recycleBin = await forgetDeletedRecordsOfLead(tenantId, leadId);

    let blockedReason: string | null = null;
    let opportunitiesDeleted = 0;
    let linked = false;
    const isLinked = (error: unknown) => (error as { code?: string })?.code === "23503";
    for (const opportunity of opportunities) {
      try {
        opportunitiesDeleted += await execute(`delete from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, opportunity.id]);
      } catch (error) {
        linked ||= isLinked(error);
      }
    }
    deletedCounts.opportunities = opportunitiesDeleted;

    let leadDeleted = false;
    const kept = opportunities.length - opportunitiesDeleted;
    if (!kept) {
      try {
        await execute(`delete from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, leadId]);
        leadDeleted = true;
      } catch (error) {
        blockedReason = isLinked(error)
          ? "The lead was kept: other records that must stay are linked to it. The rest was deleted."
          : "The lead couldn't be deleted because something went wrong. The rest was deleted. Start the request again.";
      }
    } else {
      const which = kept === 1 ? "1 opportunity" : `${kept} opportunities`;
      blockedReason = linked
        ? `The lead and ${which} were kept: commission or other records that must stay are linked to ${kept === 1 ? "it" : "them"}. The rest was deleted.`
        : `${which} couldn't be deleted because something went wrong, so the lead was kept too. The rest was deleted. Start the request again.`;
    }

    // Every row that named a stored file is gone: now the files themselves. One that storage refuses
    // to remove is something held back, so the request says so instead of reading as complete.
    const filesLeft = await removeStoredFiles(tenantId, request.id, storedFilesToRemove.splice(0));
    if (filesLeft) {
      deletedCounts.storedFilesNotRemoved = filesLeft;
      blockedReason = [blockedReason, `${filesLeft} stored ${filesLeft === 1 ? "file" : "files"} could not be removed from storage.`].filter(Boolean).join(" ");
    }

    // Deliberately does not log the deleted data itself (that would defeat the point of an
    // erasure request) -- only that a deletion happened, by whom, and what (if anything) was
    // held back.
    await createAuditLog(user as any, "DELETE", "PRIVACY_REQUEST", request.id, null, null, {
      entityType: "LEAD",
      entityId: leadId,
      leadDeleted,
      deletedCounts,
      doNotContactKept,
      blockedReason,
    }).catch(() => undefined);

    const status = leadDeleted && !blockedReason ? "COMPLETED" : "PARTIAL";
    await completeRequest(request.id, { status, resultSummary: { leadDeleted, ...deletedCounts, doNotContactKept }, error: blockedReason });
    return { requestId: request.id, status, leadDeleted, deletedCounts, blockedReason };
  } catch (error) {
    // The rows of these files were already deleted before the failure, so nothing would ever find
    // the files again: they are removed now, not left behind.
    await removeStoredFiles(tenantId, request.id, storedFilesToRemove.splice(0)).catch(() => undefined);
    const message = error instanceof Error ? error.message : "Unknown error";
    await completeRequest(request.id, { status: "FAILED", error: message });
    throw error;
  }
}

/**
 * Files a sender chose for the heading (or a card) of one template message to this lead. A template's own
 * default file is shared by every message sent with it and must never go with one person, so each of these
 * has to hold: the message says the sender uploaded it ("upload", not shared); it lies in the folder only
 * such files are written to; no template holds it; no other lead's message holds it. A file that fails any
 * of them stays. The message's text and what filled each blank go with the message's row.
 */
async function chosenHeadingFiles(tenantId: string, leadId: string): Promise<{ storageKey: string }[]> {
  const files = `cross join lateral jsonb_each(case when jsonb_typeof(m."templateSnapshot" -> 'files') = 'object' then m."templateSnapshot" -> 'files' else '{}'::jsonb end) f`;
  const chosen = await query<{ storageKey: string }>(
    `select distinct f.value ->> 'storageKey' as "storageKey" from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" and c."tenantId" = m."tenantId" ${files}
      where c."tenantId" = $1 and c."leadId" = $2 and f.value ->> 'shared' = 'false' and m."templateSnapshot" -> 'sources' ->> f.key = 'upload'
        and starts_with(f.value ->> 'storageKey', 'whatsapp/' || $1::text || '/sent/')`, [tenantId, leadId]);
  if (!chosen.length) return [];
  const kept = await query<{ storageKey: string }>(
    `select f.value ->> 'storageKey' as "storageKey" from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" and c."tenantId" = m."tenantId" ${files}
      where m."tenantId" = $1 and c."leadId" is distinct from $2 and m."templateSnapshot" -> 'files' is not null and f.value ->> 'storageKey' = any($3::text[])
     union
     select k.key from unnest($3::text[]) as k(key)
      where exists (select 1 from "WhatsAppTemplate" t where t."tenantId" = $1 and strpos(t.variables::text, k.key) > 0)
         or exists (select 1 from "FileObject" o where o."tenantId" = $1 and o."storageKey" = k.key and o."entityType" is distinct from 'WHATSAPP_MESSAGE')`,
    [tenantId, leadId, chosen.map((file) => file.storageKey)]);
  const keep = new Set(kept.map((file) => file.storageKey));
  return chosen.filter((file) => !keep.has(file.storageKey));
}

// Removes stored files whose rows are already deleted. Returns how many storage would not remove;
// the log names how many, never which (a storage key can carry a file name).
async function removeStoredFiles(tenantId: string, requestId: string, storageKeys: string[]) {
  let left = 0;
  for (const storageKey of new Set(storageKeys)) {
    await deletePrivateFile(storageKey).catch(() => { left += 1; });
  }
  if (left) logEvent("error", "PRIVACY_DELETE_FILES_LEFT", { tenantId, privacyRequestId: requestId, filesLeft: left });
  return left;
}
