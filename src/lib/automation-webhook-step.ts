// Settings of an automation webhook step. Client-safe: the builder and the server read the same
// rules.
export const AUTOMATION_WEBHOOK_DELIVERY_MODES = ["wait", "background"] as const;
export type AutomationWebhookDeliveryMode = (typeof AUTOMATION_WEBHOOK_DELIVERY_MODES)[number];
export const AUTOMATION_WEBHOOK_METHODS = ["GET", "POST", "PUT", "PATCH"] as const;
export type AutomationWebhookMethod = (typeof AUTOMATION_WEBHOOK_METHODS)[number];

// "wait": the run waits for the answer and stops if the call fails (the earlier steps' changes
// are kept). "background": the run carries on; the webhook outbox sends it and retries.
// A step saved before this setting existed waits, as every webhook step did.
export function webhookDeliveryMode(data: Record<string, unknown>): AutomationWebhookDeliveryMode {
  return data.deliveryMode === "background" ? "background" : "wait";
}

export function webhookMethod(data: Record<string, unknown>): AutomationWebhookMethod {
  const method = String(data.method ?? "POST").toUpperCase();
  return (AUTOMATION_WEBHOOK_METHODS as readonly string[]).includes(method) ? (method as AutomationWebhookMethod) : "POST";
}

// "Send in the background": 5 tries over about an hour. These are the waits after tries 1-4, so
// the tries fall at +0, +1, +5, +20 and +60 minutes.
export const AUTOMATION_WEBHOOK_MAX_ATTEMPTS = 5;
export const AUTOMATION_WEBHOOK_RETRY_MINUTES: readonly number[] = [1, 4, 15, 40];

export type WebhookStepProblem = "URL_REQUIRED" | "URL_INVALID" | "METHOD_INVALID" | "DELIVERY_MODE_INVALID";

// What's wrong with a webhook step's settings, or null. The builder shows it and won't save the
// step; creating live, publishing and live workflow updates refuse it (assertWebhookStepsValid,
// which also refuses addresses inside our network -- that needs DNS, so it's server-only).
export function webhookStepProblem(data: Record<string, unknown>): WebhookStepProblem | null {
  const url = String(data.url ?? "").trim();
  if (!url) return "URL_REQUIRED";
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return "URL_INVALID";
  const method = data.method;
  if (method !== undefined && method !== null && method !== "" && !(AUTOMATION_WEBHOOK_METHODS as readonly string[]).includes(String(method).toUpperCase())) return "METHOD_INVALID";
  const mode = data.deliveryMode;
  if (mode !== undefined && mode !== null && mode !== "" && !(AUTOMATION_WEBHOOK_DELIVERY_MODES as readonly string[]).includes(String(mode))) return "DELIVERY_MODE_INVALID";
  return null;
}

export const WEBHOOK_STEP_PROBLEM_TEXT: Record<WebhookStepProblem | "UNSAFE_URL", string> = {
  URL_REQUIRED: "Enter the web address to call.",
  URL_INVALID: "Enter a full web address starting with https:// (or http://).",
  METHOD_INVALID: "Use GET, POST, PUT or PATCH.",
  DELIVERY_MODE_INVALID: "Choose when the call is made: wait for the response, or send in the background.",
  UNSAFE_URL: "This address points to an internal or private network, which automations can't call.",
};

// The "When it runs" choice in the step's settings, with the help text shown under it.
export const WEBHOOK_DELIVERY_MODE_OPTIONS: ReadonlyArray<{ value: AutomationWebhookDeliveryMode; label: string; help: string }> = [
  {
    value: "wait",
    label: "Wait for the response",
    help: "The automation calls this address and waits up to 10 seconds. If the call fails or the answer is an error, the automation stops at this step. Changes made by earlier steps are kept. Later steps run only after a successful call.",
  },
  {
    value: "background",
    label: "Send in the background",
    help: "The automation carries on straight away. The CRM makes the call afterwards and tries up to 5 times over about an hour. If every try fails, workspace admins get a notification and the run history shows each try.",
  },
];
