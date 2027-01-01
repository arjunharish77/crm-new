import { randomUUID } from "crypto";
import { sha256Hex } from "@comm/contracts/recipient-hash";
import { queryOne, execute } from "@/lib/db/query";
import { cancelPendingJourneyStepsForRecord, setPreferenceForRecord } from "@/lib/server/marketing-journeys";
import { badRequest, notFound, tooManyRequests } from "@/lib/server/http";
import { maskRecipient } from "@/lib/mask-recipient";
import { mirrorLegacyConsent, mirrorLegacySuppression } from "@/lib/server/comm-preferences";
import { checkRateLimit, connectionFromRequest, giveBackRateLimit } from "@/lib/server/rate-limit";
import { readJsonAtMost } from "@/lib/server/read-at-most";
import { Answered, route } from "@/lib/server/route";

type Outbox = { id: string; tenantId: string; channel: string; recipient: string | null; entityType: string | null; entityId: string | null };

// Public, unauthenticated by design -- reached from an unsubscribe link in a sent
// email/WhatsApp/SMS, identified by the CommunicationOutbox row id rather than a
// separate token system (that row id already uniquely and non-guessably identifies
// one specific send, which is all this needs). These links never end.
//
// Limits (ATK-14, audit of January 2027). Mail providers send the unsubscribes of many people from a few addresses, so one
// that is real is never refused: only ids that don't exist count against a connection, and the same unsubscribe sent
// over and over is answered with yes without writing it each time.
const PER_MINUTE = { opened: 300, unknown: 300, same: 5 };

/** Written liberally: what matters is that nothing else reaches the database. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const loadOutboxContext = async (outboxId: string) => ID.test(outboxId) ? queryOne<Outbox>(
  `select id, "tenantId", channel, recipient, "entityType", "entityId" from "CommunicationOutbox" where id = $1 limit 1`,
  [outboxId],
) : null;
async function count(request: Request, kind: "opened" | "unknown") {
  const { allowed, resetSeconds } = await checkRateLimit({ key: `unsubscribe-${kind}:${connectionFromRequest(request)}`, limit: PER_MINUTE[kind], windowSeconds: 60 });
  if (!allowed) throw new Answered(tooManyRequests("Too many requests. Please try again in a minute.", resetSeconds));
}

export const GET = route({ guard: (request) => count(request, "opened"), params: ["outboxId"], failed: "Failed to load unsubscribe context" }, async ({ params }) => {
  const outbox = await loadOutboxContext(params.outboxId);
  if (!outbox) return notFound();
  return { channel: outbox.channel, recipient: maskRecipient(outbox.recipient), entityType: outbox.entityType };
});

export const POST = route({ params: ["outboxId"], failed: "Failed to process unsubscribe request" }, async ({ request, params }) => {
  const outbox = await loadOutboxContext(params.outboxId);
  if (!outbox) { await count(request, "unknown"); return notFound(); }
  if (!outbox.entityType || !outbox.entityId) return badRequest("This message isn't linked to a record that can be unsubscribed");

  // A mail provider sends a form and no JSON: this channel. More than needed isn't read, and the wish counts all the same.
  const { body } = await readJsonAtMost(request, 4096);
  const scope: "CHANNEL" | "ALL" = body?.scope === "ALL" ? "ALL" : "CHANNEL";
  const same = { key: `unsubscribe-same:${sha256Hex(`${outbox.id}:${scope}`)}`, limit: PER_MINUTE.same, windowSeconds: 60 };
  if (!(await checkRateLimit(same)).allowed) return { success: true, scope };
  try { await unsubscribe(outbox, outbox.entityType, outbox.entityId, scope); } catch (error) {
    // Not done, so the next one mustn't be told that it was.
    await giveBackRateLimit(same.key);
    throw error;
  }
  return { success: true, scope };
});

async function unsubscribe(outbox: Outbox, entityType: string, entityId: string, scope: "CHANNEL" | "ALL") {
  const now = new Date().toISOString();
  // Each opt-out also goes into the append-only consent history (it used to be missing, so link
  // opt-outs never appeared in a record's consent history), with no user: the recipient did it.
  const optOut = async (channel: string) => {
    await execute(
      `insert into "CommunicationConsent" (id, "tenantId", "entityType", "entityId", channel, status, source, "capturedAt", "updatedAt")
       values ($1, $2, $3, $4, $5, 'OPTED_OUT', 'UNSUBSCRIBE_LINK', $6, $6)
       on conflict ("tenantId", "entityType", "entityId", channel) do update set status = 'OPTED_OUT', source = 'UNSUBSCRIBE_LINK', "updatedAt" = $6`,
      [randomUUID(), outbox.tenantId, entityType, entityId, channel, now],
    );
    await execute(
      `insert into "CommunicationConsentHistory" (id, "tenantId", "entityType", "entityId", channel, status, "lawfulBasis", source, "changedBy", "createdAt")
       values ($1, $2, $3, $4, $5, 'OPTED_OUT', null, 'UNSUBSCRIBE_LINK', null, $6)`,
      [randomUUID(), outbox.tenantId, entityType, entityId, channel, now],
    );
  };
  // The address itself is suppressed too: consent is per record, so a duplicate lead or the
  // lead's opportunity would otherwise keep mailing the same person.
  if (outbox.recipient) {
    const address = outbox.channel === "EMAIL" ? String(outbox.recipient).trim().toLowerCase() : String(outbox.recipient).trim();
    await execute(
      `insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt")
       values ($1, $2, $3, $4, 'UNSUBSCRIBE_LINK', $5)
       on conflict ("tenantId", channel, address) do nothing`,
      [randomUUID(), outbox.tenantId, outbox.channel, address, now],
    );
  }
  if (scope === "ALL") {
    for (const channel of ["EMAIL", "WHATSAPP", "SMS"]) await optOut(channel);
  } else {
    await optOut(outbox.channel);
  }
  // P2 WP-H: old links keep working and land in the new consent model (0181) too, which both send
  // paths read: the record's channel opt-out(s) and the address suppression. Idempotent.
  for (const channel of scope === "ALL" ? ["EMAIL", "WHATSAPP", "SMS"] : [outbox.channel]) {
    await mirrorLegacyConsent({ tenantId: outbox.tenantId, entityType, entityId, channel, status: "OPTED_OUT", source: "LEGACY_LINK" });
  }
  if (outbox.recipient && outbox.channel === "EMAIL") {
    await mirrorLegacySuppression({ tenantId: outbox.tenantId, address: String(outbox.recipient), legacyReason: "UNSUBSCRIBE_LINK", source: "LEGACY_LINK" });
  }

  if (entityType === "LEAD" || entityType === "OPPORTUNITY") {
    await setPreferenceForRecord(outbox.tenantId, entityType, entityId, "GENERAL", false, "UNSUBSCRIBE_LINK");
    await execute(
      `update "MarketingJourneyEnrollment"
       set status = 'UNSUBSCRIBED', "exitedAt" = $1, "exitReason" = 'Recipient unsubscribed'
       where "tenantId" = $2 and "recordType" = $3 and "recordId" = $4 and status = 'ACTIVE'`,
      [now, outbox.tenantId, entityType, entityId],
    );
    // Unsubscribing stops every journey's scheduled steps for this record.
    await cancelPendingJourneyStepsForRecord(outbox.tenantId, null, entityType, entityId);
  }
}
