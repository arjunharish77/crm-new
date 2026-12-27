import { aboutClosedLead } from "@/lib/server/closed-numbers";
import { withTransaction } from "@/lib/db/transaction";
import { canUseModule } from "@/lib/module-access";
import { assertRecordVisibleForUser } from "@/lib/server/crm";
import { readSentSnapshot, type SnapshotViewer } from "@/lib/server/comm-sent-snapshots";
import { hideContactsInText, HIDDEN_EMAIL, visibleAddress } from "@/lib/server/record-privacy";
import { heldMessageColumn } from "@/lib/server/merged-fields";
import { SnapshotError } from "@/lib/communication-snapshots/format";
import { listMessageEvents } from "@/lib/server/comm-timeline";
import { buildInertPreviewDocument, scrubRecipientLinks } from "@/lib/communication-timeline/preview";
import { entryPointLabel, latestActivityWord, messageActivityOutcome, type TimelineEvent } from "@/lib/communication-timeline/events";

// Communications P2 WP-L (spec §10 modal; E14; T10): the history modal of one client-domain email.
//
//   Permission (the same rule as the record feed and WP-K's viewer): the message must belong to the
//   viewer's own workspace and be a COMM_SERVICE email; a Tenant Admin (or a Super Admin inside the
//   workspace) may open any; anyone else needs the Activities module and must be able to open the
//   linked lead or opportunity. Everything else, including another workspace's message, answers
//   NOT_FOUND (indistinguishable from a missing one).
//   Content: ONLY from the sealed snapshot through WP-K readSentSnapshot (hash-verified, audited,
//   unsubscribe targets neutralised, BCC for admins only). Never re-rendered: if the snapshot is
//   expired, missing or fails its checks, the modal shows an explicit "unavailable" state. The HTML is
//   returned as an inert srcdoc document (preview.ts) for a sandboxed frame; the visible preference
//   links (recipient tokens) are removed from the HTML and the text as well.
//   Technical details (provider id, entry point, template, credits, consent basis): admins only.

export class MessageHistoryError extends Error {
  constructor(readonly code: "NOT_FOUND" | "TENANT_CONTEXT_REQUIRED") {
    super(code);
    this.name = "MessageHistoryError";
  }
}

export type MessageHistoryViewer = SnapshotViewer & { roleId?: string | null };

export type MessageHistoryContent =
  | {
      available: true;
      subject: string;
      from: string;
      to: string[];
      cc: string[];
      bcc: string[];
      replyTo: string[];
      // The inert srcdoc document for <iframe sandbox="">, or null for a text-only email.
      previewDocument: string | null;
      text: string | null;
      attachments: [];
    }
  | { available: false; reason: "FIELD_HIDDEN" | "EXPIRED" | "PENDING" | "MISSING" | "INTEGRITY_FAILED" | "DECRYPT_FAILED" };

export type MessageHistory = {
  message: {
    ref: string;
    status: string;
    outcome: string;
    category: string | null;
    createdAt: string;
    acceptedAt: string | null;
    latest: { type: string; label: string; at: string } | null;
    sentBy: string | null;
    entity: { type: "LEAD" | "OPPORTUNITY"; id: string } | null;
  };
  events: TimelineEvent[];
  content: MessageHistoryContent;
  technical: Record<string, string | number | boolean | null> | null;
};

const REF = /^[A-Za-z0-9._:-]{1,200}$/;

function isAdmin(viewer: MessageHistoryViewer) {
  return !!(viewer.isTenantAdmin || viewer.isPlatformAdmin);
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

type Deps = {
  aboutClosedLead: typeof aboutClosedLead;
  readSnapshot: typeof readSentSnapshot;
  assertRecordVisible: (viewer: MessageHistoryViewer, entityType: string, entityId: string) => Promise<void>;
};
const defaultDeps: Deps = {
  aboutClosedLead,
  readSnapshot: readSentSnapshot,
  assertRecordVisible: (viewer, entityType, entityId) => assertRecordVisibleForUser(viewer as never, entityType, entityId),
};

export async function getMessageHistoryForUser(viewer: MessageHistoryViewer, messageRef: string, overrides: Partial<Deps> = {}): Promise<MessageHistory> {
  const deps = { ...defaultDeps, ...overrides };
  if (!viewer?.tenantId || !viewer.id) throw new MessageHistoryError("TENANT_CONTEXT_REQUIRED");
  if (typeof messageRef !== "string" || !REF.test(messageRef)) throw new MessageHistoryError("NOT_FOUND");
  const tenantId = viewer.tenantId;
  const admin = isAdmin(viewer);

  // Scoped like every tenant read: the restricted login under ENFORCE_TENANT_RLS, else the owner pool
  // with app.tenant_id; the explicit tenant predicate holds in both.
  const loaded = await withTransaction({ id: viewer.id, tenantId, roleId: viewer.roleId ?? null }, async (tx) => {
    const row = (await tx.query<any>(
      `select o.id, o.status, coalesce(o."deliveryState", 'NONE') as "deliveryState", o.category, o."createdAt", o."acceptedAt", o."entityType", o."entityId",
              o."entryPoint", o."actorKind", o."templateId", o."providerMessageId", o."consentPurposeKey", o."consentBasis", o."creditReservationId",
              o."snapshotId", o."contentSha256", o."needsManualDecision", o.error, o.attempts, o."sendingDomainId",
              a."latestEventAt", a."latestEventType", ${heldMessageColumn(viewer as never)}
         from "CommunicationOutbox" o left join "Activity" a on a.id = o."activityId" and a."tenantId" = o."tenantId"
        where o."tenantId" = $1 and o.id = $2 and o.dispatcher = 'COMM_SERVICE' and o.channel = 'EMAIL'`,
      [tenantId, messageRef])).rows[0];
    if (!row) return null;
    const events = await listMessageEvents((sql, values) => tx.query<any>(sql, values).then((result) => result.rows), tenantId, [row.id]);
    return { row, events: events.get(row.id) ?? [] };
  });
  if (!loaded) throw new MessageHistoryError("NOT_FOUND");
  const { row } = loaded;
  const entityType = String(row.entityType ?? "").toUpperCase();
  const entity = row.entityId && (entityType === "LEAD" || entityType === "OPPORTUNITY") ? { type: entityType as "LEAD" | "OPPORTUNITY", id: String(row.entityId) } : null;
  if (!admin) {
    if (!entity || !canUseModule(viewer as never, "activities", "read")) throw new MessageHistoryError("NOT_FOUND");
    try {
      await deps.assertRecordVisible(viewer, entity.type, entity.id);
    } catch {
      throw new MessageHistoryError("NOT_FOUND");
    }
  }

  // Whether this person may have the address: with the lead, or with an opportunity of theirs (closed-numbers.ts).
  const [leadClosed] = !admin && entity ? await deps.aboutClosedLead(viewer as never, [entity.type === "LEAD" ? { leadId: entity.id } : { opportunityId: entity.id }]) : [false];
  let content: MessageHistoryContent;
  try {
    // Its text shows a field that is hidden from this person (merged-fields.ts): the copy isn't opened at all.
    const snapshot = row.heldBack ? null : await deps.readSnapshot(viewer, { messageRef: row.id });
    if (!snapshot) {
      content = { available: false, reason: "FIELD_HIDDEN" };
    } else if (!snapshot.available) {
      content = { available: false, reason: snapshot.reason };
    } else {
      const document = snapshot.content;
      const html = document.html ? [document.html, document.compliance.footerHtml].filter(Boolean).join("") : null;
      // The customer's address is their lead's email: hidden with it, as are numbers and addresses in the message.
      const addresses = (list: string[]) => list.map((address) => (leadClosed ? null : visibleAddress(viewer as never, address)) ?? HIDDEN_EMAIL);
      const text = document.text ? [document.text, document.compliance.footerText].filter(Boolean).join("\n\n") : null;
      content = {
        available: true,
        subject: hideContactsInText(viewer as never, document.subject),
        from: document.headers.from,
        to: addresses(document.headers.to),
        cc: addresses(document.headers.cc),
        // readSentSnapshot already empties BCC for non-admins; kept explicit here.
        bcc: admin ? addresses(document.headers.bcc) : [],
        replyTo: document.headers.replyTo,
        previewDocument: html ? buildInertPreviewDocument(hideContactsInText(viewer as never, html)) : null,
        text: hideContactsInText(viewer as never, scrubRecipientLinks(text)),
        attachments: [],
      };
    }
  } catch (error) {
    if (error instanceof SnapshotError && error.code === "SNAPSHOT_NOT_FOUND") content = { available: false, reason: "MISSING" };
    else throw error;
  }

  return {
    message: {
      ref: row.id,
      status: row.status,
      outcome: messageActivityOutcome(row),
      category: row.category ?? null,
      createdAt: iso(row.createdAt)!,
      acceptedAt: iso(row.acceptedAt),
      latest: row.latestEventType && row.latestEventAt ? { type: row.latestEventType, label: latestActivityWord(row.latestEventType), at: iso(row.latestEventAt)! } : null,
      sentBy: entryPointLabel(row.entryPoint),
      entity,
    },
    events: loaded.events,
    content,
    technical: admin ? {
      providerMessageId: row.providerMessageId ?? null,
      entryPoint: row.entryPoint ?? null,
      actorKind: row.actorKind ?? null,
      templateId: row.templateId ?? null,
      category: row.category ?? null,
      consentPurposeKey: row.consentPurposeKey ?? null,
      consentBasis: row.consentBasis ?? null,
      creditReservationId: row.creditReservationId ?? null,
      snapshotId: row.snapshotId ?? null,
      contentSha256: row.contentSha256 ?? null,
      sendingDomainId: row.sendingDomainId ?? null,
      attempts: typeof row.attempts === "number" ? row.attempts : null,
      errorCode: row.error ?? null,
      needsManualDecision: row.needsManualDecision === true,
    } : null,
  };
}
