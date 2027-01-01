import { queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { dispatchDeliveryEventEffects, recordDeliveryEvent } from "@/lib/server/communications";
import { createAuditLog } from "@/lib/server/crm";
import { FORGOTTEN_RECIPIENT } from "@/lib/server/forget-messages";
import { isExternalSendApprovalRequired } from "@/lib/server/manual-messages";
import { heldMessageColumn } from "@/lib/server/merged-fields";
import { getRecordContactAddresses, recipientMatchesRecord } from "@/lib/server/record-contacts";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { UserError } from "@/lib/user-error";

// "Send again" on a message of the older sending path that waits for the provider's answer (SVC-01): a person looked
// and decided. It goes back in the queue once, however often the button is pressed, and every check of the queue
// (opted out, blocked number, sending stopped, quiet hours) counts again. Not counted again towards the monthly limit.

type Person = { id: string; tenantId: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null } & Record<string, unknown>;
type Waiting = { channel: "EMAIL" | "WHATSAPP" | "SMS"; recipient: string; body: string; status: string; entityType: string | null; entityId: string | null; heldBack: boolean };

const notFound = () => new UserError("MESSAGE_NOT_FOUND", "This message wasn't found.", 404);
const settled = () => new UserError("MESSAGE_NOT_WAITING", "This message isn't waiting for an answer any more. Refresh to see what happened to it.", 409);

/** As for a new message: an admin, or somebody who can open its lead or opportunity and see the address it goes to. */
async function assertMaySend(user: Person, tenantId: string, message: Waiting) {
  if (user.isTenantAdmin || user.isPlatformAdmin) return;
  const entityType = String(message.entityType ?? "").toUpperCase();
  if ((entityType !== "LEAD" && entityType !== "OPPORTUNITY") || !message.entityId) throw notFound();
  const contacts = await getRecordContactAddresses(user, entityType, message.entityId).catch((error) => {
    throw error instanceof Error && error.message === "RECORD_NOT_FOUND" ? notFound() : error;
  });
  if (!recipientMatchesRecord(message.channel, message.recipient, contacts)) throw new UserError("RECIPIENT_NOT_ON_RECORD", "This message went to an address that isn't on the record any more. Write a new one instead.");
  if (await isExternalSendApprovalRequired(tenantId)) throw new UserError("APPROVAL_REQUIRED", "Messages need an admin's approval in this workspace. Ask an admin to send this one again.", 403);
}

export async function sendMessageAgain(user: Person, id: string): Promise<{ id: string; status: "QUEUED" }> {
  const tenantId = requireTenantId(user);
  const message = await queryOne<Waiting>(
    `select o.channel, o.recipient, o.body, o.status, o."entityType", o."entityId", ${heldMessageColumn(user as never)}
       from "CommunicationOutbox" o where o."tenantId" = $1 and o.id = $2 and o.dispatcher = 'LEGACY'`, [tenantId, id],
  );
  if (!message) throw notFound();
  await assertMaySend(user, tenantId, message);
  if (message.heldBack) throw new UserError("MESSAGE_HELD_BACK", "You can't send this message again, because you can't see its text.", 403);
  if (message.recipient === FORGOTTEN_RECIPIENT || !message.body) throw new UserError("MESSAGE_FORGOTTEN", "The details of this message were deleted, so it can't be sent again.");
  if (message.status !== "UNKNOWN_ACCEPTANCE") throw settled();
  const event = await withTransaction({ id: user.id, tenantId, roleId: (user.roleId as string | null | undefined) ?? null }, async (tx) => {
    // The one statement that decides: of two presses, or a press and a delivery report, only the first finds it waiting.
    // Without its other way out ("if it fails, send an SMS"): the first copy may have arrived.
    const queued = await queryOne<{ id: string }>(
      `update "CommunicationOutbox"
          set status = 'QUEUED', attempts = 0, "nextAttemptAt" = now(), error = null, "leaseExpiresAt" = null, "claimId" = null, payload = payload - 'fallback', "updatedAt" = now()
        where "tenantId" = $1 and id = $2 and dispatcher = 'LEGACY' and status = 'UNKNOWN_ACCEPTANCE' returning id`, [tenantId, id], tx,
    );
    if (!queued) throw settled();
    await createAuditLog(user as never, "UPDATE", "COMMUNICATION_MESSAGE", id, { status: "UNKNOWN_ACCEPTANCE" }, { status: "QUEUED" }, { status: { from: "UNKNOWN_ACCEPTANCE", to: "QUEUED" }, sentAgain: true }, tx);
    return recordDeliveryEvent(tenantId, id, message.channel, "QUEUED", { sentAgainBy: user.id }, message.entityType, message.entityId, tx, true);
  });
  dispatchDeliveryEventEffects(event, message.channel, "QUEUED", { sentAgainBy: user.id });
  return { id, status: "QUEUED" };
}
