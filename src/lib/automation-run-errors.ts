import { AUTOMATION_WEBHOOK_MAX_ATTEMPTS } from "@/lib/automation-webhook-step";

// Plain-language text for an automation run's error code, for run history (client-safe).
export function describeAutomationRunError(error: string | null | undefined): string | null {
  if (!error) return null;
  const deliveryFailed = error.match(/^AUTOMATION_WEBHOOK_DELIVERY_FAILED:(\d+):(.+)$/);
  if (deliveryFailed) {
    const tries = Number(deliveryFailed[1]);
    return `A background webhook wasn't delivered after ${tries} ${tries === 1 ? "try" : "tries"}. ${describeAutomationRunError(deliveryFailed[2])}`;
  }
  const notWritable = error.match(/^AUTOMATION_FIELD_NOT_WRITABLE:[^.]+\.(.+)$/);
  if (notWritable) return `A step tried to change "${notWritable[1]}", which automations can't change.`;
  const notImplemented = error.match(/^AUTOMATION_STEP_NOT_IMPLEMENTED:(.+)$/);
  if (notImplemented) return `This automation has a step this version of the CRM can't run (${notImplemented[1]}). Remove it and publish again.`;
  if (error === "AUTOMATION_STEP_RETIRED:increment_score") return "This automation has a \"Change lead score\" step, which is no longer supported: lead scores come from scoring rules only. Remove the step and publish again.";
  const http = error.match(/^AUTOMATION_WEBHOOK_HTTP_(\d{3})$/);
  if (http) return `The webhook answered with an error (HTTP ${http[1]}).`;
  if (error === "AUTOMATION_WEBHOOK_TIMEOUT") return "The webhook didn't answer within 10 seconds.";
  if (error === "AUTOMATION_WEBHOOK_UNSAFE_URL") return "The webhook address isn't allowed: it points to an internal or private address.";
  if (error === "AUTOMATION_WEBHOOK_FAILED") return "The webhook couldn't be reached.";
  if (error === "AUTOMATION_RUN_INTERRUPTED") return "This run was interrupted (the server restarted or stopped) before it finished. Steps that had already run are kept; the rest did not run.";
  if (error === "TENANT_EVENT_RATE_LIMIT") return "Queued: this workspace had more than 1,000 automation events in one minute, so this run waited its turn.";
  if (error === "AUTOMATION_NOT_ACTIVE") return "Not run: the automation was switched off or archived before its turn came.";
  if (error === "MAX_EXECUTIONS_PER_RECORD") return "Skipped: this record has already been through this automation the most times its settings allow.";
  if (error === "AUTOMATION_BACKLOG_FULL") return "Skipped: this workspace already has too many automation events waiting.";
  if (error.startsWith("AUTOMATION_QUEUE_ABANDONED")) return "Stopped: the background worker was interrupted while running this too many times.";
  return error;
}

// One background webhook delivery of a run, as run history shows it.
export function describeWebhookDelivery(delivery: { status: string; attempts: number; error: string | null }): string {
  const tries = (count: number) => `${count} ${count === 1 ? "try" : "tries"}`;
  if (delivery.status === "DELIVERED") return `Background webhook delivered (${tries(delivery.attempts)}).`;
  const reason = describeAutomationRunError(delivery.error);
  if (delivery.status === "FAILED") return [`Background webhook not delivered after ${tries(delivery.attempts)}.`, reason].filter(Boolean).join(" ");
  if (delivery.status === "CANCELLED") return "Background webhook cancelled: Automations was switched off.";
  if (!delivery.attempts) return "Background webhook waiting to be sent.";
  return [`Background webhook: try ${delivery.attempts} of ${AUTOMATION_WEBHOOK_MAX_ATTEMPTS} failed.`, reason, "It will try again."].filter(Boolean).join(" ");
}

// Run status as run history shows it: RUNNING while a run waits for a webhook, QUEUED while it
// waits for its turn above the per-minute limit.
export function automationRunStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case "QUEUED": return "Queued (rate limit)";
    case "RUNNING": return "Running";
    case "WAITING": return "Waiting";
    case "COMPLETED": return "Completed";
    case "FAILED": return "Failed";
    case "CANCELLED": return "Not run";
    case "SKIPPED": return "Skipped";
    default: return String(status ?? "");
  }
}
