import { NextResponse } from "next/server";
import { triggerLabel } from "@/components/automations/trigger-types";
import { WEBHOOK_STEP_PROBLEM_TEXT } from "@/lib/automation-webhook-step";
import { WHATSAPP_STEP_PROBLEMS } from "@/lib/whatsapp/automation-step";
import { badRequest, forbidden, notFound, serverError, unauthorized, userMessage } from "@/lib/server/http";

const FIELD_NOT_WRITABLE = "AUTOMATION_FIELD_NOT_WRITABLE:";
const FIELD_CLOSED = "AUTOMATION_FIELD_CLOSED:";
const WEBHOOK_STEP_INVALID = "AUTOMATION_WEBHOOK_STEP_INVALID:";
const WHATSAPP_STEP_INVALID = "AUTOMATION_WHATSAPP_STEP_INVALID:";
const TRIGGER_NEVER_STARTS = "AUTOMATION_TRIGGER_NEVER_STARTS:";
const DRAFT_CHANGED = "AUTOMATION_DRAFT_CHANGED";
const LEAD_STATUS_UNKNOWN = "AUTOMATION_LEAD_STATUS_UNKNOWN:";

// Shared error mapping for the automation draft, publish and version routes (decision 29).
export function automationRouteError(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return unauthorized();
  if (message === "FORBIDDEN") return forbidden();
  if (message.startsWith("FEATURE_DISABLED")) return badRequest("Automations is not enabled for this workspace");
  if (message === "AUTOMATION_NOT_FOUND") return notFound("Automation not found");
  if (message === "AUTOMATION_VERSION_NOT_FOUND") return notFound("That version doesn't exist");
  if (message === "AUTOMATION_ARCHIVED") return NextResponse.json({ message: "This automation is archived. Restore it to make changes." }, { status: 409 });
  // `reason` tells the builder to offer Reload.
  if (message === DRAFT_CHANGED) return NextResponse.json({ code: "USER_MESSAGE", reason: "DRAFT_CHANGED", message: "Somebody changed this draft after you opened it. Reload to see the changes." }, { status: 409 });
  if (message.startsWith(TRIGGER_NEVER_STARTS)) return userMessage(`Nothing in the CRM starts "${triggerLabel(message.slice(TRIGGER_NEVER_STARTS.length))}" yet, so this automation would never run. Choose another trigger, then publish it.`);
  if (message === "AUTOMATION_NOTHING_TO_PUBLISH") return NextResponse.json({ message: "There are no unpublished changes." }, { status: 409 });
  if (message === "AUTOMATION_NAME_REQUIRED") return badRequest("Give the automation a name before publishing");
  if (message === "AUTOMATION_TRIGGER_REQUIRED") return badRequest("Choose what starts the automation before publishing");
  if (message === "AUTOMATION_WORKFLOW_INVALID") return badRequest("The workflow can't be read; reload the builder and try again");
  if (message === "AUTOMATION_STEP_UNSUPPORTED") return userMessage("The workflow has a step this version of the CRM doesn't know. Remove it and publish again.");
  if (message.startsWith(FIELD_NOT_WRITABLE)) {
    const field = (error as { field?: string }).field ?? message.slice(FIELD_NOT_WRITABLE.length).split(".").slice(1).join(".");
    return userMessage(`An update step changes "${field}", which automations can't change. Choose another field, then save again.`);
  }
  if (message.startsWith(FIELD_CLOSED)) {
    return userMessage(`A step changes the application field "${message.slice(FIELD_CLOSED.length)}", which you can't change yourself. Choose another field, or ask an admin who can change it to publish this.`, 403);
  }
  if (message === "AUTOMATION_PUBLISH_FORBIDDEN") {
    return userMessage("Only workspace admins can publish automations or switch them on. Your changes are saved as a draft; ask an admin to publish them.", 403);
  }
  if (message.startsWith(WEBHOOK_STEP_INVALID)) {
    const problem = message.slice(WEBHOOK_STEP_INVALID.length) as keyof typeof WEBHOOK_STEP_PROBLEM_TEXT;
    return userMessage(`A webhook step needs fixing: ${WEBHOOK_STEP_PROBLEM_TEXT[problem] ?? "check its address and settings."}`);
  }
  if (message.startsWith(WHATSAPP_STEP_INVALID)) {
    const problem = message.slice(WHATSAPP_STEP_INVALID.length) as keyof typeof WHATSAPP_STEP_PROBLEMS;
    return userMessage(`A WhatsApp step needs fixing: ${WHATSAPP_STEP_PROBLEMS[problem] ?? "check its settings."}`);
  }
  if (message.startsWith(LEAD_STATUS_UNKNOWN)) {
    return userMessage(`An update step sets the lead status to "${message.slice(LEAD_STATUS_UNKNOWN.length)}", which isn't an active status in this workspace. Choose one of your statuses, then save again.`);
  }
  return serverError(fallback, error);
}

// For the older create/update routes that map their own errors: true when automationRouteError
// has a specific answer for this error that those routes don't.
export function isAutomationValidationError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return message.startsWith(FIELD_NOT_WRITABLE) || message.startsWith(FIELD_CLOSED) || message.startsWith(LEAD_STATUS_UNKNOWN) || message.startsWith(WEBHOOK_STEP_INVALID) || message.startsWith(WHATSAPP_STEP_INVALID) || message.startsWith(TRIGGER_NEVER_STARTS) || message === DRAFT_CHANGED || message === "AUTOMATION_PUBLISH_FORBIDDEN";
}
