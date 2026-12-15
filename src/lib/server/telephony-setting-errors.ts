import { TELEPHONY_KEPT_SECRET_MESSAGES } from "@/lib/server/telephony-secret-view";

// Plain-language text for the error codes the settings save raises, shared by the Test tab so its
// warnings read like the messages Save shows.
const MESSAGES: Record<string, string> = {
  TELEPHONY_PROVIDER_INVALID: "Choose Plivo or Custom (HTTP) connector before turning the phone system on.",
  TELEPHONY_URL_HTTPS_REQUIRED: "Web addresses must start with https://.",
  TELEPHONY_URL_UNSAFE: "That web address points to a private or internal network, which isn't allowed.",
  TELEPHONY_TEMPLATE_INVALID_JSON: "The request body isn't valid JSON. Check quotes and commas; tokens can stay as they are.",
  TELEPHONY_TEMPLATE_INVALID_FIELDS: "Form and query fields must be a JSON object of names and values, or name=value pairs joined with &.",
  TELEPHONY_GET_NEEDS_QUERY: "A GET request sends its fields in the web address. Set Request type to Query, or use POST.",
  TELEPHONY_HEADER_NAME_INVALID: "A header name can use letters, digits and - only.",
  TELEPHONY_MAPPING_USER_UNKNOWN: "An agent row names a user who isn't in this workspace. Remove the row or pick a user.",
  TELEPHONY_TEAM_UNKNOWN: "A team row names a team that no longer exists.",
  TELEPHONY_TEAM_NUMBER_DUPLICATE: "Each team needs its own numbers; the same number is on two teams.",
  TELEPHONY_PANEL_SIZE_INVALID: "Panel width and height must be whole pixels from 240 to 1600.",
  TELEPHONY_CUSTOM_URL_MISSING: "Enter the click-to-call URL before turning the custom connector on.",
  PLIVO_CREDENTIALS_MISSING: "Enter the Plivo Auth ID and Auth Token before turning Plivo on.",
  PLIVO_CALLER_ID_MISSING: "Enter your Plivo number (outbound caller ID or inbound number) before turning Plivo on.",
  PLIVO_DEFAULT_AGENT_MISSING: "Enter the default agent phone before turning Plivo on.",
  PLIVO_AGENT_NUMBER_CANNOT_BE_PLIVO_NUMBER: "The default agent phone must be a different number from your Plivo number, or calls would loop.",
  PLIVO_PHONE_INVALID: "A phone number isn't valid. Use a 10-digit Indian number or the full number with its country code, such as +919876543210.",
  PLIVO_COUNTRY_CODE_INVALID: "The default country code must be 1 to 3 digits, such as 91.",
  PLIVO_RING_TIMEOUT_INVALID: "Ring time must be a whole number of seconds from 10 to 120.",
  ...TELEPHONY_KEPT_SECRET_MESSAGES,
};

export function telephonySettingErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message.startsWith("TELEPHONY_PHONE_INVALID:")) {
    return `${message.slice("TELEPHONY_PHONE_INVALID:".length)} isn't a valid phone number. Use a 10-digit number or the full number with its country code.`;
  }
  return MESSAGES[message] ?? (/^[A-Z_]+$/.test(message) ? "These settings can't be saved yet. Check the fields." : message || "These settings can't be saved yet.");
}
