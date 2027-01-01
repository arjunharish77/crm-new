import { FieldRuleError } from "@/lib/field-rules";
import { PhoneValidationError } from "@/lib/phone";
import { UnsupportedFilterError } from "@/lib/query-filters";
import { BulkFieldError } from "@/lib/server/bulk-field-update";
import { SendIntentError } from "@/lib/server/comm-send-intent";
import { DispositionInputError } from "@/lib/server/dispositions";
import { MANUAL_EMAIL_ERROR_MESSAGES, ManualEmailError } from "@/lib/server/manual-email";
import type { McpOutcome } from "@/lib/server/mcp/activity";
import { McpRefusedError } from "@/lib/server/mcp/refused";
import { AccessDeniedError, ModuleAccessError } from "@/lib/server/module-access-error";
import { PortalError } from "@/lib/server/portals/errors";
import { ReportScheduleError } from "@/lib/server/reports/calls/email";
import { RateLimitExceededError } from "@/lib/server/rate-limit";
import { TaskLinkNotAllowedError } from "@/lib/server/task-link-error";
import { WhatsAppError } from "@/lib/server/whatsapp/access";
import { UserError } from "@/lib/user-error";
import { ToolError } from "@/mcp/types";

const NOT_FOUND = "Not found, or this account can't open it.";

// Refusals of the CRM's own functions that a change can meet, in words for the person. Anything not listed
// here is answered with a reference only.
const REFUSALS: Record<string, string> = {
  LEAD_STATUS_UNKNOWN: "Nothing was changed: unknown lead status. list_lead_statuses has them.",
  INVALID_OPPORTUNITY_REFERENCE: "Nothing was changed: choose a lead this account can open, and a type and stage from list_opportunity_types.",
  ACTIVITY_LINK_REQUIRED: "Nothing was changed: give the lead or the opportunity this activity is for.",
  ACTIVITY_TYPE_NOT_FOUND: "Nothing was changed: there is no such activity type. list_activity_types has them.",
  ACTIVITY_TYPE_SYSTEM: "Nothing was changed: the CRM logs that activity type itself. Choose another from list_activity_types.",
  CUSTOM_FIELD_VALUE_INVALID: "Nothing was changed: a custom field has a value of the wrong kind (for example text in a number field).",
  TASK_COMPLETION_NOTE_REQUIRED: "The task isn't completed yet: it needs a note about how it went.",
  TASK_BLOCKED_BY_INCOMPLETE_DEPENDENCY: "The task isn't completed yet: another task has to be finished first. get_task shows which.",
  REASSIGNMENT_TARGET_USER_NOT_FOUND: "Nothing was changed: that person isn't a user of this workspace.",
  REASSIGNMENT_LIMIT_EXCEEDED: "Nothing was changed: this record's owner has been changed too often lately.",
  EXPORT_NOT_ALLOWED: "This account's role can't export this.",
  PHONE_NUMBER_REQUIRED: "This record has no phone number to call.",
  DISPOSITION_OUTCOME_NOT_FOUND: "Nothing was changed: there is no such outcome. list_call_outcomes has them.",
  DISPOSITION_SUB_OUTCOME_REQUIRED: "Nothing was changed: this outcome needs one of its sub-outcomes. list_call_outcomes has them.",
};

export function explain(error: unknown): { outcome: McpOutcome; text: string } | null {
  if (error instanceof McpRefusedError) return { outcome: error.reason === "DAILY_LIMIT" || error.reason === "RATE" ? "LIMIT" : "REFUSED", text: error.message };
  if (error instanceof ToolError) return { outcome: "INVALID", text: error.message };
  if (error instanceof UserError) return { outcome: error.status === 403 ? "REFUSED" : error.status === 404 ? "NOT_FOUND" : "INVALID", text: error.message };
  if (error instanceof ModuleAccessError || error instanceof AccessDeniedError) return { outcome: "REFUSED", text: error.userMessage };
  if (error instanceof TaskLinkNotAllowedError) return { outcome: "INVALID", text: error.userMessage };
  if (error instanceof UnsupportedFilterError) return { outcome: "INVALID", text: `This list can't be filtered by "${String(error.field).slice(0, 60)}" that way.` };
  if (error instanceof PhoneValidationError || error instanceof FieldRuleError) return { outcome: "INVALID", text: error.message };
  if (error instanceof BulkFieldError) return { outcome: "INVALID", text: `Nothing was changed: ${error.message}` };
  if (error instanceof ManualEmailError) return { outcome: "INVALID", text: `The email wasn't sent: ${MANUAL_EMAIL_ERROR_MESSAGES[error.code]}` };
  if (error instanceof WhatsAppError) return { outcome: error.code === "CHAT_NOT_FOUND" || error.code === "LEAD_NOT_FOUND" ? "NOT_FOUND" : "INVALID", text: error.userMessage };
  if (error instanceof SendIntentError) return { outcome: "INVALID", text: `The email service didn't take the message (${error.code}).` };
  if (error instanceof RateLimitExceededError) return { outcome: "LIMIT", text: "Too many of these in a short time. Try again later." };
  if (error instanceof ReportScheduleError) return { outcome: "INVALID", text: `Nothing was saved: ${error.userMessage}` };
  if (error instanceof DispositionInputError) return { outcome: "INVALID", text: `Nothing was changed: ${error.userMessage}` };
  // Portals: written for the person who reads it. A mistake in a document is put into words before it gets here.
  if (error instanceof PortalError) return { outcome: error.status === 404 ? "NOT_FOUND" : error.status === 403 ? "REFUSED" : error.status === 429 ? "LIMIT" : "INVALID", text: error.message };
  const message = error instanceof Error ? error.message : "";
  if (Object.hasOwn(REFUSALS, message)) return { outcome: "INVALID", text: REFUSALS[message] };
  // Not which record it is like: this account may not be allowed to see that one.
  if (message.startsWith("DUPLICATE_RULE_BLOCK")) return { outcome: "INVALID", text: "Nothing was changed: a duplicate rule of this workspace stopped it, because a record with the same details exists already." };
  if (message.startsWith("USAGE_LIMIT_REACHED")) return { outcome: "REFUSED", text: "Nothing was changed: the workspace has reached a limit of its plan." };
  if (message === "ACTIVITY_RECORD_NOT_ACCESSIBLE") return { outcome: "NOT_FOUND", text: NOT_FOUND };
  if (/^[A-Z][A-Z0-9_]*_NOT_FOUND$/.test(message)) return { outcome: "NOT_FOUND", text: NOT_FOUND };
  if (message === "FORBIDDEN" || message.startsWith("ACCESS_DENIED")) return { outcome: "REFUSED", text: "This account isn't allowed to do that." };
  if (message.startsWith("MODULE_DISABLED") || message.startsWith("FEATURE_DISABLED")) return { outcome: "REFUSED", text: "That part of the CRM isn't switched on for this workspace." };
  return null;
}
