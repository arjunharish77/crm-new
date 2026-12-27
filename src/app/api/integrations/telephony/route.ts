import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getTelephonySettingsForTenant, saveTelephonySettingsForTenant } from "@/lib/server/crm";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { plivoCallbackUrl } from "@/lib/server/plivo";
import { hasTelephonyAdminAccess, TELEPHONY_KEPT_SECRET_MESSAGES, telephonyConfigForBrowser } from "@/lib/server/telephony-secret-view";
import { maskedTelephonyUrls } from "@/lib/server/telephony-call-update-token";

// Gated to admins (hasTelephonyAdminAccess). Since G5 Q4 the answer carries no secret at all:
// header values come back as the kept marker, the signing secret as { configured, lastChangedAt }
// (it is shown once by rotate, then only by the audited reveal route), the API key and Plivo
// token as "has" flags.

function publicTelephonySettings(settings: any, tenantId: string | null) {
  const { plivoAuthTokenEncrypted, plivoAuthToken, ...config } = settings?.config ?? {};
  let plivoCallbackUrls: { answer: string; hangup: string } | null = null;
  let plivoCallbackError: string | null = null;
  // These two go on the Plivo Application (inbound calls). Outbound calls send their own URLs.
  if (tenantId) {
    try {
      plivoCallbackUrls = {
        answer: plivoCallbackUrl(tenantId, "answer"),
        hangup: plivoCallbackUrl(tenantId, "event", { source: "hangup" }),
      };
    } catch (error) {
      // The address comes from APP_DOMAIN on the server (docs/ops/OPERATIONS.md).
      const code = error instanceof Error ? error.message : "";
      plivoCallbackError = code === "PUBLIC_APP_URL_MISSING"
        ? "Your CRM's web address isn't set up, so Plivo can't reach it. Ask the people who run your CRM to set it."
        : code === "PUBLIC_APP_URL_HTTPS_REQUIRED"
          ? "Your CRM's web address must start with https:// before Plivo can use it. Ask the people who run your CRM to change it."
          : "Your CRM's web address isn't valid, so Plivo can't reach it. Ask the people who run your CRM to check it.";
    }
  }
  const { webhookToken, ...rest } = settings ?? {};
  // Review fix 7: the call-update and routing URLs carry their token masked; the audited reveal
  // (call-update-token/reveal) or "Get a new URL" shows the real ones.
  return { ...rest, ...maskedTelephonyUrls({ id: settings?.id, webhookToken }), config: { ...telephonyConfigForBrowser(config), hasPlivoAuthToken: !!plivoAuthTokenEncrypted }, plivoCallbackUrls, plivoCallbackError };
}

const TELEPHONY_SETTING_ERRORS: Record<string, string> = {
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
  ...TELEPHONY_KEPT_SECRET_MESSAGES,
};

const PLIVO_SETTING_ERRORS: Record<string, string> = {
  PLIVO_CREDENTIALS_MISSING: "Enter the Plivo Auth ID and Auth Token before turning Plivo on.",
  PLIVO_CALLER_ID_MISSING: "Enter your Plivo number (outbound caller ID or inbound number) before turning Plivo on.",
  PLIVO_DEFAULT_AGENT_MISSING: "Enter the default agent phone before turning Plivo on.",
  PLIVO_AGENT_NUMBER_CANNOT_BE_PLIVO_NUMBER: "The default agent phone must be a different number from your Plivo number, or calls would loop.",
  PLIVO_PHONE_INVALID: "A phone number isn't valid. Use a 10-digit Indian number or the full number with its country code, such as +919876543210.",
  PLIVO_COUNTRY_CODE_INVALID: "The default country code must be 1 to 3 digits, such as 91.",
  PLIVO_RING_TIMEOUT_INVALID: "Ring time must be a whole number of seconds from 10 to 120.",
};

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasTelephonyAdminAccess(user)) return forbidden("You don't have permission to view telephony settings");
    const settings = await getTelephonySettingsForTenant(user);
    return NextResponse.json(publicTelephonySettings(settings, user.tenantId), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch telephony settings", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasTelephonyAdminAccess(user)) return forbidden("You don't have permission to manage telephony settings");
    const body = await request.json().catch(() => ({}));
    const settings = await saveTelephonySettingsForTenant(user, body ?? {});
    return NextResponse.json(publicTelephonySettings(settings, user.tenantId), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message.startsWith("PLIVO_")) return userMessage(PLIVO_SETTING_ERRORS[error.message] ?? error.message);
    if (error instanceof Error && error.message.startsWith("TELEPHONY_PHONE_INVALID:")) {
      return userMessage(`${error.message.slice("TELEPHONY_PHONE_INVALID:".length)} isn't a valid phone number. Use a 10-digit number or the full number with its country code.`);
    }
    if (error instanceof Error && TELEPHONY_SETTING_ERRORS[error.message]) return userMessage(TELEPHONY_SETTING_ERRORS[error.message]);
    return serverError("Failed to save telephony settings", error);
  }
}
