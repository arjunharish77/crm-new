import { randomUUID } from "crypto";
import type { BlockedChannel, BlockedNumbersPage } from "@/lib/blocked-numbers";
import { query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { formatPhone } from "@/lib/phone";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { getPhoneInputCountry } from "@/lib/server/phone";
import { hideContactsInText, visibleAddress } from "@/lib/server/record-privacy";

// The numbers a workspace doesn't call or message. A number gets here by itself (a STOP reply, a provider's
// opt-out, a privacy deletion) or an admin adds it. Only an admin lifts a block, and says why: the row goes,
// the audit log keeps it. A lead's own "Do not …" switches are separate and stay as they are.

type Admin = AuditWriter;
export class BlockedNumberError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = "BlockedNumberError"; }
}
const PAGE = 100;
const DIGITS = `regexp_replace(address, '[^0-9]', '', 'g')`;

export async function listBlockedNumbers(user: Admin, channel: BlockedChannel, options: { search?: string | null; after?: string | null } = {}): Promise<BlockedNumbersPage> {
  const tenantId = user.tenantId!;
  const digits = String(options.search ?? "").replace(/\D/g, "").replace(/^0+/, "");
  const where = `"tenantId" = $1 and channel = $2 and ($3 = '' or strpos(${DIGITS}, $3) > 0)`;
  const [rows, count] = await Promise.all([
    query<{ id: string; address: string; reason: string | null; createdAt: Date }>(
      `select id, address, reason, "createdAt" from "CommunicationSuppression" s where ${where}
         and ($4::text is null or ("createdAt", id) < (select c."createdAt", c.id from "CommunicationSuppression" c where c.id = $4 and c."tenantId" = $1))
       order by "createdAt" desc, id desc limit ${PAGE + 1}`, [tenantId, channel, digits, options.after ?? null]),
    queryOne<{ total: number }>(`select count(*)::int as total from "CommunicationSuppression" where ${where}`, [tenantId, channel, digits]),
  ]);
  const shown = rows.slice(0, PAGE);
  return {
    rows: shown.map((row) => ({ id: row.id, address: visibleAddress(user as any, row.address) ?? "", reason: hideContactsInText(user as any, row.reason) ?? null, createdAt: new Date(row.createdAt).toISOString() })),
    total: count?.total ?? 0,
    next: rows.length > PAGE ? shown.at(-1)!.id : null,
  };
}

export async function blockNumber(user: Admin, channel: BlockedChannel, input: { number?: unknown; note?: unknown }): Promise<{ already: boolean }> {
  const tenantId = user.tenantId!;
  const typed = typeof input.number === "string" ? input.number.trim() : "";
  if (!typed) throw new BlockedNumberError("Type a phone number.");
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 200) : "";
  const country = await getPhoneInputCountry(tenantId, typed);
  let address = "";
  try { address = formatPhone(typed, "E164", country); } catch { /* said below */ }
  if (!/^\+\d{7,15}$/.test(address)) throw new BlockedNumberError("That isn't a complete phone number. Add the country code, for example +91.");
  return withTransaction({ id: user.id, tenantId }, async (tx) => {
    const there = (await tx.query(`select id from "CommunicationSuppression" where "tenantId" = $1 and channel = $2 and ${DIGITS} = $3 limit 1`, [tenantId, channel, address.slice(1)])).rows[0];
    if (there) return { already: true };
    const row = (await tx.query<{ id: string }>(
      `insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, $3, $4, $5, now())
       on conflict ("tenantId", channel, address) do nothing returning id`, [randomUUID(), tenantId, channel, address, note || "MANUAL"])).rows[0];
    if (!row) return { already: true };
    await writeAuditRow(user, { action: "CREATE", entityType: "COMMUNICATION_SUPPRESSION", entityId: row.id, after: { channel, address, reason: note || "MANUAL" } }, tx);
    return { already: false };
  });
}

export async function liftBlockedNumber(user: Admin, id: string, reasonGiven: unknown): Promise<void> {
  const tenantId = user.tenantId!;
  const why = typeof reasonGiven === "string" ? reasonGiven.trim().slice(0, 300) : "";
  if (why.length < 3) throw new BlockedNumberError("Say why the block is lifted.");
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const row = (await tx.query<{ channel: string; address: string; reason: string | null; digits: string }>(
      `select channel, address, reason, ${DIGITS} as digits from "CommunicationSuppression" where "tenantId" = $1 and id = $2 and channel in ('PHONE', 'SMS', 'WHATSAPP') for update`, [tenantId, id])).rows[0];
    if (!row) throw new BlockedNumberError("This number isn't on the list any more.", 404);
    // Sending compares digits, so an older entry of the same number, written another way, goes with it.
    await tx.query(`delete from "CommunicationSuppression" where "tenantId" = $1 and channel = $2 and ${DIGITS} = $3`, [tenantId, row.channel, row.digits]);
    await writeAuditRow(user, { action: "DELETE", entityType: "COMMUNICATION_SUPPRESSION", entityId: id, before: { channel: row.channel, address: row.address, reason: row.reason }, after: { liftedBecause: why } }, tx);
  });
}
