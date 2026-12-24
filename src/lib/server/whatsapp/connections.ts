import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { inTenant, requireWhatsApp, WhatsAppError, type WhatsAppErrorCode, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { MetaApiError, metaPhoneNumbers, metaSubscribe, type MetaCredentials } from "@/lib/server/whatsapp/meta-client";
import { metaErrorCode } from "@/lib/whatsapp/rules";

// A workspace's own WhatsApp Business accounts (admins). The access token and app secret are write-only:
// no function here returns them, and the audit log records that they changed, never their value.

type Secrets = { accessToken: string; appSecret: string; verifyToken: string };
const secretContext = (tenantId: string, id: string) => ({ tenantId, purpose: "whatsapp.connection" as const, ref: credentialRef("whatsapp.connection", id) });

export type ConnectionRow = { id: string; tenantId: string; provider: "META" | "ENGATI"; name: string; status: "ACTIVE" | "DISABLED"; accountId: string; secrets: unknown };
export const openConnectionSecrets = (row: Pick<ConnectionRow, "id" | "tenantId" | "secrets">) => openSecretJson<Secrets>(row.secrets, secretContext(row.tenantId, row.id));

export async function loadConnection(client: Queryable, tenantId: string, id: string, lock = false): Promise<ConnectionRow> {
  const row = (await client.query<ConnectionRow>(
    `select id, "tenantId", provider, name, status, "accountId", secrets from public."WhatsAppConnection" where "tenantId" = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, id])).rows[0];
  if (!row) throw new WhatsAppError("NOT_FOUND");
  return row;
}

export const webhookPath = (connectionId: string) => `/api/communications/webhooks/whatsapp/${connectionId}`;

const newConnection = z.object({
  name: z.string().trim().min(1).max(80),
  accountId: z.string().trim().regex(/^[0-9]{5,30}$/),
  accessToken: z.string().trim().min(20).max(1000).regex(/^\S+$/),
  appSecret: z.string().trim().min(16).max(200).regex(/^\S+$/),
}).strict();
const connectionChange = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  status: z.enum(["ACTIVE", "DISABLED"]).optional(),
  accessToken: newConnection.shape.accessToken.optional(),
  appSecret: newConnection.shape.appSecret.optional(),
  newVerifyToken: z.literal(true).optional(),
}).strict();
const settingsChange = z.object({ unknownNumbers: z.enum(["LIST", "CREATE_LEAD"]).optional(), partnerAccess: z.boolean().optional(), defaultNumberId: z.string().min(1).max(100).optional() }).strict();

export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new WhatsAppError("REQUEST_INVALID");
  return parsed.data;
}

// The same refusals, said to the admin who can fix them instead of to the person sending.
const SETUP_CODES: Record<string, WhatsAppErrorCode> = { TOKEN_INVALID: "ACCESS_TOKEN_REFUSED", PERMISSION_MISSING: "ACCESS_TOKEN_LIMITED", PAYMENT_REQUIRED: "PAYMENT_METHOD_MISSING", ACCOUNT_BLOCKED: "ACCOUNT_RESTRICTED" };

/** Meta's refusal while an admin is setting up, in words they can act on. */
export function metaSetupError(error: unknown): WhatsAppError {
  if (!(error instanceof MetaApiError)) return new WhatsAppError("META_UNAVAILABLE");
  if (error.badAppSecret) return new WhatsAppError("APP_SECRET_INVALID");
  if (error.metaCode === null || error.status >= 500) return new WhatsAppError("META_UNAVAILABLE");
  if (error.metaCode === 100) return new WhatsAppError("ACCOUNT_NOT_FOUND");
  const code = metaErrorCode(error.metaCode);
  return new WhatsAppError(code === "REFUSED" ? "META_UNAVAILABLE" : SETUP_CODES[code] ?? code);
}

type Phone = { externalId: string; displayPhone: string; verifiedName: string | null; quality: string | null };
async function readAccount(credentials: MetaCredentials, accountId: string): Promise<Phone[]> {
  try {
    const rows = await metaPhoneNumbers(credentials, accountId);
    await metaSubscribe(credentials, accountId);
    return rows.filter((row) => /^[0-9]{3,40}$/.test(String(row.id))).map((row) => ({
      externalId: String(row.id), displayPhone: String(row.display_phone_number ?? row.id).slice(0, 40),
      verifiedName: row.verified_name ? String(row.verified_name).slice(0, 120) : null, quality: row.quality_rating ? String(row.quality_rating).slice(0, 20) : null,
    }));
  } catch (error) {
    throw metaSetupError(error);
  }
}

async function saveNumbers(client: Queryable, tenantId: string, connectionId: string, phones: Phone[]) {
  for (const phone of phones) {
    await client.query(
      `insert into public."WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "verifiedName", quality)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict ("connectionId", "externalId") do update set "displayPhone" = excluded."displayPhone", "verifiedName" = excluded."verifiedName",
         quality = excluded.quality, "isActive" = true, "updatedAt" = now()`,
      [randomUUID(), tenantId, connectionId, phone.externalId, phone.displayPhone, phone.verifiedName, phone.quality]);
  }
  await client.query(
    `update public."WhatsAppNumber" set "isActive" = false, "isDefault" = false, "updatedAt" = now()
      where "tenantId" = $1 and "connectionId" = $2 and "isActive" and not ("externalId" = any($3::text[]))`,
    [tenantId, connectionId, phones.map((phone) => phone.externalId)]);
  await ensureDefault(client, tenantId);
}

// One default number while the workspace has any: the oldest, until an admin chooses another.
async function ensureDefault(client: Queryable, tenantId: string) {
  await client.query(
    `update public."WhatsAppNumber" set "isDefault" = true, "updatedAt" = now()
      where id = (select n.id from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c.status = 'ACTIVE'
                   where n."tenantId" = $1 and n."isActive" order by n."createdAt", n."displayPhone" limit 1)
        and not exists (select 1 from public."WhatsAppNumber" where "tenantId" = $1 and "isDefault" and "isActive")`, [tenantId]);
}

function uniqueError(error: unknown): never {
  const item = error as { code?: string; constraint?: string };
  if (item?.code === "23505" && item.constraint === "WhatsAppConnection_live_account") throw new WhatsAppError("ACCOUNT_IN_USE");
  if (item?.code === "23505" && item.constraint === "WhatsAppNumber_live_external") throw new WhatsAppError("NUMBER_IN_USE");
  throw error;
}

const audit = (user: WhatsAppUser, action: string, id: string, detail: Record<string, unknown>, client: Queryable) =>
  createAuditLog(user as never, action, "WHATSAPP_CONNECTION", id, null, null, detail, client as never);

/** Connects a Meta account: everything is checked with Meta before anything is stored. */
export async function createMetaConnection(user: WhatsAppUser, input: unknown) {
  await inTenant(user, (tx) => requireWhatsApp(tx, user, "admin"));
  const data = parseInput(newConnection, input);
  const phones = await readAccount(data, data.accountId);
  if (!phones.length) throw new WhatsAppError("NO_NUMBERS");
  const id = randomUUID();
  const verifyToken = randomBytes(24).toString("base64url");
  await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    await tx.query(
      `insert into public."WhatsAppConnection" (id, "tenantId", provider, name, "accountId", secrets, health, "checkedAt", "createdBy")
       values ($1, $2, 'META', $3, $4, $5, 'OK', now(), $6)`,
      [id, tenantId, data.name, data.accountId, JSON.stringify(sealSecretJson({ accessToken: data.accessToken, appSecret: data.appSecret, verifyToken }, secretContext(tenantId, id))), user.id]);
    await saveNumbers(tx, tenantId, id, phones);
    await audit(user, "CREATE", id, { provider: "META", name: data.name, accountId: data.accountId, numbers: phones.length }, tx);
  }).catch(uniqueError);
  return { id, webhookPath: webhookPath(id), verifyToken };
}

export async function updateConnection(user: WhatsAppUser, id: string, input: unknown) {
  const data = parseInput(connectionChange, input);
  const before = await inTenant(user, async (tx) => loadConnection(tx, await requireWhatsApp(tx, user, "admin"), id));
  const old = openConnectionSecrets(before);
  const secrets: Secrets = {
    accessToken: data.accessToken ?? old.accessToken, appSecret: data.appSecret ?? old.appSecret,
    verifyToken: data.newVerifyToken ? randomBytes(24).toString("base64url") : old.verifyToken,
  };
  const status = data.status ?? before.status;
  const recheck = before.provider === "META" && status === "ACTIVE" && (!!data.accessToken || !!data.appSecret || before.status === "DISABLED");
  const phones = recheck ? await readAccount(secrets, before.accountId) : null;
  await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    await loadConnection(tx, tenantId, id, true);
    await tx.query(
      `update public."WhatsAppConnection" set name = $3, status = $4, secrets = $5, "updatedAt" = now(),
         health = case when $6 then 'OK' else health end, "healthCode" = case when $6 then null else "healthCode" end, "checkedAt" = case when $6 then now() else "checkedAt" end,
         "webhookVerifiedAt" = case when $7 then null else "webhookVerifiedAt" end
       where "tenantId" = $1 and id = $2`,
      [tenantId, id, data.name ?? before.name, status, JSON.stringify(sealSecretJson(secrets, secretContext(tenantId, id))), recheck, data.newVerifyToken === true]);
    if (phones) await saveNumbers(tx, tenantId, id, phones);
    if (status === "DISABLED" && before.status === "ACTIVE") {
      await tx.query(`update public."WhatsAppNumber" set "isActive" = false, "isDefault" = false, "updatedAt" = now() where "tenantId" = $1 and "connectionId" = $2`, [tenantId, id]);
      await ensureDefault(tx, tenantId);
    }
    await audit(user, "UPDATE", id, {
      name: data.name, status: data.status, accessTokenReplaced: !!data.accessToken, appSecretReplaced: !!data.appSecret, verifyTokenReplaced: data.newVerifyToken === true,
    }, tx);
  }).catch(uniqueError);
  return { id, webhookPath: webhookPath(id), ...(data.newVerifyToken ? { verifyToken: secrets.verifyToken } : {}) };
}

/** "Check now": reads the account again, refreshes its numbers and records whether it works. */
export async function checkConnection(user: WhatsAppUser, id: string) {
  const row = await inTenant(user, async (tx) => loadConnection(tx, await requireWhatsApp(tx, user, "admin"), id));
  if (row.status !== "ACTIVE") throw new WhatsAppError("CONNECTION_OFF");
  try {
    const phones = await readAccount(openConnectionSecrets(row), row.accountId);
    await inTenant(user, async (tx) => {
      await saveNumbers(tx, row.tenantId, id, phones);
      await setHealth(tx, row.tenantId, id, null);
    }).catch(uniqueError);
    return { ok: true as const };
  } catch (error) {
    if (!(error instanceof WhatsAppError)) throw error;
    if (error.code !== "META_UNAVAILABLE") await inTenant(user, (tx) => setHealth(tx, row.tenantId, id, error.code));
    throw error;
  }
}

// Stored codes come from SEND_ERRORS and the setup errors; both have words for people.
const healthMessage = (code: string) => new WhatsAppError((SETUP_CODES[code] ?? code) as WhatsAppErrorCode).userMessage ?? "Meta refused the last check.";

export type EventProblems = { failed: number; skipped: number };
const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`;

/**
 * What the connection's health line says about Meta's events of the last 7 days that didn't become
 * messages: ones the CRM couldn't read or work on, and ones for a WhatsApp account that isn't connected
 * in this workspace. Null when there were none.
 */
export function eventProblemsMessage({ failed, skipped }: EventProblems): string | null {
  const parts: string[] = [];
  if (failed > 0) parts.push(`${count(failed, "event from Meta", "events from Meta")} in the last 7 days couldn't be read or worked on, so a message or a delivery mark may be missing. Tell Unnatify support.`);
  if (skipped > 0) parts.push(`${count(skipped, "event", "events")} in the last 7 days ${skipped === 1 ? "was" : "were"} for a WhatsApp account that isn't connected in this workspace. If the same Meta app serves another account, connect that account here too.`);
  return parts.length ? parts.join(" ") : null;
}

export async function setHealth(client: Queryable, tenantId: string, id: string, code: string | null) {
  await client.query(
    `update public."WhatsAppConnection" set health = $3, "healthCode" = $4, "checkedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
    [tenantId, id, code ? "ERROR" : "OK", code]);
}

export async function getWhatsAppSettings(user: WhatsAppUser) {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const connections = (await tx.query(
      `select id, provider, name, status, "accountId", health, "healthCode", "checkedAt", "webhookVerifiedAt", "lastWebhookAt", "templatesSyncedAt", "createdAt"
         from public."WhatsAppConnection" where "tenantId" = $1 order by "createdAt"`, [tenantId])).rows;
    const numbers = (await tx.query(
      `select id, "connectionId", "displayPhone", "verifiedName", quality, "isDefault", "isActive" from public."WhatsAppNumber" where "tenantId" = $1 order by "createdAt", "displayPhone"`, [tenantId])).rows;
    const settings = (await tx.query<{ unknownNumbers: "LIST" | "CREATE_LEAD"; partnerAccess: boolean }>(`select "unknownNumbers", "partnerAccess" from public."WhatsAppSettings" where "tenantId" = $1`, [tenantId])).rows[0];
    // FAILED: unreadable, or still failing after every try. PROCESSED with a code: nothing in it was this workspace's.
    const events = (await tx.query<{ connectionId: string; failed: number; skipped: number }>(
      `select "connectionId", count(*) filter (where state = 'FAILED')::int as failed, count(*) filter (where state = 'PROCESSED' and "errorCode" is not null)::int as skipped
         from public."WhatsAppWebhookEvent" where "tenantId" = $1 and "receivedAt" > now() - interval '7 days' and (state = 'FAILED' or (state = 'PROCESSED' and "errorCode" is not null)) group by "connectionId"`, [tenantId])).rows;
    return {
      unknownNumbers: settings?.unknownNumbers ?? "LIST",
      partnerAccess: settings?.partnerAccess === true,
      connections: connections.map((row) => {
        const eventProblems: EventProblems = { failed: Number(events.find((item) => item.connectionId === row.id)?.failed ?? 0), skipped: Number(events.find((item) => item.connectionId === row.id)?.skipped ?? 0) };
        // One line on the page: Meta's refusal first, then what happened to its events.
        const said = [row.healthCode ? healthMessage(String(row.healthCode)) : null, eventProblemsMessage(eventProblems)].filter(Boolean).join(" ");
        return { ...row, healthMessage: said || null, eventProblems, webhookPath: webhookPath(String(row.id)), numbers: numbers.filter((number) => number.connectionId === row.id) };
      }),
    };
  });
}

export async function updateWhatsAppSettings(user: WhatsAppUser, input: unknown) {
  const data = parseInput(settingsChange, input);
  await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    if (data.unknownNumbers || data.partnerAccess !== undefined) {
      // Only what was sent changes; the other choice keeps its saved value (or its default on the first save).
      await tx.query(
        `insert into public."WhatsAppSettings" as saved ("tenantId", "unknownNumbers", "partnerAccess", "updatedBy")
         values ($1, coalesce($2::text, 'LIST'), coalesce($3::boolean, false), $4)
         on conflict ("tenantId") do update set "unknownNumbers" = coalesce($2::text, saved."unknownNumbers"),
           "partnerAccess" = coalesce($3::boolean, saved."partnerAccess"), "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
        [tenantId, data.unknownNumbers ?? null, data.partnerAccess ?? null, user.id]);
    }
    if (data.defaultNumberId) {
      const number = (await tx.query(`select id from public."WhatsAppNumber" where "tenantId" = $1 and id = $2 and "isActive" for update`, [tenantId, data.defaultNumberId])).rows[0];
      if (!number) throw new WhatsAppError("NOT_FOUND");
      await tx.query(`update public."WhatsAppNumber" set "isDefault" = false, "updatedAt" = now() where "tenantId" = $1 and "isDefault" and id <> $2`, [tenantId, data.defaultNumberId]);
      await tx.query(`update public."WhatsAppNumber" set "isDefault" = true, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, data.defaultNumberId]);
    }
    await audit(user, "UPDATE", tenantId, { settings: data }, tx);
  });
  return getWhatsAppSettings(user);
}

export function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
