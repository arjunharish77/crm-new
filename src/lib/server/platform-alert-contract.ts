import { z } from "zod";

export const PLATFORM_ALERT_EVENT = "crm.platform_admin_notification.requested";
export const PLATFORM_ALERT_VERSION = 1;
export const PLATFORM_ALERT_MAX_BYTES = 32 * 1024;
const metric = z.enum(["ACTIVE_USERS", "PARTNER_LOGINS", "STORAGE", "MONTHLY_MESSAGES"]);
const level = z.union([z.literal(80), z.literal(100)]);
const moduleKey = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const text = (max: number) => z.string().min(1).max(max).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]|<[^>]*>/i.test(value));
const common = { title: text(160), message: text(2000), category: z.enum(["TASKS", "REASSIGNMENT", "VIEWS", "INTEGRATIONS", "MARKETING", "REPORTS", "CALLS", "CASES", "APPLICATIONS", "NBA", "SECURITY"]).optional() };
const usage = z.object({
  ...common, kind: z.literal("USAGE_LIMIT"),
  source: z.object({ metric, period: z.string().regex(/^(current|\d{4}-\d{2})$/), level, occurrenceId: z.string().uuid() }).strict(),
  data: z.object({ event: z.enum(["USAGE_LIMIT_WARNING", "USAGE_LIMIT_REACHED"]), metric, level, limit: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(),
}).strict();
const trial = z.object({
  ...common, kind: z.literal("MODULE_TRIAL"),
  source: z.object({ moduleKey, event: z.enum(["MODULE_TRIAL_ENDING", "MODULE_TRIAL_EXPIRED"]), occurrenceId: z.string().uuid() }).strict(),
  data: z.object({ event: z.enum(["MODULE_TRIAL_ENDING", "MODULE_TRIAL_EXPIRED"]), moduleKey, dependents: z.array(moduleKey).max(128), trialEndsAt: z.string().datetime().optional() }).strict(),
}).strict();
// G5 §3.2/§3.5: a stored credential failed to open (wrong or retired key, tampered or moved value).
// Names the purpose and error code only: never a credential reference value, ciphertext or secret.
const secretPurpose = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/).max(80);
const secretCode = z.enum(["SECRET_DECRYPT_FAILED", "SECRET_KEY_RETIRED"]);
const secretFailure = z.object({
  ...common, kind: z.literal("SECRET_DECRYPT_FAILED"),
  source: z.object({ purpose: secretPurpose, code: secretCode, occurrenceId: z.string().uuid() }).strict(),
  data: z.object({ event: z.literal("SECRET_DECRYPT_FAILED"), purpose: secretPurpose, code: secretCode, keyId: z.string().regex(/^[a-z0-9]{2,16}$/).nullable() }).strict(),
}).strict();
// Communications P3 WP-3K: a workspace's (or sending domain's) email reputation state changed, was
// observed to need a change (observe-only), or was changed by a Super Admin. Codes and states only.
const sendingState = z.enum(["NORMAL", "WARNED", "RESTRICTED", "PAUSED"]);
const reputationEvent = z.enum(["AUTO_ESCALATED", "AUTO_CLEARED", "OBSERVED_WOULD_ESCALATE", "OBSERVED_WOULD_CLEAR", "MANUAL_PAUSED", "MANUAL_RESTRICTED", "RESTORED"]);
const reputationScope = z.enum(["TENANT", "DOMAIN"]);
const reputation = z.object({
  ...common, kind: z.literal("COMMUNICATION_REPUTATION"),
  source: z.object({ scope: reputationScope, event: reputationEvent, occurrenceId: z.string().uuid() }).strict(),
  data: z.object({
    event: reputationEvent, scope: reputationScope, domainId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable(),
    fromState: sendingState, toState: sendingState, enforced: z.boolean(), reasonCodes: z.array(z.string().regex(/^[A-Z0-9_]{1,40}$/)).max(8),
  }).strict(),
}).strict();
const schema = z.discriminatedUnion("kind", [usage, trial, secretFailure, reputation]).superRefine((value, context) => {
  const valid = value.kind === "USAGE_LIMIT"
    ? value.source.metric === value.data.metric && value.source.level === value.data.level && value.data.event === (value.source.level === 80 ? "USAGE_LIMIT_WARNING" : "USAGE_LIMIT_REACHED")
    : value.kind === "MODULE_TRIAL"
      ? value.source.moduleKey === value.data.moduleKey && value.source.event === value.data.event
      : value.kind === "COMMUNICATION_REPUTATION"
        ? value.source.scope === value.data.scope && value.source.event === value.data.event && (value.data.scope === "DOMAIN") === (value.data.domainId !== null)
        : value.source.purpose === value.data.purpose && value.source.code === value.data.code;
  if (!valid) context.addIssue({ code: "custom", message: "PLATFORM_ALERT_SOURCE_MISMATCH" });
});
export type PlatformAlertPayload = z.infer<typeof schema>;

export class InvalidPlatformAlertError extends Error {
  constructor() { super("INVALID_PLATFORM_ALERT"); }
}
export function parsePlatformAlert(value: unknown): PlatformAlertPayload {
  try {
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > PLATFORM_ALERT_MAX_BYTES) throw new InvalidPlatformAlertError();
    return schema.parse(value);
  } catch { throw new InvalidPlatformAlertError(); }
}
