import { AdminChangeRefusedError } from "@/lib/server/admin-guard";
import { NextResponse } from "next/server";
import { PhoneValidationError } from "@/lib/phone";
import { FormValidationError } from "@/lib/forms/form-schema";
import { FieldRuleError, FieldRuleSettingsError } from "@/lib/field-rules";
import { randomBytes } from "crypto";
import { getTenantContext } from "@/lib/db/tenant-context";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { reportError } from "@/lib/server/error-reporting";
import { RateLimitExceededError } from "@/lib/server/rate-limit";
import { AccessDeniedError, ModuleAccessError } from "@/lib/server/module-access-error";
import { NetworkNotAllowedError } from "@/lib/server/network-not-allowed-error";
import { PASSWORD_CHANGE_REQUIRED, PASSWORD_CHANGE_REQUIRED_MESSAGE, PasswordChangeRequiredError } from "@/lib/server/password-change-required";
import { TaskLinkNotAllowedError } from "@/lib/server/task-link-error";
import { UnsupportedFilterError } from "@/lib/query-filters";
import { DesignProblemError } from "@/lib/server/designed-reports/problem";
import { ReportTooLargeError } from "@/lib/server/report-too-large";
import { UserError } from "@/lib/user-error";
import { isTooLongForLead, TOO_LONG_FOR_LEAD } from "@/lib/record-input";

export function unauthorized(message = "Unauthorized") {
  return NextResponse.json({ message }, { status: 401 });
}

export function badRequest(message = "Bad request") {
  return NextResponse.json({ message }, { status: 400 });
}

export function forbidden(message = "Forbidden") {
  return NextResponse.json({ message }, { status: 403 });
}

// WP08 (F13): a retried request reusing an Idempotency-Key with a different body hash than the
// original -- distinct from a normal validation failure, so callers can tell "you changed the
// payload under a key you already used" apart from "this request itself is malformed".
export function notFound(message = "Not found") {
  return NextResponse.json({ message }, { status: 404 });
}

export function conflict(message = "Conflict") {
  return NextResponse.json({ message }, { status: 409 });
}

// A refusal whose message is written for the end user (e.g. "Payouts requires Partners. Enable
// Partners first."). The stable code tells apiFetch to show `message` verbatim instead of its
// generic per-status text.
export function moduleDependencyConflict(message: string, status = 409) {
  return NextResponse.json({ code: "MODULE_DEPENDENCY", message }, { status });
}

// Any refusal written for the person using the app (e.g. "System activity types can't be picked
// by hand"): apiFetch shows `message` as it is (code USER_MESSAGE) instead of its generic text.
export function userMessage(message: string, status = 400) {
  return NextResponse.json({ code: "USER_MESSAGE", message }, { status });
}

// The view or list a journey, call campaign or send goes to can't be used (campaign-audience-access.ts).
const AUDIENCE_REFUSED: Record<string, string> = {
  AUDIENCE_OPPORTUNITIES_NOT_OPEN: "Your role doesn't include opportunities, so you can't send to them. Choose another audience.",
  AUDIENCE_VIEW_NOT_FOUND: "This audience's view was deleted or archived. Choose another audience.",
  AUDIENCE_VIEW_NOT_OPEN: "You can't open the view chosen as the audience. Choose another audience.",
  AUDIENCE_LIST_NOT_FOUND: "The list chosen as the audience was deleted. Choose another audience.",
  AUDIENCE_LIST_NOT_OPEN: "You can't open the list chosen as the audience. Choose another audience.",
};

export function tooManyRequests(message = "Too many requests", retryAfterSeconds?: number) {
  const headers = retryAfterSeconds !== undefined ? { "Retry-After": String(retryAfterSeconds) } : undefined;
  return NextResponse.json({ message }, { status: 429, headers });
}

export function requestTimeout(message = "The request took too long and was cancelled") {
  return NextResponse.json({ message }, { status: 504 });
}

// "Safe content-disposition names" (gap checklist item). A `Content-Disposition` filename
// built from a DB-stored value (a FileObject's originalFilename, an export's stored name) with
// only `.replace(/"/g, "")` stops the obvious quote-breakout but not a CRLF sequence, which in
// an unpatched/older HTTP stack could be used for response-header injection. Whitelisting to a
// safe character set (matching the pattern the Payouts statement/invoice download routes
// already established) closes that off entirely rather than trying to enumerate what's unsafe.
export function safeContentDispositionFilename(filename: string, fallback = "download") {
  const sanitized = String(filename || "").replace(/[\r\n]/g, "").replace(/[^a-zA-Z0-9._ -]/g, "_").trim();
  return sanitized || fallback;
}

const API_KEY_AUTH_ERROR_MESSAGES: Record<string, string> = {
  MISSING_CREDENTIALS: "Missing API key credentials",
  API_KEY_NOT_FOUND: "Invalid API key",
  API_KEY_OWNER_UNAVAILABLE: "The API key creator is unavailable in this workspace. Create a new key using an active workspace administrator.",
  API_KEY_REVOKED: "This API key has been revoked",
  API_KEY_EXPIRED: "This API key has expired",
  FEATURE_DISABLED: "API Access is not enabled for this workspace",
  WORKSPACE_SUSPENDED: "This workspace is suspended",
  INVALID_SECRET: "Invalid API key credentials",
  STALE_TIMESTAMP: "Request timestamp is missing or outside the allowed window",
  INVALID_SIGNATURE: "Invalid request signature",
  IP_NOT_ALLOWED: "This request's IP address is not on the API key's allowlist",
  RATE_LIMITED: "Rate limit exceeded for this API key",
};

// Shared HTTP mapping for ApiKeyAuthenticationError, reused by every /api/v1/** route so
// each one gets the exact same status/message per failure reason instead of re-deriving it.
export function apiKeyAuthErrorResponse(reason: string) {
  const message = API_KEY_AUTH_ERROR_MESSAGES[reason] ?? "API key authentication failed";
  if (reason === "RATE_LIMITED") return tooManyRequests(message, 60);
  if (reason === "IP_NOT_ALLOWED" || reason === "API_KEY_REVOKED" || reason === "API_KEY_OWNER_UNAVAILABLE" || reason === "FEATURE_DISABLED" || reason === "WORKSPACE_SUSPENDED") return forbidden(message);
  return unauthorized(message);
}

const MARKETPLACE_ERROR_MESSAGES: Record<string, string> = {
  APP_NAME_REQUIRED: "A name is required",
  DUPLICATE_APP_NAME: "An app with this name already exists",
  MARKETPLACE_APP_NOT_FOUND: "App not found",
  APP_NOT_INSTALLED: "This app is not installed for this workspace",
  APP_INSTALL_NOT_PENDING: "This install request is no longer pending",
  APP_INSTALL_NOT_INSTALLED: "This app is not currently installed",
  APP_INSTALL_NOT_SUSPENDED: "This app is not currently suspended",
  APP_INSTALL_NOT_ACTIVE: "This app has no active install to remove",
  APP_SECRET_NOT_FOUND: "App credentials not found",
  INVALID_DAILY_LIMIT: "Daily delivery limit must be a positive number",
  INVALID_RATE_LIMIT: "Rate limit must be a positive number",
  NO_PENDING_PERMISSION_CHANGE: "There is no pending permission change for this app",
  APP_ALREADY_PUBLISHED_OR_PENDING: "This app is already published or awaiting review",
  MARKETPLACE_APP_NOT_PUBLISHED: "This app is not published",
  CANNOT_INSTALL_OWN_APP: "You already own this app",
  APP_VERSION_PENDING_REVIEW: "This app has a newer version awaiting platform review",
  APP_ALREADY_INSTALLED: "This app is already installed for your workspace",
  APP_VERSION_NOT_PENDING: "This version is no longer pending review",
  INVALID_TRUST_LEVEL: "Invalid trust level",
  APP_BLOCKED_FOR_TENANT: "This app is not available for your workspace",
  APP_TENANT_BLOCK_NOT_FOUND: "This tenant is not blocked from this app",
  INSTALL_NOT_FOUND: "App install not found",
  OWNER_USER_ID_REQUIRED_FOR_OWN_OR_TEAM_SCOPE: "An owning user must be selected for OWN or TEAM record scope",
  OWNER_USER_NOT_FOUND_IN_TENANT: "The selected owning user was not found in this workspace",
  APP_INSTALL_NOT_FOUND: "App install not found",
  SYNC_CONFIG_NOT_FOUND: "Sync settings not found",
  SYNC_SENDS_NOTHING: "This app only writes to the CRM, so nothing is sent to it. Change the sync direction first.",
  INVALID_SYNC_DIRECTION: "Invalid sync direction",
  INVALID_CONFLICT_RESOLUTION: "Invalid conflict resolution strategy",
  INVALID_ENABLED_MODULE: "Invalid module in enabledModules",
  INVALID_MODULE: "Invalid module",
  APP_FIELD_REQUIRED: "Each field mapping needs an app-side field name",
  APP_INCOMPATIBLE: "This app is not compatible with this workspace's current contract version, or has an unmet dependency -- check its compatibility details before approving",
  APP_INSTALL_NOT_REVIEWED: "This install must be reviewed before it can be approved",
  NO_PENDING_PLATFORM_PERMISSION_CHANGE: "There is no pending write-permission change awaiting platform-admin review for this app",
  MARKETPLACE_APP_VERSION_NOT_FOUND: "That version doesn't exist or isn't an approved version to roll back to",
};

// Shared HTTP mapping reused by every /api/marketplace/** route (12 of them) so each one maps
// the same error codes to the same status/message instead of re-deriving it per file.
export function marketplaceErrorResponse(error: unknown, fallbackMessage: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return badRequest("Marketplace is not enabled for this workspace");
  // INVALID_CRM_FIELD:<field> carries the offending field name as a dynamic suffix -- matched
  // by prefix rather than exact lookup, unlike every other marketplace error code.
  if (error instanceof Error && error.message.startsWith("INVALID_CRM_FIELD:")) {
    return badRequest(`"${error.message.split(":")[1]}" is not a mappable field for this module`);
  }
  if (error instanceof Error && MARKETPLACE_ERROR_MESSAGES[error.message]) return badRequest(MARKETPLACE_ERROR_MESSAGES[error.message]);
  return serverError(fallbackMessage, error);
}

const MARKETPLACE_APP_AUTH_ERROR_MESSAGES: Record<string, string> = {
  MISSING_CREDENTIALS: "Missing app credentials",
  APP_NOT_FOUND: "Invalid app credentials",
  APP_SUSPENDED: "This app has been suspended",
  APP_NOT_INSTALLED: "This app is not installed for this workspace",
  INVALID_SECRET: "Invalid app credentials",
  RATE_LIMITED: "Rate limit exceeded for this app",
  MODULE_DISABLED: "Marketplace is not enabled for this workspace",
  WORKSPACE_SUSPENDED: "This workspace is suspended",
};

// Shared HTTP mapping for MarketplaceAppAuthenticationError, mirroring apiKeyAuthErrorResponse
// above for the separate /api/v1/apps/** credential system.
export function marketplaceAppAuthErrorResponse(reason: string) {
  const message = MARKETPLACE_APP_AUTH_ERROR_MESSAGES[reason] ?? "App authentication failed";
  if (reason === "RATE_LIMITED") return tooManyRequests(message, 60);
  if (reason === "APP_SUSPENDED" || reason === "APP_NOT_INSTALLED" || reason === "MODULE_DISABLED" || reason === "WORKSPACE_SUSPENDED") return forbidden(message);
  return unauthorized(message);
}

function getErrorDetail(error: unknown) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: process.env.NODE_ENV === "development" ? error.stack : undefined,
    };
  }

  if (typeof error === "string") {
    return { message: error };
  }

  if (error && typeof error === "object") {
    return error;
  }

  return { message: "Unknown error" };
}

// Display names for module-disabled responses (mirrors the PlatformModule catalog seed in
// migrations/0037_module_entitlements.sql).
const FEATURE_FLAG_MODULES: Record<string, string> = {
  opportunityEnabled: "OPPORTUNITIES", automationEnabled: "AUTOMATIONS", formBuilderEnabled: "FORMS",
  advancedReporting: "REPORTS", payoutsEnabled: "PAYOUTS", gamificationEnabled: "GAMIFICATION",
};
const MODULE_DISPLAY_NAMES: Record<string, string> = {
  OPPORTUNITIES: "Opportunities", FORMS: "Forms", AUTOMATIONS: "Automations", REPORTS: "Reports",
  MARKETING: "Marketing Communications", JOURNEY_ORCHESTRATION: "Journey Orchestration",
  PREDICTIVE_SCORING: "Predictive Scoring", NEXT_BEST_ACTION: "Next-Best Action", AI_COPILOT: "AI Copilot",
  DISTRIBUTION: "Lead distribution", PARTNERS: "Partners", PAYOUTS: "Payouts", GAMIFICATION: "Gamification",
  PRODUCT_CATALOG: "Product Catalog", COUNSELING: "Learning and Counseling Operations", TELEPHONY: "Telephony",
  SERVICE_DESK: "Service Desk", QUALITY_MANAGEMENT: "Quality Management", DATA_PLATFORM: "Data Platform",
  MARKETPLACE: "Marketplace", DEVOPS_OPS: "DevOps & Ops", MCP: "AI apps and agents", INTERNAL_TICKETS: "Internal Tickets", PORTALS: "Portals",
};

const DISPOSITION_SETTING_MESSAGES: Record<string, string> = {
  DISPOSITION_LEAD_STATUS_UNKNOWN: "That lead status doesn't exist any more. Pick another.",
  DISPOSITION_STAGE_UNKNOWN: "That stage doesn't belong to the opportunity type. Pick another.",
  DISPOSITION_RULES_INVALID: "The outcome's field or mapping settings couldn't be read. Try again.",
  DISPOSITION_FIELD_TYPE_INVALID: "Choose a field type.",
  DISPOSITION_FIELD_OPTIONS_REQUIRED: "Add at least one option for a dropdown or multi-select field.",
  DISPOSITION_FIELD_TARGET_INVALID: "That lead or opportunity field can't be written to. Pick another.",
  DISPOSITION_FIELD_NOT_FOUND: "That field doesn't exist any more.",
};

export function serverError(message = "Internal server error", error?: unknown) {
  // What somebody typed or chose can't be used: the sentence and the code are written where the rule is (lib/user-error.ts).
  if (error instanceof UserError) return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: error.message, ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}) }, { status: error.status });
  if (error instanceof PhoneValidationError) return userMessage(error.message, 400);
  // Answers that break the published form's rules; the renderer shows each message beside its question.
  if (error instanceof FormValidationError) return NextResponse.json({ code: "USER_MESSAGE", message: "Some answers need fixing.", fieldErrors: error.fieldErrors }, { status: 400 });
  // A custom field value that breaks the workspace's rule for that field, or doesn't belong to its
  // parent dropdown's value (lib/field-rules.ts): the message per field, for the form to show beside it.
  if (error instanceof FieldRuleError) return NextResponse.json({ code: "USER_MESSAGE", message: error.message, fieldErrors: error.fieldErrors }, { status: 400 });
  // The design of a saved report, with everything that is wrong with it (designed-reports/check.ts).
  if (error instanceof DesignProblemError) return userMessage(error.message, 400);
  // An admin's rule or dependency settings that can't be saved.
  if (error instanceof FieldRuleSettingsError) return userMessage(error.message, 400);
  // The single choke point that makes the general per-user/per-tenant rate limit (rate-
  // limit.ts's assertGeneralRateLimit, thrown from requireCurrentUser) produce a real 429 +
  // Retry-After across every one of this app's route handlers -- nearly all of them already
  // call serverError(...) as their final catch-all, so this one check covers them without each
  // needing its own `error.message === "RATE_LIMITED"` branch added individually.
  if (error instanceof RateLimitExceededError) return tooManyRequests("Too many requests -- please slow down.", error.retryAfterSeconds);
  // Role module permissions (thrown from requireCurrentUser): a 403 naming the module.
  if (error instanceof ModuleAccessError) return forbidden(error.userMessage);
  // A role check refused the caller (auth.ts) in a route that doesn't answer it itself: a refusal, not a fault.
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  // Call outcome settings (dispositions.ts, 16 Dec 2026).
  if (error instanceof Error && error.message in DISPOSITION_SETTING_MESSAGES) return NextResponse.json({ code: "USER_MESSAGE", message: DISPOSITION_SETTING_MESSAGES[error.message] }, { status: error.message === "DISPOSITION_FIELD_NOT_FOUND" ? 404 : 400 });
  // Permission template actions, owner changes, notes on a view-only record (template-access.ts).
  if (error instanceof AccessDeniedError) return forbidden(error.userMessage);
  // A task linked to a record or person the caller can't use (task-links.ts).
  if (error instanceof TaskLinkNotAllowedError) return userMessage(error.userMessage, 400);
  // The last admin, your own account, a role in use (admin-guard.ts).
  if (error instanceof AdminChangeRefusedError) return userMessage(error.message, 409);
  // A report over more records than the server may hold at once (report-too-large.ts).
  if (error instanceof ReportTooLargeError) return userMessage(error.message, 422);
  // WP-10: an administrator-set temporary password must be replaced first (thrown from
  // requireCurrentUser; password-change-required.ts). lib/api.ts sends the browser to /change-password.
  if (error instanceof PasswordChangeRequiredError) return NextResponse.json({ code: PASSWORD_CHANGE_REQUIRED, message: PASSWORD_CHANGE_REQUIRED_MESSAGE }, { status: 403 });
  // The workspace only allows approved networks (thrown from requireCurrentUser). 401 so the
  // browser goes to the sign-in page; X-Auth-Reason lets it say why there (lib/api.ts).
  if (error instanceof NetworkNotAllowedError) {
    return NextResponse.json({ code: "USER_MESSAGE", message: error.userMessage }, { status: 401, headers: { "X-Auth-Reason": "network" } });
  }
  if (error instanceof Error && error.message === "MODULE_NOT_AVAILABLE") return NextResponse.json({ message: "This module isn't built yet, so it can't be switched on." }, { status: 400 });
  // Campaigns: content is locked once a campaign has started.
  // B16: campaign/queue references that are not this workspace's (or not on the message's channel).
  if (error instanceof Error && error.message === "MARKETING_CAMPAIGN_NOT_FOUND") return NextResponse.json({ message: "Campaign not found", code: error.message }, { status: 404 });
  if (error instanceof Error && error.message === "SENDER_IDENTITY_NOT_FOUND") return NextResponse.json({ message: "Choose a sender from this workspace for this channel", code: error.message }, { status: 400 });
  if (error instanceof Error && error.message === "COMMUNICATION_PROVIDER_NOT_FOUND") return NextResponse.json({ message: "Choose a provider from this workspace for this channel", code: error.message }, { status: 400 });
  if (error instanceof Error && error.message === "COMMUNICATION_TEMPLATE_NOT_FOUND") return NextResponse.json({ message: "Choose a template from this workspace for this channel", code: error.message }, { status: 400 });
  // P2 WP-N (Q14): the workspace's legacy email connector is retired (on SES, rollback window over).
  if (error instanceof Error && error.message === "LEGACY_EMAIL_CONNECTOR_BLOCKED") return NextResponse.json({ message: "This workspace's own email connector is retired: email now goes through Unnatify email. It can't be switched on again for new email. WhatsApp and SMS connectors are not affected.", code: error.message }, { status: 409 });
  // P2 WP-N: a legacy send routed to the Communications intent path and refused there (stable WP-J code).
  if (error instanceof Error && error.name === "SendIntentError" && typeof (error as { status?: unknown }).status === "number") {
    return NextResponse.json({ message: "This email can't be sent through Unnatify email right now.", code: error.message }, { status: (error as unknown as { status: number }).status });
  }
  if (error instanceof Error && error.message === "TEMPLATE_REQUIRES_COMMUNICATIONS_PATH") return NextResponse.json({ message: "This template uses personalised or designed content; send it from Communications, not the legacy composer", code: error.message }, { status: 409 });
  if (error instanceof Error && error.message === "CAMPAIGN_LOCKED") return NextResponse.json({ message: "This campaign has started, so what it sends can't change. Create a new campaign to send something different." }, { status: 409 });
  // Custom fields exist for leads, opportunities and activities only.
  if (error instanceof Error && error.message.startsWith("Unsupported object type:")) return NextResponse.json({ message: `${error.message}. Custom fields exist for leads, opportunities and activities.` }, { status: 400 });
  // Forms and automations: archive, restore and delete for good are the creator's or an admin's.
  if (error instanceof Error && error.message === "ITEM_OWNER_OR_ADMIN") return NextResponse.json({ message: "Only the person who created it, or an admin, can archive, restore or delete it." }, { status: 403 });
  // Forms: a redirect must be an https:// address.
  if (error instanceof Error && error.message === "FORM_REDIRECT_URL_INVALID") return NextResponse.json({ message: "The redirect address must be a full https:// address." }, { status: 400 });
  // Forms: every create/change is admin-only.
  if (error instanceof Error && error.message.startsWith("FORM_PATTERN_INVALID:")) {
    return userMessage((error as any).userMessage ?? "A question's pattern can't be used. Change it, then save again.", 400);
  }
  // Forms: a lead-status question offering a status this workspace doesn't have.
  if (error instanceof Error && error.message.startsWith("FORM_STATUS_OPTION_UNKNOWN:")) {
    return userMessage(`The status question offers "${error.message.slice("FORM_STATUS_OPTION_UNKNOWN:".length)}", which isn't one of this workspace's lead statuses. Choose "Use the current statuses" on that question, then publish again.`, 400);
  }
  if (error instanceof Error && error.message === "FORM_ADMIN_ONLY") return NextResponse.json({ message: "Only a workspace admin can create or change forms." }, { status: 403 });
  // Suspending a workspace needs a reason (Section 8 #12).
  if (error instanceof Error && error.message === "SUSPEND_REASON_REQUIRED") return NextResponse.json({ message: "Give a reason for suspending this workspace." }, { status: 400 });
  // A password that doesn't meet the workspace policy (the message lists what's missing).
  if (error instanceof Error && error.message === "PASSWORD_POLICY") return NextResponse.json({ message: (error as any).userMessage ?? "The password doesn't meet the workspace's password rules." }, { status: 400 });
  // Report drafts (decision 29).
  if (error instanceof Error && error.message === "CUSTOM_REPORT_NOTHING_TO_PUBLISH") return NextResponse.json({ message: "There are no unpublished changes to publish." }, { status: 400 });
  if (error instanceof Error && error.message === "CUSTOM_REPORT_NO_COLUMNS") return NextResponse.json({ message: "Add at least one column before publishing." }, { status: 400 });
  if (error instanceof Error && error.message === "CUSTOM_REPORT_NOT_PUBLISHED") return NextResponse.json({ message: "This report hasn't been published yet. Publish it first." }, { status: 400 });
  // Archive model (archive-items.ts), shared by every archivable configuration item.
  if (error instanceof Error && error.message === "ARCHIVE_ITEM_NOT_FOUND") return NextResponse.json({ message: "Not found. It may already be archived or restored." }, { status: 404 });
  if (error instanceof Error && error.message === "ARCHIVE_ITEM_NOT_ARCHIVED") return NextResponse.json({ message: "Only an archived item can be deleted for good. Archive it first." }, { status: 400 });
  if (error instanceof Error && error.message === "ARCHIVE_ITEM_IN_USE") {
    return NextResponse.json({ message: "Past payouts or points refer to this rule, so it stays archived instead of being deleted for good." }, { status: 409 });
  }
  // A send or enrolment whose Smart View audience can't be worked out exactly.
  if (error instanceof Error && Object.hasOwn(AUDIENCE_REFUSED, error.message)) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.message, message: AUDIENCE_REFUSED[error.message] }, { status: 400 });
  }
  if (error instanceof Error && error.message === "AUDIENCE_FILTER_UNSUPPORTED") {
    return NextResponse.json({ message: `This audience's view uses a filter (${(error as any).field ?? "unknown"}) that can't be applied to a send. Edit the view or choose another audience.`, code: "USER_MESSAGE", errorCode: error.message }, { status: 400 });
  }
  // A strict filter (Smart Views) the server can't apply: say which, never widen the result.
  if (error instanceof UnsupportedFilterError) {
    return NextResponse.json({ message: `This filter can't be applied on the server: ${error.field} (${error.operator.replace(/_/g, " ")})`, code: "FILTER_UNSUPPORTED", field: error.field, operator: error.operator }, { status: 400 });
  }

  // Same centralized-choke-point pattern as RateLimitExceededError above: assertNotImpersonating
  // (sessions.ts) throws a plain Error with this prefix from several sensitive-action call
  // sites (API key rotation, payout transitions, privacy deletes), and this one check maps all
  // of them to a real 403 without each route needing its own branch.
  if (error instanceof Error && error.message.startsWith("IMPERSONATION_BLOCKED:")) {
    const action = error.message.split(":")[1]?.replace(/_/g, " ") ?? "this action";
    return forbidden(`This action (${action}) isn't available while impersonating another user.`);
  }
  if (error instanceof Error && error.message === "IMPERSONATION_TARGET_INACTIVE") return badRequest("That user isn't active, so they can't be impersonated.");
  if (error instanceof Error && error.message === "IMPERSONATION_TARGET_PRIVILEGED") return forbidden("Platform admins can't be impersonated.");

  if (error instanceof Error && error.message === "IDEMPOTENCY_KEY_CONFLICT") return conflict("This Idempotency-Key was already used with a different request body");
  if (error instanceof Error && error.message === "INVALID_OPPORTUNITY_REFERENCE") return badRequest("Choose an accessible Lead and a valid Opportunity type and stage from this workspace");
  // Same choke-point pattern for tenant module entitlements: assertModuleEnabled throws
  // "MODULE_DISABLED:<KEY>". Routes with their own branch for this keep their wording; every
  // other route (e.g. the whole Telephony family) gets an accurate 403 naming the module,
  // instead of a misleading 500.
  // Usage limits (Module 21): UsageLimitError carries a user-facing explanation.
  if (error instanceof Error && error.message.startsWith("USAGE_LIMIT_REACHED:")) {
    const explanation = (error as Error & { explanation?: string }).explanation ?? "This workspace has reached a usage limit.";
    return NextResponse.json({ code: "USAGE_LIMIT_REACHED", metric: error.message.slice("USAGE_LIMIT_REACHED:".length), message: explanation }, { status: 409 });
  }
  // assertFeatureEnabled throws "FEATURE_DISABLED:<flag>" for the six modules that still have a
  // legacy feature flag (the check already includes the module status): same 403 shape.
  if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED:")) {
    const flag = error.message.slice("FEATURE_DISABLED:".length);
    const key = FEATURE_FLAG_MODULES[flag];
    return NextResponse.json({ code: "MODULE_DISABLED", module: key ?? flag, message: `${(key && MODULE_DISPLAY_NAMES[key]) ?? flag} is not enabled for this workspace` }, { status: 403 });
  }
  if (error instanceof Error && error.message.startsWith("MODULE_DISABLED:")) {
    const key = error.message.slice("MODULE_DISABLED:".length);
    return NextResponse.json({ code: "MODULE_DISABLED", module: key, message: `${MODULE_DISPLAY_NAMES[key] ?? key} is not enabled for this workspace` }, { status: 403 });
  }
  if (error instanceof Error && error.message.startsWith("DUPLICATE_RULE_BLOCK: ")) {
    return NextResponse.json({ code: "DUPLICATE_RULE_BLOCK", message: `Duplicate blocked by rule: ${error.message.slice("DUPLICATE_RULE_BLOCK: ".length)}` }, { status: 409 });
  }

  if (error instanceof Error && error.message === "CAMPAIGN_BODY_OR_TEMPLATE_REQUIRED") return userMessage("Write a message or choose a template.", 400);
  // A record that was deleted meanwhile, or belongs to another workspace (every repository throws
  // <WHAT>_NOT_FOUND): an answer in words, not a fault of ours. Kept in the log, not sent to Sentry.
  if (error instanceof Error && /^[A-Z][A-Z0-9_]*_NOT_FOUND$/.test(error.message)) {
    logEvent("warn", message, { error: error.message });
    return NextResponse.json({ code: "USER_MESSAGE", message: "This no longer exists, or you don't have access to it." }, { status: 404 });
  }
  // The same, found out by the database: a new row pointing at a record that isn't there.
  if ((error as { code?: unknown } | null | undefined)?.code === "23503" && error instanceof Error && error.message.startsWith("insert or update on table")) {
    logEvent("warn", message, { error: error.message });
    return userMessage("Something this refers to no longer exists. Refresh the page and try again.", 400);
  }

  // Something far longer than a lead may hold (INT-14, migration 0238).
  if (isTooLongForLead(error)) {
    logEvent("warn", message, { error: "Lead_lengths_check" });
    return userMessage(TOO_LONG_FOR_LEAD, 400);
  }

  // And a delete the database refuses because other rows still point at it (23001: the same on PostgreSQL 18).
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if ((code === "23503" || code === "23001") && error instanceof Error && error.message.startsWith("update or delete on table")) {
    logEvent("warn", message, { error: error.message });
    return userMessage("Other records in the CRM still use this, so it can't be deleted.", 409);
  }

  // Round-2 plan O5: a structured log line (with the request id the user can quote as the
  // reference) and, when configured, a Sentry report.
  // Routes without a request id in context get a short generated one, so every 500 has a
  // reference that matches a log line.
  const reference = getTenantContext()?.requestId ?? `ref-${randomBytes(4).toString("hex")}`;
  logEvent("error", message, { reference, error: errorDetail(error) });
  reportError(error ?? new Error(message), { route: message, reference });

  const body =
    process.env.NODE_ENV === "development" && error !== undefined
      ? { message, error: getErrorDetail(error), reference }
      : { message, reference };

  return NextResponse.json(body, { status: 500 });
}
