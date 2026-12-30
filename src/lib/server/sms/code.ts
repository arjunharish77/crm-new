import { randomUUID } from "node:crypto";
import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { maskRecipient } from "@/lib/mask-recipient";
import { formatPhone } from "@/lib/phone";
import { isSmsConnector, smsConfigProblem } from "@/lib/sms/providers";
import { SMS_CODE_DEFAULT_TEXT, smsFields } from "@/lib/sms/template-settings";
import { isCommunicationEmergencyStopActive } from "@/lib/server/comm-emergency-stop";
import { assertTemplatesSendableForTenant, expandSnippetsForTenant, isSuppressed, renderTemplate, sendUnqueuedMessage, withOpenProviderSecrets } from "@/lib/server/communications";
import { getPhoneInputCountry } from "@/lib/server/phone";
import { isPermanentSendError } from "@/lib/server/smtp-sender";
import { reserveMonthlyMessage } from "@/lib/server/usage-limits";

// A sign-in code by SMS. It goes out at once and past the outbox, because the outbox keeps the text of every
// message. Nothing here may log, store or return the code: no error is passed on, only one of three reasons.

export type SmsCodeResult = { ok: true; providerMessageId: string | null } | { ok: false; reason: "NOT_CONFIGURED" | "TEMPORARY" | "REFUSED" };
type Refusal = Extract<SmsCodeResult, { ok: false }>["reason"];

const CODE = /^[0-9A-Za-z]{4,12}$/;

/** The provider the outbox would use for an SMS, when it is set up. The type only: no secret leaves this function. */
async function smsProvider(tenantId: string, client?: Queryable): Promise<string | null> {
  const row = await queryOne<{ id: string; providerType: string; config: Record<string, unknown> | null; secretConfig: unknown }>(
    `select p.id, p."providerType", p.config, p."secretConfig" from "CommunicationProviderConfig" p
       join "Tenant" t on t.id = p."tenantId" and t.status = 'ACTIVE'
      where p."tenantId" = $1 and p.channel = 'SMS' and p."isActive" = true order by p."updatedAt" desc limit 1`,
    [tenantId], client,
  );
  if (!row) return null;
  if (!isSmsConnector(row.providerType)) return row.providerType === "GENERIC_HTTP" && String(row.config?.endpointUrl ?? "").trim() ? row.providerType : null;
  try {
    return smsConfigProblem(row.providerType, row.config, withOpenProviderSecrets(row, tenantId)?.secretConfig) ? null : row.providerType;
  } catch {
    return null; // The keys can't be opened: recorded where they are opened.
  }
}

const inTenant = <T>(tenantId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);

/** Whether the workspace has an SMS provider that is switched on and filled in. */
export function smsReady(tenantId: string): Promise<boolean> {
  return inTenant(tenantId, async () => !!(await smsProvider(tenantId)));
}

/** The text with the code in it, or null when the chosen template can't carry one. */
async function codeText(tenantId: string, code: string, templateId: string | undefined, tx: Queryable): Promise<string | null> {
  if (!templateId) return renderTemplate(SMS_CODE_DEFAULT_TEXT, { code });
  const template = await queryOne<{ body: string; tokenDefaults: Record<string, unknown> | null; lockedHeader: string | null; lockedFooter: string | null }>(
    `select body, "tokenDefaults", "lockedHeader", "lockedFooter" from "CommunicationTemplate" where "tenantId" = $1 and id = $2 and channel = 'SMS' and "isActive" = true`,
    [tenantId, templateId], tx,
  );
  if (!template) return null;
  try {
    await assertTemplatesSendableForTenant(tenantId, [templateId], tx);
  } catch {
    return null;
  }
  const defaults = template.tokenDefaults ?? {};
  const fields = smsFields(template.body);
  // Any other field has nobody's value here: the SMS would go out with a hole in it.
  if (!fields.includes("code") || fields.some((field) => field !== "code" && !String(defaults[field] ?? "").trim())) return null;
  const parts = [template.lockedHeader ? await expandSnippetsForTenant(tenantId, template.lockedHeader, tx) : null,
    renderTemplate(await expandSnippetsForTenant(tenantId, template.body, tx), { code }, defaults),
    template.lockedFooter ? await expandSnippetsForTenant(tenantId, template.lockedFooter, tx) : null];
  return parts.filter(Boolean).join("\n");
}

/** Whether this SMS may go, and its text. The emergency stop and blocked numbers count; a lead's Do not SMS and the monthly limit don't hold back a code somebody asked for. */
async function prepare(tenantId: string, to: string, code: string, templateId: string | undefined, tx: Queryable): Promise<{ refusal: Refusal } | { providerType: string; recipient: string; body: string }> {
  const providerType = await smsProvider(tenantId, tx);
  if (!providerType) return { refusal: "NOT_CONFIGURED" };
  if (await isCommunicationEmergencyStopActive(tx)) return { refusal: "TEMPORARY" };
  let recipient: string;
  try {
    recipient = formatPhone(to, "E164", await getPhoneInputCountry(tenantId, to, tx));
  } catch {
    return { refusal: "REFUSED" };
  }
  if (!recipient || (await isSuppressed(tenantId, "SMS", recipient, tx))) return { refusal: "REFUSED" };
  const body = await codeText(tenantId, code, templateId, tx);
  if (!body) return { refusal: "NOT_CONFIGURED" };
  await reserveMonthlyMessage(tenantId, "PORTAL_CODE", tx);
  return { providerType, recipient, body };
}

/** A permanent refusal, also from a generic web API, which has no error type of its own for it. */
const refusedForGood = (error: unknown) => isPermanentSendError(error) || /^HTTP_CONNECTOR_FAILED_4(?!08|29)\d\d\b/.test(error instanceof Error ? error.message : "");

/**
 * Sends one sign-in code by SMS, now, with the workspace's own SMS provider.
 *  - NOT_CONFIGURED: no provider that works, or the chosen template can't be used for a code;
 *  - REFUSED: this number can't get one (not a number, or blocked), or the provider said no;
 *  - TEMPORARY: worth trying again later.
 * The caller limits how often codes may be asked for.
 */
export async function sendSmsCode(input: { tenantId: string; to: string; code: string; purpose: "PORTAL_CODE"; templateId?: string }): Promise<SmsCodeResult> {
  const { tenantId, to, code, purpose, templateId } = input;
  if (!CODE.test(code)) return { ok: false, reason: "REFUSED" };
  try {
    return await inTenant(tenantId, async () => {
      const ready = await withTransaction({ id: "", tenantId, roleId: null }, (tx) => prepare(tenantId, to, code, templateId, tx));
      if ("refusal" in ready) return { ok: false as const, reason: ready.refusal };
      let providerMessageId: string | null;
      try {
        ({ providerMessageId } = await sendUnqueuedMessage({ id: randomUUID(), tenantId, channel: "SMS", recipient: ready.recipient, body: ready.body, templateId: templateId ?? null }));
      } catch (error) {
        return { ok: false as const, reason: refusedForGood(error) ? "REFUSED" as const : "TEMPORARY" as const };
      }
      // Only that a code went out, for support: the masked number, never the code. The SMS is already sent, so
      // a row that can't be written changes nothing.
      await execute(
        `insert into "CommunicationDeliveryEvent" (id, "tenantId", channel, "eventType", "providerMessageId", "providerPayload", "occurredAt", "createdAt")
         values ($1, $2, 'SMS', 'CODE_SENT', $3, $4, now(), now())`,
        [randomUUID(), tenantId, providerMessageId, { provider: ready.providerType, to: maskRecipient(ready.recipient), purpose }],
      ).catch(() => undefined);
      return { ok: true as const, providerMessageId };
    });
  } catch {
    return { ok: false, reason: "TEMPORARY" };
  }
}
