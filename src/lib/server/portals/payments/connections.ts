import { randomBytes } from "node:crypto";
import { z } from "zod";
import { appBaseUrlString } from "@/lib/app-url";
import { execute, jsonbParam, query, queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { GATEWAY_LABELS, GATEWAYS, type Gateway } from "@/lib/portals/payments";
import { logEvent } from "@/lib/server/logger";
import { openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { assertPortals, findPortal, isPortalAdmin, type PortalUser } from "../access";
import { PortalError, portalInputError } from "../errors";
import { assertAdmin, assertPersonDecides, audit, newId } from "./common";
import { ADAPTERS, gatewayCall, GatewayError, type GatewayCall, type GatewayContext } from "./gateways";

// The workspace's own accounts at payment gateways. Its keys are sealed, only ever written, and never leave the server.
// A portal's own connection goes before one for all portals; TEST ones are for staging, LIVE ones for live.

export type ConnectionRow = {
  id: string; tenantId: string; portalId: string | null; provider: Gateway; name: string; mode: "TEST" | "LIVE"; isTest: boolean; secrets: unknown; webhookToken: string; status: "ACTIVE" | "OFF"; isMain: boolean;
  checkedAt: Date | null; checkOk: boolean | null; checkNote: string | null; lastMessageAt: Date | null; comparedAt: Date | null; comparison: Record<string, unknown>; createdAt: Date;
};
const COLS = `g.id, g."tenantId", g."portalId", g.provider, g.name, g.mode, g."isTest", g.secrets, g."webhookToken", g.status, g."isMain", g."checkedAt", g."checkOk", g."checkNote", g."lastMessageAt", g."comparedAt", g.comparison, g."createdAt"`;
const secretContext = (tenantId: string, id: string) => ({ tenantId, purpose: "portal_payment.keys" as const, ref: credentialRef("portal_payment.keys", id) });

// Tests put a made-up gateway here; nothing can on a real server.
let transport: GatewayCall = gatewayCall;
export function useGatewayTransport(call: GatewayCall | null) {
  if (process.env.NODE_ENV === "production") throw new Error("Not on a real server");
  transport = call ?? gatewayCall;
}
export const keysOf = (row: ConnectionRow) => openSecretJson<Record<string, string>>(row.secrets, secretContext(row.tenantId, row.id));
export function gatewayOf(row: ConnectionRow): { adapter: (typeof ADAPTERS)[Gateway]; context: GatewayContext } {
  return { adapter: ADAPTERS[row.provider], context: { mode: row.mode, keys: keysOf(row), call: transport } };
}
export const connectionById = (tenantId: string, id: string, client?: Queryable) => queryOne<ConnectionRow>(`select ${COLS} from "PortalPaymentConnection" g where g."tenantId" = $1 and g.id = $2`, [tenantId, id], client);
/** Where a new payment goes. */
export const mainConnection = (tenantId: string, portalId: string, isTest: boolean, client?: Queryable) =>
  queryOne<ConnectionRow>(`select ${COLS} from "PortalPaymentConnection" g where g."tenantId" = $1 and (g."portalId" is null or g."portalId" = $2) and g."isTest" = $3 and g."isMain" and g.status = 'ACTIVE' order by g."portalId" nulls last limit 1`, [tenantId, portalId, isTest], client);
/** The address a gateway sends its messages to. It names the workspace's connection before anything else is known. */
export const connectionByToken = (provider: Gateway, token: string) =>
  queryOneAsSystem<ConnectionRow>(`select ${COLS} from "PortalPaymentConnection" g join "Tenant" t on t.id = g."tenantId" where g."webhookToken" = $1 and g.provider = $2`, [token, provider]);
export const messageAddress = (row: Pick<ConnectionRow, "provider" | "webhookToken">) => `${appBaseUrlString().replace(/\/$/, "")}/api/public/portal-payments/${row.provider.toLowerCase()}/${row.webhookToken}`;

const shown = (row: ConnectionRow) => {
  const adapter = ADAPTERS[row.provider];
  let saved: Record<string, string> = {};
  try { saved = keysOf(row); } catch { /* shown as not saved: type them again */ }
  return {
    id: row.id, portalId: row.portalId, provider: row.provider, providerName: GATEWAY_LABELS[row.provider], name: row.name, mode: row.mode, status: row.status, isMain: row.isMain, checkedAt: row.checkedAt, checkOk: row.checkOk, checkNote: row.checkNote, lastMessageAt: row.lastMessageAt,
    comparedAt: row.comparedAt, comparison: row.comparison, messageAddress: messageAddress(row), messageSetup: adapter.messageSetup, keysSaved: adapter.keyFields.filter((field) => !!saved[field.key]).map((field) => field.key),
  };
};
export type ConnectionView = ReturnType<typeof shown>;
export const gatewayChoices = () => GATEWAYS.map((provider) => { const { keyFields, currencies, needs, messageSetup } = ADAPTERS[provider]; return { provider, name: GATEWAY_LABELS[provider], keyFields, currencies, needs, messageSetup }; });

export async function listConnections(user: PortalUser) {
  const tenantId = await assertPortals(user, "full");
  const rows = await query<ConnectionRow>(`select ${COLS} from "PortalPaymentConnection" g where g."tenantId" = $1 order by g.mode, g."isMain" desc, g."createdAt"`, [tenantId]);
  return { connections: rows.map(shown), gateways: gatewayChoices(), canChange: isPortalAdmin(user) };
}
const keysInput = z.record(z.string().max(40), z.string().trim().max(2000));
const createInput = z.strictObject({ provider: z.enum(GATEWAYS), portalId: z.string().max(64).nullable().default(null), name: z.string().trim().min(1, "Give it a name.").max(120), mode: z.enum(["TEST", "LIVE"]), keys: keysInput });
const changeInput = z.strictObject({ name: z.string().trim().min(1, "Give it a name.").max(120).optional(), status: z.enum(["ACTIVE", "OFF"]).optional(), isMain: z.literal(true).optional(), keys: keysInput.optional() });

function checkedKeys(provider: Gateway, mode: "TEST" | "LIVE", typed: Record<string, string>, saved: Record<string, string> = {}): Record<string, string> {
  const keys: Record<string, string> = {}, fields: Record<string, string> = {};
  for (const field of ADAPTERS[provider].keyFields) {
    const value = typed[field.key] || saved[field.key] || "";
    if (!value) fields[`keys.${field.key}`] = "Fill this in.";
    else if (/[^\x21-\x7e]/.test(value)) fields[`keys.${field.key}`] = "This has a space or a character that can't be in a key.";
    else if ((field.key === "webhookSecret" || field.key === "webhookPassword") && value.length < 16) fields[`keys.${field.key}`] = "Use at least 16 characters.";
    else keys[field.key] = value;
  }
  if (Object.keys(fields).length) throw new PortalError("Some keys are missing or not right.", 400, { fields });
  const wrong = ADAPTERS[provider].wrongMode?.(mode, keys);
  if (wrong) throw new PortalError(wrong, 400, { fields: { [`keys.${ADAPTERS[provider].keyFields[0].key}`]: wrong } });
  return keys;
}
async function admin(user: PortalUser): Promise<string> {
  const tenantId = await assertPortals(user, "full");
  assertAdmin(user, "Only a workspace admin can connect a payment gateway.");
  assertPersonDecides(user);
  return tenantId;
}
export async function createConnection(user: PortalUser, raw: unknown) {
  const tenantId = await admin(user), parsed = createInput.safeParse(raw);
  if (!parsed.success) throw portalInputError(parsed.error);
  const input = parsed.data, keys = checkedKeys(input.provider, input.mode, input.keys), id = newId();
  if (input.portalId) await findPortal(tenantId, input.portalId);
  await withTransaction(user as never, async (tx) => {
    await execute(`select pg_advisory_xact_lock(hashtext('portal-gateways:' || $1))`, [tenantId], tx);
    const count = await queryOne<{ n: number; main: boolean }>(`select count(*)::int as n, coalesce(bool_or("isMain" and mode = $2 and "portalId" is not distinct from $3), false) as main from "PortalPaymentConnection" where "tenantId" = $1`, [tenantId, input.mode, input.portalId], tx);
    if (count!.n >= 50) throw new PortalError("There are already 50 payment connections. Use one of them.", 409);
    await execute(`insert into "PortalPaymentConnection" (id, "tenantId", "portalId", provider, name, mode, secrets, "webhookToken", "isMain", "createdBy") values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
      [id, tenantId, input.portalId, input.provider, input.name, input.mode, jsonbParam(sealSecretJson(keys, secretContext(tenantId, id))), randomBytes(24).toString("base64url"), !count!.main, user.id], tx);
    await audit(user, tenantId, "PAYMENT_CONNECTED", "PORTAL_PAYMENT_CONNECTION", id, { provider: input.provider, mode: input.mode, name: input.name, portalId: input.portalId }, tx);
  });
  return { id, ...(await checkConnection(user, id)) };
}
export async function changeConnection(user: PortalUser, id: string, raw: unknown) {
  const tenantId = await admin(user), parsed = changeInput.safeParse(raw);
  if (!parsed.success) throw portalInputError(parsed.error);
  const input = parsed.data;
  await withTransaction(user as never, async (tx) => {
    await execute(`select pg_advisory_xact_lock(hashtext('portal-gateways:' || $1))`, [tenantId], tx);
    const row = await connectionById(tenantId, id, tx);
    if (!row) throw new PortalError("This connection doesn't exist any more.", 404);
    const status = input.status ?? row.status, typed = Object.fromEntries(Object.entries(input.keys ?? {}).filter(([, value]) => value));
    if (input.isMain && status === "OFF") throw new PortalError("A connection that is off can't be the main one.", 409);
    if (input.isMain) await execute(`update "PortalPaymentConnection" set "isMain" = false, "updatedAt" = now() where "tenantId" = $1 and mode = $2 and "portalId" is not distinct from $3 and "isMain"`, [tenantId, row.mode, row.portalId], tx);
    let secrets = row.secrets;
    if (Object.keys(typed).length) {
      let saved: Record<string, string> = {};
      try { saved = keysOf(row); } catch { /* the old ones can't be opened any more: all have to be typed */ }
      secrets = sealSecretJson(checkedKeys(row.provider, row.mode, typed, saved), secretContext(tenantId, id));
    }
    await execute(`update "PortalPaymentConnection" set name = $3, status = $4, "isMain" = $5, secrets = $6::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, input.name ?? row.name, status, status === "ACTIVE" && (input.isMain ?? row.isMain), jsonbParam(secrets)], tx);
    await audit(user, tenantId, "PAYMENT_CONNECTION_CHANGED", "PORTAL_PAYMENT_CONNECTION", id, { name: input.name, status: input.status, isMain: input.isMain, keysChanged: Object.keys(typed) }, tx);
  });
  return input.keys ? checkConnection(user, id) : { ok: true, note: null };
}
/** "Check the keys": asks the gateway something harmless with them. */
export async function checkConnection(user: PortalUser, id: string): Promise<{ ok: boolean; note: string | null }> {
  const tenantId = await admin(user), row = await connectionById(tenantId, id);
  if (!row) throw new PortalError("This connection doesn't exist any more.", 404);
  const { adapter, context } = gatewayOf(row);
  let note: string | null;
  try { note = await adapter.checkKeys(context); } catch (error) {
    if (!(error instanceof GatewayError)) logEvent("error", "portal_payment_check_failed", { tenantId, connectionId: id, error: error instanceof Error ? error.message : "" });
    note = error instanceof GatewayError ? error.message : "The keys couldn't be checked. Try again in a moment.";
  }
  await execute(`update "PortalPaymentConnection" set "checkedAt" = now(), "checkOk" = $3, "checkNote" = $4 where "tenantId" = $1 and id = $2`, [tenantId, id, note === null, note], undefined);
  return { ok: note === null, note };
}
/** Only one that never took a payment; others are switched off, so that refunds and late messages still work. */
export async function deleteConnection(user: PortalUser, id: string) {
  const tenantId = await admin(user);
  await withTransaction(user as never, async (tx) => {
    const row = await queryOne<{ used: boolean }>(`select exists (select 1 from "PortalPayment" p where p."tenantId" = $1 and p."connectionId" = g.id) as used from "PortalPaymentConnection" g where g."tenantId" = $1 and g.id = $2 for update of g`, [tenantId, id], tx);
    if (!row) throw new PortalError("This connection doesn't exist any more.", 404);
    if (row.used) throw new PortalError("Payments were made with this connection, so it stays for refunds and receipts. Switch it off instead.", 409);
    await execute(`delete from "PortalGatewayMessage" where "tenantId" = $1 and "connectionId" = $2`, [tenantId, id], tx);
    await execute(`delete from "PortalPaymentConnection" where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    await audit(user, tenantId, "PAYMENT_CONNECTION_REMOVED", "PORTAL_PAYMENT_CONNECTION", id, {}, tx);
  });
}
/** A gateway that refuses the saved keys: seen on the settings page, and staff are told. */
export const noteRefusedKeys = (row: Pick<ConnectionRow, "tenantId" | "id">, note: string) =>
  execute(`update "PortalPaymentConnection" set "checkedAt" = now(), "checkOk" = false, "checkNote" = $3 where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, note]).then(() => undefined, () => undefined);
