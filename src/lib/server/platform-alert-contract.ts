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
const schema = z.discriminatedUnion("kind", [usage, trial]).superRefine((value, context) => {
  const valid = value.kind === "USAGE_LIMIT"
    ? value.source.metric === value.data.metric && value.source.level === value.data.level && value.data.event === (value.source.level === 80 ? "USAGE_LIMIT_WARNING" : "USAGE_LIMIT_REACHED")
    : value.source.moduleKey === value.data.moduleKey && value.source.event === value.data.event;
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
