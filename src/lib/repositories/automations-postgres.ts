import { notFirstCaptureSql } from "@/lib/capture/rules";
import { backgroundStep } from "@/lib/server/background-step";
import { createObjectDefinition } from "@/lib/repositories/object-definitions";
import { redactForLog } from "@/lib/log-redaction";
import { formatPhone, formatPhonePayload, isPhoneFormat } from "@/lib/phone";
import { recordPhoneTokens } from "@/lib/server/phone-tokens";
import { mergedTokenFields } from "@/lib/server/merged-fields";
import { renderTokens } from "@/lib/phone-token-names";
import { createHash, randomUUID } from "crypto";
import { isOnOpportunityTrigger, needsPublishingAgain, PUBLISHED_FOR_OPPORTUNITY, TRIGGERS_NOTHING_STARTS } from "@/components/automations/trigger-types";
import { aiMarkFor, aiMarkNote, aiMarkOf, type AiMark } from "@/lib/automation-ai-mark";
import { splitTestIndex, splitTestKey, splitTestRoll } from "@/lib/automation-split-test";
import {
  WAIT_FOR_ENGAGEMENT_NODE,
  fallbackDelayMinutes,
  routedSendIdempotencyKey,
  sendStepTemplateId,
  templateStepProblem,
  waitBranchEdges,
  waitOutcome,
  waitStepConfig,
  type TemplateStepProblem,
  type WaitState,
} from "@/lib/automation-engagement";
import { WHATSAPP_STEP } from "@/lib/whatsapp/automation-step";
import { webhookDeliveryMode, webhookMethod, webhookStepProblem, type WebhookStepProblem } from "@/lib/automation-webhook-step";
import { assertSafeOutboundUrl } from "@/lib/server/outbound-request-guard";
import { automationWebhookRequest, callAutomationWebhook } from "@/lib/server/automation-webhook";
import { getTenantPhoneCountry, tenantPhoneColumns } from "@/lib/server/phone";
import { execute, query, queryOne, jsonbParam, queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { logEvent } from "@/lib/server/logger";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { bestEffort } from "@/lib/db/transaction-safety";
import { conditionTimeZone, formatTenantDate, formatTenantDateTime, getTenantTimeZone, isBeforeOrAfter, isOnDay, isValidTimeZone, isWallClockText, normalizeTenantTimeZone, parseInWorkspaceZone } from "@/lib/server/date-format";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { checkRateLimit, checkRateLimitWithAlert } from "@/lib/server/rate-limit";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { assertWorkflowLeadStatusesKnown } from "@/lib/server/automation-status-check";
import { loadCustomFieldValues, saveCustomFieldValues, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import { normalizePhoneConditionValues } from "@/lib/phone-filters";
import { isPortalTrigger, PORTAL_FIELDS, portalEventFits } from "@/lib/automation-portal-triggers";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { endOfLink } from "@/lib/portals/news";
import { formatMoney } from "@/lib/portals/payments";
import { automationOwnerId, currentValuesOf, isPortalRecord, messageRecordOf, usesCurrentValues, withCurrentValues } from "@/lib/server/automation-current-values";
import { refreshLeadRuleScore } from "@/lib/server/lead-rule-score";
import { cleanSource, type ChangeSource } from "@/lib/change-source";
import { automationChangeSource } from "@/lib/server/change-source-lookup";
import { checkLeadValues } from "@/lib/record-input";
import { contactWaitsFor, currentAiOrigin, keptOrigin, readAiOrigin, withAiOrigin, type AiOrigin } from "@/lib/server/ai-origin";
import { askPerson, COUNTS_AS_RUN_SQL, messageDecision, stepKey, type HeldItem } from "@/lib/server/ai-contact-hold";
import { entryKindOf, giveBackEntry, heldOfRun, holdContact, takeEntry, tellAdmins, waitWithHeld, type EntryTaken } from "@/lib/server/entry-hold";
import { currentEntryOrigin, entryMark, readEntryOrigin, withEntryOrigin, type EntryOrigin } from "@/lib/server/entry-origin";
import type { PublicEntry } from "@/lib/public-entry";
import { isSystemActor } from "@/lib/server/system-actor";
import { looseSource } from "@/lib/source-match";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import {
  AutomationFieldNotWritableError,
  assertEngineWritableColumn,
  isStepWritableStandardField,
  normalizeAutomationField,
  quoteIdent,
  type AutomationRecordTable,
  type AutomationWritableTable,
} from "@/lib/server/automation-writable-fields";

type TenantUser = {
  id: string;
  tenantId: string | null;
  name?: string | null;
  email?: string | null;
  isPlatformAdmin?: boolean;
  apiKeyId?: string;
  changeSource?: ChangeSource | null;
  publicEntry?: PublicEntry | null;
};

// Work that must wait until a run's transaction has committed (automations fired by a
// distribute step, for example). Dropped if the run fails and rolls back.
export type AfterCommitTasks = CreateUnitOfWork["afterCommit"];

async function runAfterCommit(tasks: AfterCommitTasks) {
  for (const task of tasks) {
    await task().catch((error) => console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "AUTOMATION_AFTER_COMMIT_FAILED", error: redactForLog(error instanceof Error ? error.message : String(error)) })));
  }
}

// A "wait for the response" webhook step the workflow loop reached: the loop stops there,
// runAutomationInSegments commits what ran so far, makes the call with no transaction open, and
// carries on from resumeNodeIds in a new transaction if it succeeded.
// remainingNodeIds is the rest of the loop's queue (parallel branches), checkpointed with the
// webhook so a crash during the call doesn't drop them on retry.
export type PendingWebhookCall = { nodeId: string; nodeData: Record<string, unknown>; resumeNodeIds: string[]; remainingNodeIds: string[] };

// The run a step belongs to; a "wait" call's x-webhook-id is `${idempotencyBase}:${stepId}`.
export type AutomationRunRef = {
  executionId: string | null; idempotencyBase: string;
  /** What this segment counted against the day's number of unproven entries (entry-hold.ts). Given back when it rolls back. */
  counted?: EntryTaken[];
  /** A queued step that is tried again: a message it sent the first time isn't counted twice. */
  retry?: boolean;
};
/** What a counted step says about its message: that none went out, or that it is out whatever becomes of the run's transaction. */
type StepContact = { sent?: boolean; isOut?: boolean };

// A step that stops the run without having written anything (a failed "wait" webhook inside "Run
// another automation"). The segment runner catches it inside the transaction and commits the
// earlier steps' changes instead of rolling them back.
export class AutomationRunStoppedError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "AutomationRunStoppedError";
  }
}

// The body a webhook step sends: the triggering record, phones formatted as the step says.
export async function buildAutomationWebhookPayload(user: TenantUser, entityType: string, entityId: string, record: Record<string, unknown>, nodeData: Record<string, unknown>, client?: Queryable): Promise<Record<string, unknown>> {
  const format = isPhoneFormat(nodeData.phoneFormat) ? nodeData.phoneFormat : "DASHED";
  return { entityType, entityId, record: formatPhonePayload(record, format, await getTenantPhoneCountry(user.tenantId, client), { withFormats: true }) };
}

const AUTOMATION_COLUMNS ='id, name, description, trigger, workflow, "isActive", "createdAt", "updatedAt", "tenantId", "deletedAt", draft, "draftUpdatedAt", "publishedVersion", "publishedAt", "createdBy"';

// Archive, restore and delete for good: the person who created it, or an admin (decided
// 2026-10-03). An item with no recorded creator (made before this was tracked) is admin-only.
function assertCreatorOrAdmin(user: TenantUser, createdBy: string | null | undefined) {
  if ((user as any).isTenantAdmin || (user as any).isPlatformAdmin) return;
  if (!createdBy || createdBy !== user.id) throw new Error("ITEM_OWNER_OR_ADMIN");
}

// Archive model (decision 31): deleting an automation archives it (deletedAt); it stops running
// at once, can be restored as it was for ARCHIVE_RETENTION_DAYS, and is then purged by the worker
// (purgeArchivedAutomations) together with its run history.
export const ARCHIVE_RETENTION_DAYS = 30;

function tenantWhere(user: TenantUser, startIndex = 1) {
  return user.tenantId ? { sql: `"tenantId" = $${startIndex}`, values: [user.tenantId] } : { sql: '"tenantId" is null', values: [] };
}

async function getObjectId(user: TenantUser, objectName: string, client?: Queryable) {
  const tenant = tenantWhere(user, 2);
  const existing = await queryOne<{ id: string }>(
    `select id from "ObjectDefinition" where name = $1 and ${tenant.sql} limit 1`,
    [objectName, ...tenant.values],
    client,
  );
  if (existing?.id) return existing.id;
  const label = new Map([
    ["lead", "Lead"],
    ["opportunity", "Opportunity"],
    ["activity", "Activity"],
  ]).get(objectName);
  if (!label) throw new Error(`Missing object definition for ${objectName}`);
  return createObjectDefinition(user.tenantId, objectName, label, client);
}

async function createAuditLog(user: TenantUser, action: string, entityType: string, entityId: string, before: unknown, after: unknown, diff: unknown, client?: Queryable) {
  await writeAuditRow(user, { action, entityType, entityId, before, after, diff }, client);
}

function valueAtParts(record: Record<string, unknown>, parts: string[]) {
  return parts.reduce<unknown>((current, key) => {
    if (!current || typeof current !== "object") return undefined;
    return Object.hasOwn(current, key) ? (current as Record<string, unknown>)[key] : undefined;
  }, record);
}

function valueAtPath(record: Record<string, unknown>, field: string): unknown {
  const scoringAliases: Record<string, string> = {
    scoreBand: "predictiveScore.scoreBand",
    scoreValue: "predictiveScore.conversionProbability",
    confidence: "predictiveScore.confidence",
    stallRisk: "predictiveScore.stallRisk",
    conversionProbability: "predictiveScore.conversionProbability",
    winProbability: "predictiveScore.winProbability",
    expectedResponseLikelihood: "predictiveScore.expectedResponseLikelihood",
    duplicateRisk: "predictiveScore.duplicateRisk",
    staleRisk: "predictiveScore.staleRisk",
    expectedCloseRisk: "predictiveScore.expectedCloseRisk",
  };
  const parts = field.split(".");
  if (parts.length > 1) {
    // "lead.source" of an opportunity, or a custom field: read from the record as it is now, when the run has it.
    const now = parts[0] === "lead" || parts[0] === "opportunity" ? currentValuesOf(record) : null;
    if (now) {
      const rest = parts.slice(1).join(".");
      const current = now[parts[0] as "lead" | "opportunity"];
      const value = current ? valueAtPath(current, rest) : undefined;
      if (value !== undefined) return value;
      // What only the event brings (a score). A record that has no lead or no opportunity has no value for its
      // fields: its own field of the same name (an application's "stageName") doesn't stand in for it.
      return now.own === parts[0] ? valueAtPath(record, rest) : valueAtParts(record, parts);
    }
    // A portal's event is about the lead: without an application, the lead's own fields don't stand in for it.
    if (isPortalRecord(record) && (parts[0] === "application" || parts[0] === "portal")) return valueAtParts(record, parts);
    const scoped = parts[0].toUpperCase();
    if (!record[parts[0]] && ["LEAD", "OPPORTUNITY", "ACTIVITY", "TASK", "COMMUNICATION", "APPLICATION"].includes(scoped)) {
      return valueAtPath(record, parts.slice(1).join("."));
    }
  }
  if (Object.hasOwn(scoringAliases, field)) return valueAtPath(record, scoringAliases[field]);
  return valueAtParts(record, field.split("."));
}

/** `timeZone`: conditionTimeZone's answer for these conditions; a "before" or "after" a day needs it. */
export function automationConditionMatches(record: Record<string, unknown>, nodeData: Record<string, unknown>, timeZone = "UTC"): boolean {
  const conditions = Array.isArray(nodeData.conditions) ? nodeData.conditions : [];
  if (conditions.length > 0) {
    const logic = String(nodeData.conditionLogic ?? nodeData.logic ?? "AND").toUpperCase();
    const checks = conditions.map((condition) => automationConditionMatches(record, condition as Record<string, unknown>, timeZone));
    return logic === "OR" ? checks.some(Boolean) : checks.every(Boolean);
  }
  const [actual, expected] = looseSource(nodeData.field, valueAtPath(record, String(nodeData.field ?? "")), nodeData.value);
  const operator = String(nodeData.operator ?? "equals");
  const expectedValues = Array.isArray(expected) ? expected.map(String) : [];
  if (!nodeData.field) return true;
  if (operator === "contains_data") return actual !== undefined && actual !== null && String(actual).length > 0;
  if (operator === "not_contains_data") return actual === undefined || actual === null || String(actual).length === 0;
  if ((operator === "equals" || operator === "in") && expectedValues.length > 0) return expectedValues.includes(String(actual ?? ""));
  if ((operator === "not_equals" || operator === "not_in") && expectedValues.length > 0) return !expectedValues.includes(String(actual ?? ""));
  const onDay = operator === "equals" || operator === "not_equals" ? isOnDay(actual, expected, timeZone) : null;
  if (onDay !== null) return operator === "equals" ? onDay : !onDay;
  if (operator === "not_equals") return String(actual ?? "") !== String(expected ?? "");
  if (operator === "contains") return String(actual ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
  if (operator === "greater_than") return Number(actual) > Number(expected);
  if (operator === "less_than") return Number(actual) < Number(expected);
  if (operator === "greater_than_or_equal") return Number(actual) >= Number(expected);
  if (operator === "less_than_or_equal") return Number(actual) <= Number(expected);
  if (operator === "before" || operator === "after") return isBeforeOrAfter(actual, operator, expected, timeZone);
  return String(actual ?? "").toLowerCase() === String(expected ?? "").toLowerCase();
}

const variantName = (split: Record<string, unknown> | undefined, index: number) => String(split?.label ?? `Variant ${index + 1}`).trim().toLowerCase();

function automationBranchLabelForNode(record: Record<string, unknown>, nodeData: Record<string, unknown>, edgeCount = 0, splitKey?: string, timeZone = "UTC") {
  const nodeType = String(nodeData.type ?? "");
  if (nodeType === "split_test") {
    if (edgeCount <= 0) return null;
    // Deterministic per enrollment (automation, record, step): the same record always takes the same branch,
    // so the path taken and the step log agree and a resumed run doesn't re-roll.
    const key = splitKey ?? splitTestKey({ entityId: String(record.id ?? ""), nodeId: String(nodeData.id ?? nodeData.label ?? "") });
    const splits = Array.isArray(nodeData.splits) ? nodeData.splits as Array<Record<string, unknown>> : [];
    if (splits.length > 0) {
      const roll = splitTestRoll(key);
      let cumulative = 0;
      for (let index = 0; index < splits.length; index += 1) {
        const split = splits[index];
        cumulative += Math.max(0, Number(split.percentage ?? 0));
        if (roll < cumulative) return variantName(split, index);
      }
      return variantName(splits[splits.length - 1], splits.length - 1);
    }
    return `__index:${splitTestIndex(key, edgeCount)}`;
  }
  if (nodeType === "multi_if_else") {
    if (automationConditionMatches(record, nodeData, timeZone)) return "if 1";
    const branchSource = nodeData.branches ?? nodeData.branchesJson;
    let branches: Array<Record<string, unknown>> = [];
    if (Array.isArray(branchSource)) branches = branchSource as Array<Record<string, unknown>>;
    else if (typeof branchSource === "string" && branchSource.trim()) {
      try {
        const parsed = JSON.parse(branchSource);
        branches = Array.isArray(parsed) ? parsed : [];
      } catch {
        branches = [];
      }
    }
    const matchedIndex = branches.findIndex((branch) => automationConditionMatches(record, branch, timeZone));
    return matchedIndex >= 0 ? `else if ${matchedIndex + 1}` : "else";
  }
  return automationConditionMatches(record, nodeData, timeZone) ? "yes" : "no";
}

// The names the builder gives the paths of a condition.
const BRANCH_NAME = /^(yes|no|true|false|if \d+|else|else if \d+)$/;

export function automationNextEdges(edges: any[], nodeId: string, record: Record<string, unknown>, nodeData: Record<string, unknown>, splitKey?: string, timeZone = "UTC") {
  const nextEdges = edges.filter((edge) => edge.source === nodeId);
  const nodeType = String(nodeData.type ?? "");
  if (!["condition", "if_else", "compare", "multi_if_else", "split_test"].includes(nodeType)) return nextEdges;
  const branchLabel = automationBranchLabelForNode(record, nodeData, nextEdges.length, splitKey, timeZone);
  if (branchLabel?.startsWith("__index:")) {
    const index = Number(branchLabel.replace("__index:", ""));
    return nextEdges[index] ? [nextEdges[index]] : [];
  }
  const labelOf = (edge: any) => String(edge.label ?? edge.sourceHandle ?? "").trim().toLowerCase();
  const preferred = nextEdges.filter((edge) => {
    const label = labelOf(edge);
    if (!branchLabel) return false;
    if (branchLabel === "yes") return label === "yes" || label === "true";
    if (branchLabel === "no") return label === "no" || label === "false";
    if (branchLabel === "else") return label === "else" || label === "no" || label === "false";
    return label === branchLabel;
  });
  if (preferred.length) return preferred;
  // The path was removed in the builder. The run ends here: following the paths that are left would treat somebody
  // who doesn't match as if they did, or put them on every variant of a split test (found 27 Dec 2026).
  if (nodeType === "split_test") {
    // A variant renamed after its path was drawn keeps its place.
    const splits = Array.isArray(nodeData.splits) ? nodeData.splits as Array<Record<string, unknown>> : [];
    const names = splits.map(variantName);
    const place = nextEdges[names.indexOf(branchLabel ?? "")];
    return place && !names.includes(labelOf(place)) ? [place] : [];
  }
  // Paths without a branch name (automations made outside the builder) are followed whatever the answer.
  return nextEdges.filter((edge) => !BRANCH_NAME.test(labelOf(edge)));
}

// Reads the wall-clock date/time parts a UTC instant corresponds to in a given IANA zone --
// used both to know "what time is it right now for this tenant" and, combined with
// zonedPartsToUtc below, to construct a new UTC instant for a specific wall-clock time in
// that zone (e.g. "9:00 AM tenant-local").
function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: normalizeTenantTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
}

// Standard offset-correction trick: guess a UTC instant assuming zero offset, see how far
// that guess drifts when reinterpreted in the target zone, then correct by the drift.
function zonedPartsToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string) {
  const guessMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const reinterpreted = zonedParts(new Date(guessMs), timeZone);
  const reinterpretedMs = Date.UTC(reinterpreted.year, reinterpreted.month - 1, reinterpreted.day, reinterpreted.hour, reinterpreted.minute, 0);
  return new Date(guessMs - (reinterpretedMs - guessMs));
}

// A date and time set in a step ("Due at", "Reminder at", a date-time field of an update step) is
// typed in a box that knows no time zone: it is the workspace's own time. Read by the database it
// was UTC, so a task due at 10:00 was due at 15:30 in India (found 27 Dec 2026). Anything that isn't
// such a text goes on unchanged, so a wrong value still fails the step as before.
async function stepTime(tenantId: string | null, value: unknown, client?: Queryable): Promise<unknown> {
  if (!isWallClockText(value)) return value;
  return parseInWorkspaceZone(value, await getTenantTimeZone(tenantId, client))?.toISOString() ?? value;
}

export async function automationDelayDate(nodeData: Record<string, unknown>, tenantId: string | null) {
  // "Resume at" is in the zone the step names, else the workspace's.
  const exactRunAt = nodeData.runAt
    ? parseInWorkspaceZone(nodeData.runAt, isValidTimeZone(nodeData.timezone) ? nodeData.timezone : await getTenantTimeZone(tenantId))
    : null;
  if (exactRunAt && exactRunAt.getTime() > Date.now()) return exactRunAt;
  const duration = Math.max(1, Number(nodeData.duration ?? 1));
  const unit = String(nodeData.unit ?? "hours");
  const multiplier = unit === "days" ? 24 * 60 * 60 * 1000 : unit === "minutes" ? 60 * 1000 : 60 * 60 * 1000;
  const maxWaitMinutes = Number(nodeData.maxWaitMinutes ?? 0);
  const delayMs = maxWaitMinutes > 0 ? Math.min(duration * multiplier, maxWaitMinutes * 60 * 1000) : duration * multiplier;
  let runAt = new Date(Date.now() + delayMs);
  const allowedFrom = typeof nodeData.allowedFrom === "string" ? nodeData.allowedFrom : "";
  const allowedUntil = typeof nodeData.allowedUntil === "string" ? nodeData.allowedUntil : "";
  if (/^\d{2}:\d{2}$/.test(allowedFrom) && /^\d{2}:\d{2}$/.test(allowedUntil)) {
    const timeZone = await getTenantTimeZone(tenantId);
    const [fromHour, fromMinute] = allowedFrom.split(":").map(Number);
    const [untilHour, untilMinute] = allowedUntil.split(":").map(Number);
    const current = zonedParts(runAt, timeZone);
    const currentMinutes = current.hour * 60 + current.minute;
    const fromMinutes = fromHour * 60 + fromMinute;
    const untilMinutes = untilHour * 60 + untilMinute;
    const insideWindow = fromMinutes <= untilMinutes
      ? currentMinutes >= fromMinutes && currentMinutes <= untilMinutes
      : currentMinutes >= fromMinutes || currentMinutes <= untilMinutes;
    if (!insideWindow) {
      const rollToNextDay = currentMinutes > untilMinutes && fromMinutes <= untilMinutes;
      const target = zonedPartsToUtc(current.year, current.month, current.day, fromHour, fromMinute, timeZone);
      runAt = rollToNextDay ? new Date(target.getTime() + 24 * 60 * 60 * 1000) : target;
    }
  }
  return runAt;
}

async function automationWaitUntilActivitySatisfied(
  user: TenantUser,
  entityType: string,
  entityId: string,
  record: Record<string, unknown>,
  nodeData: Record<string, unknown>,
  client?: Queryable,
) {
  if (!user.tenantId) return false;
  const typeId = String(nodeData.activityTypeId ?? nodeData.typeId ?? "");
  const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "");
  const opportunityId = entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "");
  const values: unknown[] = [user.tenantId];
  const clauses = ['"tenantId" = $1'];
  if (typeId) {
    values.push(typeId);
    clauses.push(`"typeId" = $${values.length}`);
  }
  if (opportunityId) {
    values.push(opportunityId);
    clauses.push(`"opportunityId" = $${values.length}`);
  } else if (leadId) {
    values.push(leadId);
    clauses.push(`"leadId" = $${values.length}`);
  } else {
    return false;
  }
  const row = await queryOne('select id from "Activity" where ' + clauses.join(" and ") + " limit 1", values, client);
  return !!row?.id;
}

// An activity or task on an opportunity doesn't hold the opportunity's type itself, so such a trigger never matched.
// One that was published since (PUBLISHED_FOR_OPPORTUNITY) matches on the type read here. Read once for an event, and
// only when an automation needs it; for matching only, the record stays as it was sent.
async function opportunityTypeForMatching(tenantId: string, automations: any[], eventType: string, record: Record<string, unknown>): Promise<string | null> {
  if (!record.opportunityId || !isOnOpportunityTrigger(eventType)) return null;
  const isNeeded = automations.some(({ trigger }) => trigger?.type === eventType && trigger[PUBLISHED_FOR_OPPORTUNITY] && trigger.opportunityTypeId
    && (!trigger.activityTypeId || String(record.typeId ?? "") === String(trigger.activityTypeId)));
  if (!isNeeded) return null;
  const [opportunity] = await query<{ opportunityTypeId: string | null }>(`select "opportunityTypeId" from "Opportunity" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, String(record.opportunityId)]) ?? [];
  return opportunity?.opportunityTypeId ?? null;
}

// A reminder or a due time from before the publishing is an old event, also when the job comes to it only now.
function happenedBefore(publishedAt: unknown, eventType: string, record: Record<string, unknown>) {
  const at = eventType.startsWith("TASK_REMINDER_") ? record.reminderAt : eventType.startsWith("TASK_OVERDUE_") ? record.dueAt : null;
  return !!at && new Date(at as string | Date).getTime() < new Date(String(publishedAt)).getTime();
}

function triggerMatches(trigger: Record<string, unknown>, eventType: string, record: Record<string, unknown>, timeZone: string, opportunityType: string | null = null) {
  if (String(trigger.type ?? "MANUAL") !== eventType) return false;
  const publishedForOpportunity = isOnOpportunityTrigger(eventType) ? trigger[PUBLISHED_FOR_OPPORTUNITY] : null;
  if (publishedForOpportunity && happenedBefore(publishedForOpportunity, eventType, record)) return false;
  if (trigger.opportunityTypeId && String((publishedForOpportunity ? opportunityType : record.opportunityTypeId) ?? "") !== String(trigger.opportunityTypeId)) return false;
  if (trigger.activityTypeId && String(record.typeId ?? "") !== String(trigger.activityTypeId)) return false;
  // App-originated trigger (gap checklist Module 16's app event bus "triggers" half) -- both
  // filters are optional so a trigger can be scoped to one specific installed app, one specific
  // event name from that app, or (with neither set) every app-originated event tenant-wide.
  if (trigger.type === "APP_EVENT") {
    if (trigger.appId && String(record.appId ?? "") !== String(trigger.appId)) return false;
    if (trigger.eventName && String(record.eventName ?? "") !== String(trigger.eventName)) return false;
  }
  // "Application changed", kept to some fields: at least one of them has to be among what changed.
  if (eventType === "APPLICATION_UPDATED" && Array.isArray(trigger.changedFields) && trigger.changedFields.length) {
    const changed = new Set(Array.isArray(record.changedFields) ? record.changedFields.map(String) : []);
    if (!trigger.changedFields.some((field) => changed.has(String(field)))) return false;
  }
  if (isPortalTrigger(eventType) && !portalEventFits(trigger, record.portal)) return false;
  const conditions = Array.isArray(trigger.conditions) ? trigger.conditions : [];
  return conditions.every((condition) => automationConditionMatches(record, condition as Record<string, unknown>, timeZone));
}

async function updateTable(table: AutomationWritableTable, tenantId: string | null, id: string, patch: Record<string, unknown>, client?: Queryable) {
  // Only allow-listed columns, checked before anything is derived from them.
  for (const column of Object.keys(patch)) {
    if (patch[column] !== undefined) assertEngineWritableColumn(table, column);
  }
  if (table === "Lead") {
    // The parts follow the phone; a step can never set them on its own.
    const { phoneCountryCode: _countryCode, phoneNational: _national, ...rest } = patch;
    patch = rest.phone !== undefined
      ? { ...rest, ...(await tenantPhoneColumns(tenantId, rest.phone, client)), phoneReviewReason: null }
      : rest;
    // A wrong email or a text that is too long fails this step with the sentence, as an unknown status does.
    patch = checkLeadValues(patch);
  }
  // Lead status is one of the tenant's statuses (UI/UX plan decision 6), matched by key or label.
  // An unknown one fails this step (LEAD_STATUS_UNKNOWN) instead of storing a stray value.
  if (table === "Lead" && patch.status !== undefined) {
    patch = { ...patch, status: await resolveLeadStatusForWrite(tenantId, patch.status, null, client) };
  }
  const columns = Object.keys(patch).filter((key) => patch[key] !== undefined);
  if (!columns.length) return 0;
  const values = columns.map((column) => patch[column]);
  const assignments = columns.map((column, index) => `${quoteIdent(column)} = $${index + 1}`).join(", ");
  const tenantSql = tenantId ? `"tenantId" = $${columns.length + 2}` : '"tenantId" is null';
  return execute(
    `update ${quoteIdent(table)} set ${assignments} where id = $${columns.length + 1} and ${tenantSql}`,
    tenantId ? [...values, id, tenantId] : [...values, id],
    client,
  );
}

const CUSTOM_FIELD_OBJECT: Record<AutomationRecordTable, CustomFieldObject> = { Lead: "LEAD", Opportunity: "OPPORTUNITY", Activity: "ACTIVITY" };
const RECORD_TYPE_COLUMN: Record<AutomationRecordTable, string | null> = { Lead: null, Opportunity: '"opportunityTypeId"', Activity: '"typeId"' };

/** A portal fee that has to be paid before this stage; when nothing holds it, the fees that begin there are made. */
async function stageHeld(user: TenantUser, opportunityId: string, stageId: string, client?: Queryable): Promise<string | null> {
  const { tenantId } = user;
  if (!tenantId) return null;
  const check = async (tx: Queryable) => {
    const now = await queryOne<{ stageId: string }>(`select "stageId" from "Opportunity" where id = $1 and "tenantId" = $2`, [opportunityId, tenantId], tx);
    if (!now || now.stageId === stageId) return null;
    const { portalStageMove } = await import("@/lib/server/portals/payments/stage-move");
    return portalStageMove(tx, tenantId, { opportunityId }, stageId);
  };
  const held = client ? await check(client) : await withTransaction({ id: "", tenantId } as never, check);
  return held && held.replace(/\.$/, "").replace(/^./, (letter) => letter.toLowerCase());
}

// An update step's field changes: allow-listed standard fields go into the record's row, anything
// else must be a custom field of that record (CustomFieldValue, validated by type), and the change
// is audited -- all on the run's own transaction client.
async function applyAutomationFieldUpdates(
  user: TenantUser,
  table: AutomationRecordTable,
  targetId: string,
  updates: Array<Record<string, unknown>>,
  automationId: string | null,
  client?: Queryable,
) {
  const standard: Record<string, unknown> = {};
  const custom: Record<string, unknown> = {};
  for (const update of updates) {
    const field = normalizeAutomationField(String(update.field ?? ""));
    if (!field) continue;
    const value = update.value ?? null;
    if (isStepWritableStandardField(table, field)) standard[field] = value;
    else custom[field] = value;
  }
  const customKeys = Object.keys(custom);
  if (!Object.keys(standard).length && !customKeys.length) return;
  // Custom keys are validated before anything is written, so a refused field writes nothing.
  let typeId: string | null = null;
  if (customKeys.length) {
    if (!user.tenantId) throw new AutomationFieldNotWritableError(table, customKeys[0]);
    const row = await queryOne<{ id: string; typeId: string | null }>(
      `select id, ${RECORD_TYPE_COLUMN[table] ?? "null"} as "typeId" from ${quoteIdent(table)} where id = $1 and "tenantId" = $2 limit 1`,
      [targetId, user.tenantId],
      client,
    );
    if (!row) return; // the record is gone (deleted or merged): nothing to update
    typeId = row.typeId;
  }
  if (table === "Opportunity" && standard.stageId) {
    // Held by a fee: the step's other fields are still written.
    const held = await stageHeld(user, targetId, String(standard.stageId), client);
    if (held) { delete standard.stageId; logEvent("info", "AUTOMATION_STAGE_HELD", { tenantId: user.tenantId, automationId, opportunityId: targetId, why: held }); }
  }
  const saved = await auditedRecordUpdate({ user, automationId, client }, table, targetId, standard, customKeys.length ? { values: custom, typeId } : null);
  const notWritable = customKeys.find((key) => !saved.includes(key));
  if (notWritable) throw new AutomationFieldNotWritableError(table, notWritable);
}

const AUDIT_ENTITY = { Lead: "LEAD", Opportunity: "OPPORTUNITY", Activity: "ACTIVITY", Task: "TASK" } as const;
const CUSTOM_OBJECT = { Lead: "LEAD", Opportunity: "OPPORTUNITY", Activity: "ACTIVITY" } as const;
const NOT_HISTORY = new Set(["updatedAt", "updatedBy", "updatedSource", "phoneReviewReason"]);

function auditValue(value: unknown) {
  return value instanceof Date ? value.toISOString() : value ?? null;
}

// An automation's write to a record, audited like a person's save: the row is locked, old and new
// values of the fields it touched (standard and custom) go into one UPDATE audit row under
// resolveAutomationActor, with the run's source. Nothing changed, no row.
export async function auditedRecordUpdate(
  ctx: { user: TenantUser; automationId: string | null; client?: Queryable },
  table: keyof typeof AUDIT_ENTITY,
  id: string,
  patch: Record<string, unknown>,
  custom?: { values: Record<string, unknown>; typeId: string | null } | null,
) {
  const { user, client } = ctx;
  if (!user.tenantId) return [];
  // Date-time columns (dueAt, reminderAt, slaTarget, ...): see stepTime.
  patch = { ...patch };
  for (const key of Object.keys(patch)) if (/(?:At|Date|Target)$/.test(key)) patch[key] = await stepTime(user.tenantId, patch[key], client);
  // NO KEY UPDATE serialises writers like FOR UPDATE but doesn't block the key-share lock a
  // foreign-key insert (list member, case) takes on the lead.
  const read = (lock: boolean) =>
    queryOne<any>(`select * from ${quoteIdent(table)} where id = $1 and "tenantId" = $2${lock ? " for no key update" : ""}`, [id, user.tenantId], client);
  const before = await read(true);
  if (!before) return [];
  const object = table === "Task" ? null : CUSTOM_OBJECT[table];
  const loadCustom = async (): Promise<Record<string, unknown>> =>
    object ? ((await loadCustomFieldValues(user.tenantId!, object, [id], client)).get(id) as Record<string, unknown> | undefined) ?? {} : {};
  const customBefore = custom && object ? await loadCustom() : {};
  // An automation's own write is not held to the workspace's field rules (lib/server/field-rules.ts says why).
  const saved = custom && object ? await saveCustomFieldValues(user.tenantId, object, id, custom.typeId, custom.values, client, { rules: { enforce: false } }) : [];
  const customAfter = custom && object ? await loadCustom() : {};
  const source = cleanSource(user.changeSource);
  const columns = Object.keys(patch).filter((key) => patch[key] !== undefined && !NOT_HISTORY.has(key));
  if (columns.length || saved.length) {
    await updateTable(table, user.tenantId, id, {
      ...patch,
      updatedAt: new Date().toISOString(),
      ...(table === "Activity" ? { updatedBy: null, updatedSource: source } : {}),
    }, client);
  }
  const after = columns.length ? await read(false) : before;
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  for (const column of columns) {
    if (JSON.stringify(auditValue(before[column])) !== JSON.stringify(auditValue(after?.[column]))) {
      diff[column] = { before: auditValue(before[column]), after: auditValue(after?.[column]) };
    }
  }
  for (const key of new Set([...Object.keys(customBefore), ...Object.keys(customAfter)])) {
    const was = customBefore[key] ?? null;
    const now = customAfter[key] ?? null;
    if (JSON.stringify(was) !== JSON.stringify(now)) diff[`customFields.${key}`] = { before: was, after: now };
  }
  if (Object.keys(diff).length) {
    const actor = await resolveAutomationActor(user, ctx.automationId, client);
    const snapshot = (row: any, values: Record<string, unknown>) => ({ ...Object.fromEntries(columns.map((column) => [column, auditValue(row?.[column])])), customFields: values });
    await createAuditLog({ ...actor, changeSource: source }, "UPDATE", AUDIT_ENTITY[table], id, snapshot(before, customBefore), snapshot(after, customAfter), diff, client);
  }
  return saved;
}

// The user an automation's own audit rows are attributed to. Runs started without a real user
// (public form submissions, provider webhooks, SLA timers, the worker) would break the foreign
// key from AuditLog to "User". Falls back to the automation's author, then to the workspace's
// first user.
export async function resolveAutomationActor(user: TenantUser, automationId: string | null, client?: Queryable): Promise<TenantUser> {
  if (!user.tenantId) return user;
  const row = await queryOne<{ id: string | null }>(
    `select coalesce(
       (select id from "User" where id = $1 and "tenantId" = $3),
       (select a."createdBy" from "AutomationV2" a join "User" u on u.id = a."createdBy" where a.id = $2 and a."tenantId" = $3),
       (select id from "User" where "tenantId" = $3 order by "createdAt" asc limit 1)
     ) as id`,
    [user.id, automationId, user.tenantId],
    client,
  );
  return row?.id && row.id !== user.id ? { ...user, id: row.id } : user;
}

// The triggering record as it is now in this run's transaction (earlier steps may have changed the
// owner, stage, amount...), over the copy taken when the event fired.
const RECORD_TABLES: Record<string, string> = { LEAD: '"Lead"', OPPORTUNITY: '"Opportunity"', ACTIVITY: '"Activity"' };
async function loadCurrentRecord(user: TenantUser, entityType: string, entityId: string, record: Record<string, unknown>, client?: Queryable) {
  const table = RECORD_TABLES[entityType];
  if (!table || !user.tenantId) return record;
  const row = await queryOne<Record<string, unknown>>(`select * from ${table} where id = $1 and "tenantId" = $2 limit 1`, [entityId, user.tenantId], client);
  return row ? { ...record, ...row } : record;
}

// P3 WP-3N: a send step can stop its branch until later (its throttle / quiet hours on the routed path).
export const STEP_DEFERRAL = "__automationStepDeferral" as const;
export type StepDeferral = { [STEP_DEFERRAL]: true; until: string; reason: string };
function isStepDeferral(value: unknown): value is StepDeferral {
  return !!value && typeof value === "object" && (value as Record<string, unknown>)[STEP_DEFERRAL] === true && typeof (value as Record<string, unknown>).until === "string";
}

// A step that had nothing to do, or whose target is gone, doesn't stop the run; the run history says why.
const STEP_DID_NOTHING = "__automationStepDidNothing" as const;
const didNothing = (reason: string) => ({ [STEP_DID_NOTHING]: reason });
const reasonForNothing = (value: unknown): string | null => {
  const reason = value && typeof value === "object" ? (value as Record<string, unknown>)[STEP_DID_NOTHING] : null;
  return typeof reason === "string" ? reason : null;
};
const NO_LEAD = "the record has no lead";
const NO_OPPORTUNITY = "the record has no opportunity";
const NOT_A_CASE = "this step only works on a case";
const NOTHING_TO_CHANGE = "the step doesn't say what to change";
const LIST_REFUSED = "the list no longer exists, or it fills itself by its filters";

export class AutomationTemplateStepInvalidError extends Error {
  readonly nodeId: string;
  readonly problem: TemplateStepProblem;
  constructor(nodeId: string, problem: TemplateStepProblem) {
    super(`AUTOMATION_TEMPLATE_STEP_INVALID:${problem}`);
    this.name = "AutomationTemplateStepInvalidError";
    this.nodeId = nodeId;
    this.problem = problem;
  }
}

type SendStepTemplate = { id: string; name: string; purpose: string };
async function loadSendStepTemplate(tenantId: string, templateId: string, client?: Queryable) {
  return queryOne<{ id: string; name: string; channel: string; approvalStatus: string | null; isActive: boolean | null; purpose: string | null }>(
    'select id, name, channel, "approvalStatus", "isActive", purpose from "CommunicationTemplate" where "tenantId" = $1 and id = $2 limit 1',
    [tenantId, templateId],
    client,
  );
}

export type SendStepMessage = {
  channel: "EMAIL" | "WHATSAPP" | "SMS";
  recipient: string;
  subject: string | null;
  body: string;
  template: SendStepTemplate | null;
  emailIntent: { category: string | null; purposeKey: string | null } | null;
  /** The record fields merged into the subject and body (merged-fields.ts). */
  mergedFields: string[];
  fallback: { channel: "EMAIL" | "WHATSAPP" | "SMS"; recipient: string; subject: string | null; body: string; mergedFields: string[]; delayMinutes: number; immediate: boolean } | null;
  deliveryControls: { throttlePerMinute: number | null; quietHours: Record<string, unknown> | null; throttleKey: string } | null;
};

/**
 * The message a send step asks for, with the record's values merged into its text: recipient, subject, body
 * (or the approved template version, P3 WP-3N), the channel fallback and the throttle / quiet hours. Null when
 * the step has nothing to send (no recipient, no text). Also used to rebuild a delayed fallback from the
 * automation version when it fires (automation-engagement.ts), so no message text is stored for it.
 */
// {{application.…}} in the messages of an automation that an application started, or something about one on a portal.
function applicationTokens(record: Record<string, unknown>, timeZone: string) {
  const of = (key: string) => String(record[key] ?? "");
  const own = record.customFields && typeof record.customFields === "object" ? record.customFields as Record<string, unknown> : {};
  return {
    ...Object.fromEntries(Object.entries(own).map(([key, value]) => [`application.customFields.${key}`, fieldText(value, timeZone)])),
    "application.number": of("applicationNumber"), "application.stage": of("stageName"), "application.program": of("programName"),
    "application.university": of("universityName"), "application.course": of("courseName"), "application.intake": of("intakeName"),
    "application.document": of("documentName"), "application.rejectionReason": of("rejectionReason"),
  };
}

/** A field's value as a person reads it in a message. */
function fieldText(value: unknown, timeZone: string): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map((item) => fieldText(item, timeZone)).filter(Boolean).join(", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value)) return new Date(value).getTime() % 86_400_000 === 0 ? formatTenantDate(value, "UTC") : formatTenantDateTime(value, timeZone);
  return typeof value === "object" ? "" : String(value);
}
// {{portal.…}}: what happened on the portal. An empty one is left out of the text.
function portalTokens(portal: Record<string, unknown>) {
  const currency = String(portal.currency ?? "INR");
  return Object.fromEntries<string>(PORTAL_FIELDS.filter((field) => field.token).map(({ key, type }) => {
    const value = portal[key.slice("portal.".length)];
    return [key, value === null || value === undefined ? "" : type === "NUMBER" ? formatMoney(Math.round(Number(value) * 100), currency) : type === "DATE" ? formatTenantDate(value, "UTC") : String(value)];
  }));
}

/** The same for the blanks of a WhatsApp template, whose button takes only the end of a link. */
const portalWords = (portal: Record<string, unknown>) => ({ ...portalTokens(portal), "portal.linkEnd": endOfLink(String(portal.link ?? "")) });

export async function buildSendStepMessage(user: TenantUser, entityType: string, record: Record<string, unknown>, nodeData: Record<string, unknown>, client?: Queryable): Promise<SendStepMessage | null> {
  const type = String(nodeData.type ?? "send_email");
  const channel = String(nodeData.channel ?? "EMAIL").toUpperCase();
  const current = currentValuesOf(record);
  const address = (of: string, typed: unknown) => String(current
    ? String(typed ?? "").trim() || ((of === "EMAIL" ? current.lead?.email : current.lead?.phone) ?? "")
    : typed ?? (of === "EMAIL" ? record.email : record.phone) ?? "").trim();
  const recipient = address(channel, nodeData.to);
  const rawBody = String(nodeData.message ?? nodeData.body ?? "").trim();
  const templateId = sendStepTemplateId(nodeData);
  if (!["EMAIL", "WHATSAPP", "SMS"].includes(channel) || !recipient || (!rawBody && !templateId)) return null;
  // P3 WP-3N: an approved template version from the catalogue, checked again at run time (it was checked
  // when the automation was published). Its purpose is the email category (WP-J refuses a mismatch).
  let template: SendStepTemplate | null = null;
  if (templateId) {
    const row = user.tenantId ? await loadSendStepTemplate(user.tenantId, templateId, client) : null;
    const problem = templateStepProblem(nodeData, row);
    if (problem || !row) throw new AutomationTemplateStepInvalidError(String(nodeData.id ?? nodeData.label ?? type), problem ?? "TEMPLATE_NOT_FOUND");
    template = { id: row.id, name: row.name, purpose: String(row.purpose) };
  }
  // Merge the lead's and owner's values into the step text; only the phone tokens and the four
  // text tokens below resolve, everything else stays literal. Email is sent as text/plain, so bodies are not escaped.
  const lead = (current?.lead as Record<string, any> | null | undefined) ?? (entityType === "LEAD" ? record : (record.lead as Record<string, any> | null | undefined)) ?? null;
  const opportunity = current?.opportunity ?? (entityType === "OPPORTUNITY" ? record : null);
  const ownerId = automationOwnerId(entityType, record, lead, opportunity);
  const ownerName = ownerId && user.tenantId
    ? (await queryOne<{ name: string | null }>('select name from "User" where "tenantId" = $1 and id = $2', [user.tenantId, ownerId], client))?.name ?? ""
    : "";
  const mergeTokens: Record<string, unknown> = {
    ...(user.tenantId ? await recordPhoneTokens(user.tenantId, { lead, opportunity, ownerId }, { client }) : {}),
    "lead.name": lead?.name ?? "", "lead.email": lead?.email ?? "", "lead.company": lead?.company ?? "", "owner.name": ownerName,
    ...(entityType === "APPLICATION" || isPortalRecord(record) ? applicationTokens((entityType === "APPLICATION" ? record : record.application ?? {}) as Record<string, unknown>, await getTenantTimeZone(user.tenantId, client)) : {}),
    ...(isPortalRecord(record) ? portalTokens(record.portal as Record<string, unknown>) : {}),
  };
  // Tokens outside the known set stay as typed rather than vanishing. An application's field without a value is empty.
  const mergeText = (text: string, escape: "html" | "header" | "none") => {
    const tokens = { ...mergeTokens };
    for (const match of text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*(?:\|[^{}]*)?\}\}/g)) {
      if (!Object.prototype.hasOwnProperty.call(tokens, match[1])) tokens[match[1]] = match[1].startsWith("application.customFields.") && Object.hasOwn(mergeTokens, "application.number") ? "" : match[0];
    }
    return renderTokens(text, tokens, { escape });
  };
  // A subject is plain text: values keep their characters, only line breaks are removed.
  const mergeSubject = (text: string) => mergeText(text, "header");

  // Which fields those texts show. The owner may be the opportunity's.
  const fieldsIn = (...texts: unknown[]) => mergedTokenFields(texts.map((text) => (text ? String(text) : "")), mergeTokens)
    .map((source) => (source.startsWith("owner.") && entityType !== "APPLICATION" && opportunity?.ownerId ? "opportunity.ownerId" : source));

  // Channel fallback/throttle (gap checklist Module 8, item 8), configured per node --
  // journeys have no single canonical "campaign row" the way MarketingCampaign steps do,
  // so this node resolves and embeds the controls directly on the outbox row instead.
  const fallbackChannel = String(nodeData.fallbackChannel ?? "").toUpperCase();
  const fallbackCondition = String(nodeData.fallbackCondition ?? "BLOCKED_OR_FAILED");
  const fallbackRecipient = address(fallbackChannel, nodeData.fallbackTo);
  const fallback =
    ["EMAIL", "WHATSAPP", "SMS"].includes(fallbackChannel) && fallbackRecipient && nodeData.fallbackMessage
      ? {
          channel: fallbackChannel as "EMAIL" | "WHATSAPP" | "SMS",
          recipient: fallbackRecipient,
          subject: nodeData.fallbackSubject ? mergeText(String(nodeData.fallbackSubject), "header") : null,
          body: mergeText(String(nodeData.fallbackMessage), "none"),
          mergedFields: fieldsIn(nodeData.fallbackSubject, nodeData.fallbackMessage),
          delayMinutes: Number(nodeData.fallbackDelayMinutes ?? 0),
          // "BLOCKED_OR_FAILED" (default) fires immediately if the primary send is
          // suppressed/fatigue-capped, AND (separately) from the delayed FAILED-branch path
          // if it later exhausts retries. "FAILED_ONLY" suppresses the immediate branch.
          immediate: fallbackCondition !== "FAILED_ONLY",
        }
      : null;
  const throttlePerMinute = nodeData.throttlePerMinute ? Number(nodeData.throttlePerMinute) : null;
  const deliveryControls =
    throttlePerMinute || nodeData.quietHours
      ? {
          throttlePerMinute,
          quietHours: (nodeData.quietHours as Record<string, unknown> | undefined) ?? null,
          throttleKey: `${user.tenantId}:${entityType}:${nodeData.label ?? type}`,
        }
      : null;
  const emailIntent = channel !== "EMAIL"
    ? null
    : template
      ? { category: template.purpose, purposeKey: nodeData.purposeKey ? String(nodeData.purposeKey) : null }
      : nodeData.emailCategory || nodeData.purposeKey
        ? { category: nodeData.emailCategory ? String(nodeData.emailCategory) : null, purposeKey: nodeData.purposeKey ? String(nodeData.purposeKey) : null }
        : null;
  return {
    channel: channel as SendStepMessage["channel"],
    recipient,
    subject: template ? null : nodeData.subject ? mergeSubject(String(nodeData.subject)) : null,
    body: template ? "" : mergeText(rawBody, "none"),
    mergedFields: template ? [] : fieldsIn(nodeData.subject, rawBody),
    template,
    emailIntent,
    fallback,
    deliveryControls,
  };
}

/** P3 WP-3N: links a routed (Communications) email to the step and record that sent it. Idempotent. */
async function recordAutomationMessageLink(client: Queryable | undefined, input: {
  tenantId: string; outboxId: string; automationId: string; nodeId: string; entityType: string; entityId: string;
  throttleKey: string | null; fallback: SendStepMessage["fallback"];
}) {
  const version = await queryOne<{ publishedVersion: number | null }>('select "publishedVersion" from "AutomationV2" where id = $1 and "tenantId" = $2', [input.automationId, input.tenantId], client);
  await execute(
    `insert into "AutomationMessageLink"
       ("tenantId", "outboxId", "automationId", "automationVersion", "nodeId", "entityType", "entityId", "throttleKey", "fallbackState", "fallbackDelayMinutes")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict ("tenantId", "outboxId") do nothing`,
    [input.tenantId, input.outboxId, input.automationId, Number(version?.publishedVersion ?? 0), input.nodeId.slice(0, 200), String(input.entityType).toUpperCase(), input.entityId,
      input.throttleKey ? input.throttleKey.slice(0, 300) : null, input.fallback ? "PENDING" : "NONE", fallbackDelayMinutes(input.fallback?.delayMinutes)],
    client,
  );
}

async function executeAutomationAction(
  user: TenantUser,
  entityType: string,
  entityId: string,
  record: Record<string, unknown>,
  nodeData: Record<string, unknown>,
  triggerEventType = "AUTOMATION",
  client?: Queryable,
  visitedAutomationIds?: Set<string>,
  automationId: string | null = null,
  afterCommit?: AfterCommitTasks,
  run?: AutomationRunRef & { nodeId?: string; contact?: StepContact },
): Promise<unknown> {
  const type = String(nodeData.type ?? "");
  // The application the run is about: its own record, or the one of the form on the portal.
  const applicationId = entityType === "APPLICATION" ? entityId : isPortalRecord(record) ? String(record.applicationId ?? "") : "";
  const noApplication = isPortalRecord(record) ? "the record has no application" : "this step only works on an application";
  const keepApplication = (now: Record<string, unknown> | null) => { if (entityType === "APPLICATION") Object.assign(record, now); else record.application = now; };
  // A node without a type is a plain step (older workflows have them): nothing to do.
  if (!type || ["trigger", "branch", "delay", "wait", "wait_until_activity", "split_test", WAIT_FOR_ENGAGEMENT_NODE].includes(type)) return;

  if (type === "update_field" || type === "update_lead" || type === "update_opportunity") {
    const updates = Array.isArray(nodeData.updates) ? nodeData.updates as Array<Record<string, unknown>> : nodeData.field ? [{ field: nodeData.field, value: nodeData.value }] : [];
    const table: AutomationRecordTable = type === "update_opportunity" ? "Opportunity" : type === "update_lead" ? "Lead" : entityType === "OPPORTUNITY" ? "Opportunity" : "Lead";
    // The lead of a non-lead record (an opportunity's, an activity's or a task's lead).
    // And the opportunity of an activity, a task or an application.
    const targetId = table === "Lead"
      ? entityType === "LEAD" ? entityId : String(record.leadId ?? "")
      : entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "");
    if (!targetId) return didNothing(table === "Lead" ? NO_LEAD : NO_OPPORTUNITY);
    await applyAutomationFieldUpdates(user, table, targetId, updates, automationId, client);
    // Scores are rules only: a field the rules read may have changed.
    if (table === "Lead") await refreshLeadRuleScore(user.tenantId, targetId, client);
    return;
  }

  if (type === "distribute_lead" || type === "distribute_opportunity") {
    const target = type === "distribute_lead" ? "LEAD" : "OPPORTUNITY";
    const targetId = entityType === target ? entityId : String((target === "LEAD" ? record.leadId : record.opportunityId) ?? "");
    if (!targetId || !user.tenantId) return didNothing(target === "LEAD" ? NO_LEAD : NO_OPPORTUNITY);
    // The current row, so rules see changes made by earlier steps of this run.
    const current = await queryOne<Record<string, unknown>>(
      `select * from ${target === "LEAD" ? '"Lead"' : '"Opportunity"'} where id = $1 and "tenantId" = $2 limit 1`,
      [targetId, user.tenantId],
      client,
    );
    if (!current) return didNothing("the record no longer exists");
    // Dynamic import: distribution-engine.ts imports this file.
    const { distributeRecord } = await import("@/lib/server/distribution-engine");
    // Shares the run's transaction (a second connection would wait on row locks this run holds)
    // and defers the "distribution succeeded/failed" automations until the run has committed.
    const result = await distributeRecord(user, target, targetId, current, { tx: client as TransactionClient, afterCommit: afterCommit ?? [] });
    return result.assignedUserId ? `Assigned to ${result.assignedUserId}` : `Not assigned (${result.reason})`;
  }

  if (type === "calculate_commission") {
    const opportunityId = entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "");
    if (!opportunityId || !user.tenantId) return didNothing(NO_OPPORTUNITY);
    // The current row: amount, owner and stage as earlier steps of this run left them.
    const opportunity = await queryOne<Record<string, any>>(
      'select * from "Opportunity" where id = $1 and "tenantId" = $2 limit 1',
      [opportunityId, user.tenantId],
      client,
    );
    if (!opportunity) return didNothing("the opportunity no longer exists");
    // Dynamic import: commission.ts imports crm.ts, which imports this file.
    const { calculateAndRecordCommissionForOpportunity } = await import("@/lib/server/commission");
    const actor = await resolveAutomationActor(user, automationId, client);
    const entry = await calculateAndRecordCommissionForOpportunity(actor, opportunity, triggerEventType, { client });
    return entry ? `Commission recorded: ${entry.commissionAmount}` : "No commission recorded (not a partner's deal, no matching rule, already recorded, or Payouts is off)";
  }

  if (type === "award_points" || type === "evaluate_badges") {
    if (!user.tenantId) return;
    if (!(await isFeatureEnabledForTenant(user.tenantId, "gamificationEnabled", client))) return "Skipped (Gamification is off)";
    const current = await loadCurrentRecord(user, entityType, entityId, record, client);
    const actor = await resolveAutomationActor(user, automationId, client);
    // Dynamic imports: gamification.ts and badges.ts import crm.ts, which imports this file.
    if (type === "award_points") {
      const { awardPointsForEvent } = await import("@/lib/server/gamification");
      // The record first, then the person's points: a run that changed this record already has them in that order.
      const table = RECORD_TABLES[entityType];
      if (table && client) await client.query(`select 1 from ${table} where id = $1 and "tenantId" = $2 for no key update`, [entityId, user.tenantId]);
      const entries = await awardPointsForEvent(actor, entityType, current, triggerEventType, { client });
      const total = entries.reduce((sum: number, entry: any) => sum + Number(entry?.points ?? 0), 0);
      return entries.length ? `Points awarded: ${total}` : "No points awarded now (no rule matched, a limit was reached, or they wait for approval)";
    }
    const { resolveTargetUserId } = await import("@/lib/server/gamification");
    const targetUserId = resolveTargetUserId(entityType, current as Record<string, any>);
    if (!targetUserId) return "No badge (the record has no owner)";
    const partner = await queryOne<{ id: string }>('select id from "PartnerProfile" where "tenantId" = $1 and "userId" = $2 limit 1', [user.tenantId, targetUserId], client);
    const { evaluateBadgesForEvent } = await import("@/lib/server/badges");
    const earned = await evaluateBadgesForEvent(actor, targetUserId, !!partner, triggerEventType, new Date(), { client });
    return earned.length ? `Badges earned: ${earned.map((item: any) => item.badge?.name ?? item.badgeId).join(", ")}` : "No new badge";
  }

  if (type === "update_activity") {
    const updates = Array.isArray(nodeData.updates) ? nodeData.updates as Array<Record<string, unknown>> : nodeData.field ? [{ field: nodeData.field, value: nodeData.value }] : [];
    await applyAutomationFieldUpdates(user, "Activity", entityId, updates, automationId, client);
    return;
  }

  if (type === "update_application" || (type === "clear_field" && String(nodeData.field ?? "").startsWith("application."))) {
    if (!applicationId || !user.tenantId) return didNothing(noApplication);
    const updates = applicationStepUpdates(nodeData);
    const keys = Object.keys(updates);
    if (!keys.length) return didNothing("no field is chosen in the step");
    const { applicationForAutomation, saveApplicationFieldsForAutomation } = await import("@/lib/repositories/applications-postgres");
    const actor = await resolveAutomationActor(user, automationId, client);
    const saved = await saveApplicationFieldsForAutomation({ id: actor.id, tenantId: user.tenantId, changeSource: user.changeSource }, applicationId, updates, client as Queryable);
    if ("refused" in saved) return didNothing(saved.refused);
    // A field of another programme isn't a mistake in the step: one automation covers every programme.
    if (saved.unknown.length === keys.length) return didNothing("its program doesn't have this field");
    keepApplication(await applicationForAutomation(user.tenantId, applicationId, client));
    return saved.changed.length ? undefined : "Already had these values";
  }

  if (type === "clear_field") {
    const field = String(nodeData.field ?? "");
    if (!field) return didNothing("no field is chosen in the step");
    const table: AutomationRecordTable = field.startsWith("opportunity.") ? "Opportunity" : field.startsWith("activity.") ? "Activity" : "Lead";
    const targetId = table === "Opportunity"
      ? entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "")
      : table === "Activity"
        ? entityType === "ACTIVITY" ? entityId : String(record.activityId ?? "")
        : entityType === "LEAD" ? entityId : String(record.leadId ?? "");
    if (!targetId) return didNothing(table === "Opportunity" ? NO_OPPORTUNITY : table === "Activity" ? "the record has no activity" : NO_LEAD);
    await applyAutomationFieldUpdates(user, table, targetId, [{ field, value: null }], automationId, client);
    return;
  }

  if (type === "create_activity" || type === "add_activity") {
    const typeId = nodeData.activityTypeId ?? nodeData.typeId;
    if (!typeId) return didNothing("no activity type is chosen in the step");
    // System activity types (calls, sent messages, voice bots) are logged by the CRM only.
    const activityType = await queryOne<{ isSystem: boolean }>(`select "isSystem" from "ActivityType" where id = $1 and "tenantId" = $2`, [typeId, user.tenantId], client);
    if (activityType?.isSystem) throw new Error("ACTIVITY_TYPE_SYSTEM");
    const now = new Date().toISOString();
    await execute(
      `insert into "Activity"
       (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "dueAt", "completedAt", "slaStatus", "slaTarget", "isRecurring", "recurrenceRule", "seriesId", "createdBy", "createdAt", "updatedAt", "createdSource")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, null, 'PENDING', null, false, null, null, $10, $11, $11, $12)`,
      [
        randomUUID(),
        user.tenantId,
        await getObjectId(user, "activity", client),
        typeId,
        entityType === "LEAD" ? entityId : record.leadId ?? null,
        entityType === "OPPORTUNITY" ? entityId : record.opportunityId ?? null,
        nodeData.outcome ?? null,
        nodeData.notes ?? nodeData.subject ?? null,
        await stepTime(user.tenantId, nodeData.dueAt || null, client),
        (await resolveAutomationActor(user, automationId, client)).id,
        now,
        cleanSource(user.changeSource),
      ],
      client,
    );
    return;
  }

  if (type === "assign_owner") {
    const ownerId = String(nodeData.ownerId ?? "");
    if (!ownerId) return didNothing("no person is chosen in the step");
    const target = String(nodeData.target ?? "current");
    const table = target === "opportunity" || (target === "current" && entityType === "OPPORTUNITY") ? "Opportunity" : "Lead";
    const targetId = table === "Opportunity" ? entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "") : entityType === "LEAD" ? entityId : String(record.leadId ?? "");
    if (!targetId) return didNothing(table === "Opportunity" ? NO_OPPORTUNITY : NO_LEAD);
    await auditedRecordUpdate({ user, automationId, client }, table, targetId, { ownerId });
    return;
  }

  if (type === "change_stage") {
    const stageId = String(nodeData.stageId ?? "");
    const targetId = entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "");
    if (!stageId) return didNothing("no stage is chosen in the step");
    if (!targetId) return didNothing(NO_OPPORTUNITY);
    const held = await stageHeld(user, targetId, stageId, client);
    if (held) return didNothing(held);
    await auditedRecordUpdate({ user, automationId, client }, "Opportunity", targetId, { stageId });
    return;
  }

  if (type === "change_application_stage") {
    const stageName = String(nodeData.stageName ?? "").trim();
    if (!applicationId || !user.tenantId) return didNothing(noApplication);
    if (!stageName) return didNothing("no stage is chosen in the step");
    const { applicationForAutomation, moveApplicationForAutomation } = await import("@/lib/repositories/applications-postgres");
    const actor = await resolveAutomationActor(user, automationId, client);
    const moved = await moveApplicationForAutomation({ id: actor.id, tenantId: user.tenantId, changeSource: user.changeSource }, applicationId, stageName, client as Queryable);
    if ("refused" in moved) return didNothing(moved.refused);
    // Later steps of this run see the new stage.
    const now = await applicationForAutomation(user.tenantId, applicationId, client);
    keepApplication(now);
    return `Moved to ${String(now?.stageName ?? stageName)}`;
  }

  if (type === "share_opportunity" || type === "stop_share_opportunity") {
    const targetId = entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "");
    if (!targetId || !user.tenantId) return didNothing(NO_OPPORTUNITY);
    const requestedUserIds = Array.isArray(nodeData.sharedUserIds) ? (nodeData.sharedUserIds as string[]).filter(Boolean) : [];
    const requestedTeamIds = Array.isArray(nodeData.sharedTeamIds) ? (nodeData.sharedTeamIds as string[]).filter(Boolean) : [];
    const existing = await queryOne<any>(
      'select "sharedUserIds", "sharedTeamIds" from "RecordShare" where "tenantId" = $1 and "recordType" = \'OPPORTUNITY\' and "recordId" = $2',
      [user.tenantId, targetId],
      client,
    );
    const existingUserIds: string[] = existing?.sharedUserIds ?? [];
    const existingTeamIds: string[] = existing?.sharedTeamIds ?? [];
    let sharedUserIds: string[];
    let sharedTeamIds: string[];
    if (type === "share_opportunity") {
      // Additive by design -- a recurring automation (e.g. re-firing on every stage change)
      // must not wipe out sharing a person set up manually via the Share dialog.
      sharedUserIds = [...new Set([...existingUserIds, ...requestedUserIds])];
      sharedTeamIds = [...new Set([...existingTeamIds, ...requestedTeamIds])];
    } else if (requestedUserIds.length || requestedTeamIds.length) {
      // Specific targets given -- remove just those, keep everything else shared.
      sharedUserIds = existingUserIds.filter((id) => !requestedUserIds.includes(id));
      sharedTeamIds = existingTeamIds.filter((id) => !requestedTeamIds.includes(id));
    } else {
      // No targets specified on a stop-share action -- clear all sharing on this record.
      sharedUserIds = [];
      sharedTeamIds = [];
    }
    await execute(
      `insert into "RecordShare" (id, "tenantId", "recordType", "recordId", "sharedUserIds", "sharedTeamIds", "createdBy", "updatedBy", "createdAt", "updatedAt")
       values ($1, $2, 'OPPORTUNITY', $3, $4, $5, $6, $6, $7, $7)
       on conflict ("tenantId", "recordType", "recordId") do update set
         "sharedUserIds" = excluded."sharedUserIds",
         "sharedTeamIds" = excluded."sharedTeamIds",
         "updatedBy" = excluded."updatedBy",
         "updatedAt" = excluded."updatedAt"`,
      [randomUUID(), user.tenantId, targetId, sharedUserIds, sharedTeamIds, user.id, new Date().toISOString()],
      client,
    );
    return;
  }

  if (type === "add_opportunity") {
    const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "");
    if (!leadId) return didNothing(NO_LEAD);
    if (!nodeData.opportunityTypeId) return didNothing("no opportunity type is chosen in the step");
    // B19: an opportunity needs a stage (the column is required, so this step used to fail every
    // run). Use the step's stage when it is one of this type's open stages, else the type's first.
    const stage = await queryOne<{ id: string }>(
      `select s.id from "StageDefinition" s join "OpportunityType" t on t.id = s."opportunityTypeId" and t."tenantId" = s."tenantId"
       where s."tenantId" = $1 and s."opportunityTypeId" = $2 and s."archivedAt" is null
       order by (s.id = $3) desc, s."order" asc limit 1`,
      [user.tenantId, nodeData.opportunityTypeId, String(nodeData.stageId ?? "")],
      client,
    );
    if (!stage) throw new Error("AUTOMATION_OPPORTUNITY_TYPE_HAS_NO_STAGE");
    const now = new Date().toISOString();
    await execute(
      `insert into "Opportunity"
       (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "expectedCloseDate", priority, tags, "ownerId", "createdBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $11, $6, $7, null, $8, '{}', null, $9, $10, $10)`,
      [
        randomUUID(),
        user.tenantId,
        await getObjectId(user, "opportunity", client),
        leadId,
        nodeData.opportunityTypeId,
        nodeData.title ?? "Automation Opportunity",
        nodeData.amount ? Number(nodeData.amount) : null,
        nodeData.priority ?? "MEDIUM",
        user.id,
        now,
        stage.id,
      ],
      client,
    );
    return;
  }

  if (type === "tag_lead" || type === "star_lead" || type === "remove_tag") {
    const targetId = entityType === "LEAD" ? entityId : String(record.leadId ?? "");
    const tagValue = type === "star_lead" ? "STARRED" : String(nodeData.value ?? "").trim();
    if (!targetId) return didNothing(NO_LEAD);
    if (!tagValue) return didNothing("no tag is written in the step");
    const row = await queryOne<any>(
      `select tags from "Lead" where id = $1 and ${user.tenantId ? '"tenantId" = $2' : '"tenantId" is null'} limit 1`,
      user.tenantId ? [targetId, user.tenantId] : [targetId],
      client,
    );
    const tags = Array.isArray(row?.tags) ? row.tags : [];
    const nextTags = type === "remove_tag" ? tags.filter((tag: string) => String(tag) !== tagValue) : [...new Set([...tags, tagValue])];
    await auditedRecordUpdate({ user, automationId, client }, "Lead", targetId, { tags: nextTags });
    return;
  }

  // Real bug found while building the app-backed automation node (Module 16, Phase 3): these
  // two node types have existed in the builder UI's palette and config panel (list picker) for
  // a while, but this file never had a matching branch to actually execute them -- a workflow
  // built with either node silently did nothing at runtime, with no error surfaced anywhere.
  // Reuses crm.ts's own add/removeLeadFromLeadListForTenant rather than writing to
  // LeadListMember directly, so this fires the exact same LEAD_ADDED_TO_LIST automation trigger
  // and audit-log entry the manual "add to list" UI action already does -- not a second,
  // divergent code path. Dynamic import to avoid a circular import (crm.ts imports this file as
  // pgAutomations), the same pattern this file's own call_app_action branch and crm.ts's NBA-
  // widget branch already use.
  if (type === "add_to_list" || type === "remove_from_list") {
    const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "");
    if (!nodeData.listId) return didNothing("no list is chosen in the step");
    if (!leadId || !user.tenantId) return didNothing(NO_LEAD);
    const listId = String(nodeData.listId);
    // In a run: same connection and transaction as the lead writes (a second connection waits on
    // the row lock the run holds). Automations the add triggers start after the run commits.
    if (client && afterCommit) {
      const { addLeadsToStaticListOnClient, removeLeadFromLeadListForTenant: removeOnClient } = await import("@/lib/repositories/lead-lists-postgres");
      const { createAuditLog } = await import("@/lib/server/crm");
      if (type === "add_to_list") {
        const added = await bestEffort(client, "automation_list_add", async (c) => {
          const ids = await addLeadsToStaticListOnClient(user, listId, [leadId], c!);
          if (ids.length) await createAuditLog(user, "UPDATE", "LEAD_LIST", listId, null, null, { addedLeadIds: ids }, c as never);
          return ids;
        });
        if (!added) return didNothing(LIST_REFUSED);
        if (!added.length) return didNothing("the lead is in the list already");
        if (added.length) afterCommit.push(() => runAutomationsForEvent(user, "LEAD_ADDED_TO_LIST", "LEAD", leadId, { id: leadId, leadId, listId }).then(() => undefined));
      } else {
        const removed = await bestEffort(client, "automation_list_remove", async (c) => {
          await removeOnClient(user, listId, leadId, c);
          await createAuditLog(user, "UPDATE", "LEAD_LIST", listId, null, null, { removedLeadId: leadId }, c as never);
          return true;
        });
        if (!removed) return didNothing(LIST_REFUSED);
      }
      return;
    }
    const { addLeadsToLeadListForTenant, removeLeadFromLeadListForTenant } = await import("@/lib/server/crm");
    if (type === "add_to_list") {
      if (!(await addLeadsToLeadListForTenant(user, String(nodeData.listId), [leadId]).then(() => true, () => false))) return didNothing(LIST_REFUSED);
    } else if (!(await removeLeadFromLeadListForTenant(user, String(nodeData.listId), leadId).then(() => true, () => false))) return didNothing(LIST_REFUSED);
    return;
  }

  // Lead scores come from scoring rules only; a saved step of this retired type fails loudly.
  if (type === "increment_score") throw new Error("AUTOMATION_STEP_RETIRED:increment_score");

  if (type === "create_task") {
    const title = String(nodeData.title ?? "Automation task").trim();
    const now = new Date().toISOString();
    const ownerId = String(nodeData.ownerId ?? record.ownerId ?? user.id);
    const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "") || null;
    const opportunityId = entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "") || null;
    const activityId = entityType === "ACTIVITY" ? entityId : String(record.activityId ?? "") || null;
    const caseId = entityType === "CASE" ? entityId : String(record.caseId ?? "") || null;
    await execute(
      `insert into "Task"
       (id, "tenantId", title, description, status, priority, "ownerId", "createdBy", "leadId", "opportunityId", "activityId", "caseId", "dueAt", "reminderAt", "completedAt", "completedBy", metadata, "createdAt", "updatedAt")
       values ($1, $2, $3, $4, 'OPEN', $5, $6, $7, $8, $9, $10, $11, $12, $13, null, null, $14, $15, $15)`,
      [
        randomUUID(),
        user.tenantId,
        title || "Automation task",
        nodeData.description ?? null,
        nodeData.priority ?? "MEDIUM",
        ownerId,
        user.id,
        leadId,
        opportunityId,
        activityId,
        caseId,
        await stepTime(user.tenantId, nodeData.dueAt || null, client),
        await stepTime(user.tenantId, nodeData.reminderAt || null, client),
        // Set off by an AI app's change: what this task starts when it is late waits for a person too.
        { source: "AUTOMATION", entityType, entityId, ...aiOriginMark(), ...entryMark() },
        now,
      ],
      client,
    );
    return;
  }

  if (type === "apply_task_playbook") {
    const playbookId = String(nodeData.playbookId ?? "");
    if (!playbookId) return didNothing("no task playbook is chosen in the step");
    const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "") || null;
    const opportunityId = entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "") || null;
    if (!leadId && !opportunityId) return didNothing("the record has no lead or opportunity");

    const playbook = await queryOne<any>(
      'select id from "TaskPlaybook" where "tenantId" = $1 and id = $2 and "isActive" = true limit 1',
      [user.tenantId, playbookId],
      client,
    );
    if (!playbook) return didNothing("the task playbook was deleted or is turned off");
    const items = await query<any>(
      'select id, title, description, priority, "dueInDays", "assignToRecordOwner" from "TaskPlaybookItem" where "tenantId" = $1 and "playbookId" = $2 order by "itemOrder" asc',
      [user.tenantId, playbookId],
      client,
    );
    if (!items.length) return didNothing("the task playbook has no tasks");

    let recordOwnerId: string | null = null;
    if (opportunityId) {
      const opportunity = await queryOne<{ ownerId: string | null }>('select "ownerId" from "Opportunity" where "tenantId" = $1 and id = $2 limit 1', [user.tenantId, opportunityId], client);
      recordOwnerId = opportunity?.ownerId ?? null;
    }
    if (!recordOwnerId && leadId) {
      const lead = await queryOne<{ ownerId: string | null }>('select "ownerId" from "Lead" where "tenantId" = $1 and id = $2 limit 1', [user.tenantId, leadId], client);
      recordOwnerId = lead?.ownerId ?? null;
    }

    const now = new Date().toISOString();
    const taskIds: string[] = [];
    for (const item of items) {
      const taskId = randomUUID();
      const dueAt = new Date(Date.now() + Number(item.dueInDays ?? 1) * 24 * 60 * 60 * 1000).toISOString();
      const ownerId = item.assignToRecordOwner && recordOwnerId ? recordOwnerId : user.id;
      await execute(
        `insert into "Task"
         (id, "tenantId", title, description, status, priority, "ownerId", "createdBy", "leadId", "opportunityId", "activityId", "dueAt", "reminderAt", "completedAt", "completedBy", metadata, "createdAt", "updatedAt")
         values ($1, $2, $3, $4, 'OPEN', $5, $6, $7, $8, $9, null, $10, null, null, null, $11, $12, $12)`,
        [
          taskId,
          user.tenantId,
          item.title,
          item.description,
          item.priority,
          ownerId,
          user.id,
          leadId,
          opportunityId,
          dueAt,
          { source: "TASK_PLAYBOOK", playbookId, playbookItemId: item.id, ...aiOriginMark(), ...entryMark() },
          now,
        ],
        client,
      );
      taskIds.push(taskId);
    }

    await execute(
      `insert into "TaskPlaybookApplication" (id, "tenantId", "playbookId", "leadId", "opportunityId", "taskIds", "appliedBy", source, "createdAt")
       values ($1, $2, $3, $4, $5, $6, $7, 'AUTOMATION', $8)`,
      [randomUUID(), user.tenantId, playbookId, leadId, opportunityId, jsonbParam(taskIds), user.id, now],
      client,
    );
    return;
  }

  if (["update_task", "assign_task", "reschedule_task", "complete_task"].includes(type)) {
    const targetId = entityType === "TASK" ? entityId : String(record.taskId ?? "");
    if (!targetId) return didNothing("the record has no task");
    const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (type === "assign_task" && nodeData.ownerId) patch.ownerId = nodeData.ownerId;
    if (type === "reschedule_task") {
      if (nodeData.dueAt !== undefined) patch.dueAt = nodeData.dueAt || null;
      if (nodeData.reminderAt !== undefined) patch.reminderAt = nodeData.reminderAt || null;
    }
    if (type === "complete_task") {
      patch.status = "COMPLETED";
      patch.completedAt = new Date().toISOString();
      patch.completedBy = user.id;
    }
    if (type === "update_task") {
      for (const update of Array.isArray(nodeData.updates) ? nodeData.updates as Array<Record<string, unknown>> : []) {
        const field = String(update.field ?? "");
        if (["title", "description", "status", "priority", "ownerId", "dueAt", "reminderAt"].includes(field)) patch[field] = update.value ?? null;
      }
    }
    if (Object.keys(patch).length <= 1) return didNothing(NOTHING_TO_CHANGE);
    await auditedRecordUpdate({ user, automationId, client }, "Task", targetId, patch);
    return;
  }

  if (type === "send_email") {
    const message = await buildSendStepMessage(user, entityType, record, nodeData, client);
    if (!message) return didNothing(currentValuesOf(record) || nodeData.to
      ? "there is no address to send it to, or no message"
      : "there is no address to send it to, or no message. Turn on “Use up-to-date details” in this automation to use the lead's own address");
    // Routed through the same consent/suppression checks every other send path uses
    // (queueCommunicationForTenant) instead of a raw insert -- this node previously
    // inserted 'QUEUED' unconditionally, so an automation (including every Marketing
    // Journey step) could message an opted-out or suppressed recipient. Dynamic import
    // avoids a top-level circular import: communications.ts already imports
    // runAutomationsForEvent from this file.
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    const result = await queueCommunicationForTenant(
      user,
      {
        channel: message.channel,
        recipient: message.recipient,
        subject: message.subject,
        body: message.body,
        mergedFields: message.mergedFields,
        sourceType: "AUTOMATION",
        sourceId: entityId,
        ...messageRecordOf(entityType, entityId, record),
        payload: { automationNode: nodeData.label ?? type, sourceRecord: record },
        // The node's message is written in the builder with no record values merged in.
        expandSnippets: true,
        fallback: message.fallback,
        deliveryControls: message.deliveryControls,
        // P3 WP-3N: an approved template version (catalogue) goes to the Communications intent by id.
        ...(message.template ? { templateId: message.template.id, templateStep: true } : {}),
        // P2 WP-N: when the workspace's email is routed to SES, this step goes through the WORKFLOW
        // intent (enqueueWorkflowSendIntent's entry point) as MARKETING with the workspace's marketing
        // purpose, unless the node declares another category / consent purpose. Ignored on B10.
        // P3 WP-3N: a template step's category is the template version's purpose.
        emailIntent: message.emailIntent,
        // P3 WP-3N: one routed send per run segment, step and record (a retried segment answers the
        // message it already queued). Ignored on the legacy path.
        // P3 WP-3N / WP-3J: routing rules can match on the workflow (a journey runs on its own automation).
        automationId,
        idempotencyKey: user.tenantId && run ? routedSendIdempotencyKey({ tenantId: user.tenantId, automationId, nodeId: String(run.nodeId ?? nodeData.id ?? nodeData.label ?? type), idempotencyBase: run.idempotencyBase, entityType, entityId }) : null,
      },
      client,
    );
    if (run?.contact) { run.contact.sent = !!result && result.status !== "SUPPRESSED"; run.contact.isOut = result?.dispatcher === "COMM_SERVICE"; }
    // P3 WP-3N: the step's throttle / quiet hours on the routed path: run this step again later.
    if (result && result.status === "DEFERRED" && typeof result.deferUntil === "string") {
      return { [STEP_DEFERRAL]: true, until: result.deferUntil, reason: String(result.deferReason ?? "DEFERRED") } satisfies StepDeferral;
    }
    // P3 WP-3N: which step and record sent a routed email (throttle count, wait-for-engagement steps and the
    // delayed fallback after a confirmed failure). In the run's transaction; the outbox row was committed by
    // the intent (P2 WP-N transaction boundary), so a rolled-back segment leaves an unlinked message only.
    if (result && result.dispatcher === "COMM_SERVICE" && result.status === "QUEUED" && result.id && automationId && user.tenantId) {
      await recordAutomationMessageLink(client, {
        tenantId: user.tenantId, outboxId: String(result.id), automationId, nodeId: String(run?.nodeId ?? nodeData.id ?? nodeData.label ?? type),
        entityType, entityId, throttleKey: message.deliveryControls?.throttleKey ?? null, fallback: message.fallback,
      });
    }
    if (!message.template) return undefined;
    return result?.status === "SUPPRESSED" ? `Not sent: ${String(result.refusal ?? "SUPPRESSED")}` : `Template queued: ${message.template.name}`;
  }

  // WhatsApp design step 5: an approved template to the record's lead, stored in the run's transaction.
  if (type === WHATSAPP_STEP) {
    const tenantId = user.tenantId;
    if (!tenantId) return;
    // Dynamic import: it reads communications.ts, which imports this file.
    const { sendTemplateStep } = await import("@/lib/server/whatsapp/automation");
    const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "") || null;
    const idempotencyKey = routedSendIdempotencyKey({ tenantId, automationId, nodeId: String(run?.nodeId ?? nodeData.id ?? type), idempotencyBase: run?.idempotencyBase ?? randomUUID(), entityType, entityId });
    // On an opportunity, the template's opportunity blanks read that opportunity (W13).
    const send = (tx: Queryable) => sendTemplateStep(tx, { tenantId, leadId, opportunityId: entityType === "OPPORTUNITY" ? entityId : isPortalRecord(record) && record.opportunityId ? String(record.opportunityId) : null, portal: isPortalRecord(record) ? portalWords(record.portal as Record<string, unknown>) : null, data: nodeData, idempotencyKey });
    const result = client ? await send(client) : await withTransaction(user, send);
    if ("until" in result) return { [STEP_DEFERRAL]: true, until: result.until.toISOString(), reason: "QUIET_HOURS" } satisfies StepDeferral;
    if (run?.contact) run.contact.sent = result.sent;
    return result.sent ? `Template queued: ${result.template}` : `Not sent: ${result.reason}`;
  }

  if (type === "assign_case" || type === "add_case_comment") {
    // Only meaningful for a case-triggered automation acting on its own triggering case --
    // there's no "related case" concept the way Opportunity has a parent Lead, so unlike
    // assign_owner this has no target/current-record picker.
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    // Dynamic import avoids a top-level circular import: cases-postgres.ts already imports
    // runAutomationsForEvent from this same file (same reasoning as the send_email node's
    // import of communications.ts).
    const cases = await import("@/lib/repositories/cases-postgres");
    if (type === "assign_case") {
      const ownerId = String(nodeData.ownerId ?? "");
      if (!ownerId) return didNothing("no person is chosen in the step");
      const reason = String(nodeData.reason ?? "").trim() || "Assigned by automation";
      await cases.assignCaseToUser(user, entityId, { newOwnerId: ownerId, reason });
      return;
    }
    const body = String(nodeData.body ?? "").trim();
    if (!body) return didNothing("no comment is written in the step");
    await cases.addCommentToCase(user, entityId, { body, isInternal: nodeData.isInternal !== false });
    return;
  }

  // Remaining case automation actions (gap checklist Module 11, item 13). "create_case" is
  // deliberately usable from ANY trigger scope (e.g. a Lead automation opening a case), not
  // just case-scoped ones -- every other node here acts on the triggering Case itself, so they
  // all still guard entityType === "CASE" the same way assign_case/add_case_comment do above.
  if (type === "create_case") {
    const cases = await import("@/lib/repositories/cases-postgres");
    const subject = String(nodeData.subject ?? "").trim() || `Case from automation (${entityType} ${entityId})`;
    // createCaseForTenant owns its transaction and fires the case automations, so in a run it
    // starts after the run commits (a failure was already swallowed; a rolled-back run makes none).
    const create = () => cases.createCaseForTenant(user, {
      subject,
      description: nodeData.description ? String(nodeData.description) : null,
      typeId: nodeData.typeId ? String(nodeData.typeId) : null,
      priorityId: nodeData.priorityId ? String(nodeData.priorityId) : null,
      queueId: nodeData.queueId ? String(nodeData.queueId) : null,
      relatedLeadId: entityType === "LEAD" ? entityId : (record.leadId ? String(record.leadId) : null),
      relatedOpportunityId: entityType === "OPPORTUNITY" ? entityId : (record.opportunityId ? String(record.opportunityId) : null),
      requesterName: record.name ? String(record.name) : (record.title ? String(record.title) : null),
      requesterEmail: record.email ? String(record.email) : null,
      requesterPhone: record.phone ? String(record.phone) : null,
    });
    if (client && afterCommit) afterCommit.push(() => create().then(() => undefined));
    else await create().catch(() => undefined);
    return;
  }

  if (type === "update_case") {
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    const cases = await import("@/lib/repositories/cases-postgres");
    const patch: Record<string, unknown> = {};
    for (const key of ["subject", "description", "typeId", "priorityId", "queueId"] as const) {
      if (nodeData[key] !== undefined && nodeData[key] !== "") patch[key] = nodeData[key];
    }
    if (Object.keys(patch).length === 0) return didNothing(NOTHING_TO_CHANGE);
    await cases.updateCaseForTenant(user, entityId, patch);
    return;
  }

  if (type === "close_case" || type === "reopen_case") {
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    const cases = await import("@/lib/repositories/cases-postgres");
    const statuses = await query<{ id: string; isClosedStatus: boolean }>(
      'select id, "isClosedStatus" from "CaseStatus" where "tenantId" = $1 order by "order" asc',
      [user.tenantId],
      client,
    );
    const target = type === "close_case" ? statuses.find((s) => s.isClosedStatus) : statuses.find((s) => !s.isClosedStatus);
    if (!target) return didNothing(type === "close_case" ? "no case status counts as closed" : "no case status counts as open");
    await cases.updateCaseForTenant(user, entityId, { statusId: target.id });
    if (run?.contact) run.contact.isOut = true;
    return;
  }

  if (type === "escalate_case") {
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    const caseRow = await queryOne<any>('select * from "Case" where "tenantId" = $1 and id = $2', [user.tenantId, entityId], client);
    if (!caseRow?.ownerId) return didNothing("the case has no owner");
    const owner = await queryOne<{ managerId: string | null }>('select "managerId" from "User" where "tenantId" = $1 and id = $2', [user.tenantId, caseRow.ownerId], client);
    const escalateToId = String(nodeData.escalateToId ?? "") || owner?.managerId;
    if (!escalateToId) return didNothing("nobody is chosen in the step, and the owner of the case has no manager");
    await execute('update "Case" set "escalatedAt" = $1, "escalatedToId" = $2 where "tenantId" = $3 and id = $4', [new Date().toISOString(), escalateToId, user.tenantId, entityId], client);
    const { createUserNotification } = await import("@/lib/server/notifications");
    await createUserNotification({
      tenantId: user.tenantId!, userId: escalateToId, title: "Case escalated",
      message: `Case #${caseRow.caseNumber} "${caseRow.subject}" was escalated to you by an automation.`,
      data: { entityType: "CASE", entityId, caseId: entityId },
      category: "CASES",
    }).catch(() => undefined);
    return;
  }

  if (type === "send_case_acknowledgement" || type === "send_case_response") {
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    const caseRow = await queryOne<any>('select * from "Case" where "tenantId" = $1 and id = $2', [user.tenantId, entityId], client);
    if (!caseRow) return didNothing("the case no longer exists");
    const channel = String(nodeData.channel ?? "EMAIL") as "EMAIL" | "WHATSAPP" | "SMS";
    const recipient = channel === "EMAIL" ? caseRow.requesterEmail : caseRow.requesterPhone;
    if (!recipient) return didNothing(channel === "EMAIL" ? "the case has no email address" : "the case has no phone number");
    const body = String(nodeData.body ?? "").trim() || (type === "send_case_acknowledgement"
      ? `We've received your request "${caseRow.subject}" (Case #${caseRow.caseNumber}) and will get back to you shortly.`
      : `Update on Case #${caseRow.caseNumber}: ${caseRow.subject}`);
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    // Best effort: a failed acknowledgement never fails the case automation, and the savepoint
    // keeps its failure from aborting the run's transaction.
    const queued = await bestEffort(client, "case_automation_message", (c) => queueCommunicationForTenant(user, {
      channel, recipient, subject: `Case #${caseRow.caseNumber}: ${caseRow.subject}`, body,
      sourceType: type === "send_case_acknowledgement" ? "CASE_AUTO_ACK" : "CASE_AUTOMATION_RESPONSE",
      sourceId: entityId, entityType: "CASE", entityId, mergedFields: [],
    }, c));
    if (!queued) return didNothing("the message couldn't be sent");
    if (run?.contact) { run.contact.sent = queued.status !== "SUPPRESSED"; run.contact.isOut = queued.dispatcher === "COMM_SERVICE"; }
    return;
  }

  if (type === "pause_case_sla" || type === "resume_case_sla") {
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    const cases = await import("@/lib/repositories/cases-postgres");
    if (type === "pause_case_sla") await cases.pauseCaseSla(user, entityId);
    else await cases.resumeCaseSla(user, entityId);
    return;
  }

  if (type === "apply_case_macro") {
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    const macroId = String(nodeData.macroId ?? "");
    if (!macroId) return didNothing("no macro is chosen in the step");
    const { applyCaseMacro } = await import("@/lib/repositories/case-macros-postgres");
    const refused = await applyCaseMacro(user, entityId, macroId).then(() => null, (error) => (error instanceof Error ? error.message : ""));
    if (refused !== null) return didNothing(({ CASE_MACRO_NOT_FOUND: "the macro no longer exists", CASE_MACRO_INACTIVE: "the macro is turned off", CASE_MACRO_NOT_PERMITTED: "the macro isn't open to the person the automation works as" } as Record<string, string>)[refused] ?? "the macro couldn't be used");
    if (run?.contact) run.contact.isOut = true;
    return;
  }

  if (type === "add_case_to_queue") {
    if (entityType !== "CASE") return didNothing(NOT_A_CASE);
    const queueId = String(nodeData.queueId ?? "");
    if (!queueId) return didNothing("no queue is chosen in the step");
    const cases = await import("@/lib/repositories/cases-postgres");
    await cases.updateCaseForTenant(user, entityId, { queueId });
    return;
  }

  if (type === "notify_user") {
    const written = await execute(
      `insert into "Notification" (id, "tenantId", "userId", title, message, data, "isRead", "createdAt", "readAt")
       select $1, u."tenantId", u.id, $4, $5, $6::jsonb, false, $7::timestamptz, null from "User" u where u."tenantId" = $2 and u.id = $3`,
      [
        randomUUID(),
        user.tenantId,
        String(nodeData.userId ?? user.id),
        nodeData.title ?? "Automation notification",
        nodeData.message ?? `${entityType} ${entityId} matched an automation rule.`,
        { entityType, entityId, automationNode: nodeData.label ?? type },
        new Date().toISOString(),
      ],
      client,
    );
    if (written === 0) return didNothing("the person to tell isn't there any more");
    return;
  }

  // A top-level "wait for the response" webhook never gets here: executeAutomationWorkflow pauses
  // before it and runAutomationInSegments makes the call with no transaction open. It does get
  // here inside "Run another automation" (the sub-automation runs within the parent's step, so it
  // can't pause): the call is made in place -- still safeOutboundFetch, still at most 10 s -- and
  // a failure stops the run without rolling back the earlier steps (AutomationRunStoppedError).
  if (type === "webhook") {
    if (!String(nodeData.url ?? "").trim()) return didNothing("no address is written in the step");
    const payload = await buildAutomationWebhookPayload(user, entityType, entityId, record, nodeData, client);
    // "Send in the background": the delivery row is written on the run's transaction (nothing is
    // sent if the run rolls back); the outbox worker sends it after commit and retries. The run
    // carries on.
    if (webhookDeliveryMode(nodeData) === "background") {
      if (!user.tenantId) return;
      const { enqueueAutomationWebhookDelivery } = await import("@/lib/server/webhook-outbox");
      const deliveryId = await enqueueAutomationWebhookDelivery({
        tenantId: user.tenantId, automationId, executionId: run?.executionId ?? null, nodeId: run?.nodeId ?? null,
        url: String(nodeData.url).trim(), method: webhookMethod(nodeData), payload,
      }, client);
      return `Queued for background delivery (${deliveryId})`;
    }
    const attempt = await callAutomationWebhook(automationWebhookRequest(nodeData, payload, `${run?.idempotencyBase ?? randomUUID()}:${run?.nodeId ?? "webhook"}`));
    if (!attempt.ok) throw new AutomationRunStoppedError(attempt.code ?? "AUTOMATION_WEBHOOK_FAILED");
    return `HTTP ${attempt.status}`;
  }

  // App-backed automation action node. nodeData.input values are static by default; a value
  // that is exactly "{{some.path}}" (a full-string match, not an in-string substitution) is
  // resolved against the triggering record via valueAtPath instead -- full-match rather than
  // partial-string templating avoids the JSON-escaping class of bug a raw string .replace()
  // would have here (a record value containing a `"` or `\` could otherwise corrupt the
  // outbound JSON body).
  if (type === "call_app_action") {
    if (!nodeData.appId || !nodeData.actionKey || !user.tenantId) return didNothing("no app action is chosen in the step");
    const rawInput = (nodeData.input && typeof nodeData.input === "object" ? nodeData.input : {}) as Record<string, unknown>;
    const resolvedInput: Record<string, unknown> = {};
    const lead = currentValuesOf(record)?.lead ?? (entityType === "LEAD" ? record : (record.lead as Record<string, any> | null | undefined) ?? null);
    const opportunity = currentValuesOf(record)?.opportunity ?? (entityType === "OPPORTUNITY" ? record : null);
    const phoneTokens = await recordPhoneTokens(user.tenantId, { lead, opportunity, ownerId: automationOwnerId(entityType, record, lead, opportunity) }, { defaultFormat: isPhoneFormat(nodeData.phoneFormat) ? nodeData.phoneFormat : "DASHED", client });
    for (const [key, value] of Object.entries(rawInput)) {
      const match = typeof value === "string" ? value.match(/^\{\{\s*(.+?)\s*\}\}$/) : null;
      const path = match?.[1];
      if (path && Object.prototype.hasOwnProperty.call(phoneTokens, path)) { resolvedInput[key] = phoneTokens[path]; continue; }
      resolvedInput[key] = path ? valueAtPath(record, path) : value;
      if (path && /(^|\.)phone$/.test(path) && isPhoneFormat(nodeData.phoneFormat)) {
        // A number that still needs review can't be formatted: it is sent as stored (as phoneTokenSet
        // does for {{lead.phone}}), and the step goes on. It used to throw and stop the run here.
        try { resolvedInput[key] = formatPhone(resolvedInput[key], nodeData.phoneFormat); } catch { /* sent as stored */ }
      }
    }
    // Dynamic import to avoid a circular import -- marketplace-postgres.ts imports
    // createAuditLog from crm.ts, which itself imports this file (same pattern crm.ts's own
    // NBA-widget branch uses to reach back into next-best-action.ts).
    const { invokeAppAction } = await import("@/lib/repositories/marketplace-postgres");
    const answer = await invokeAppAction(user, String(nodeData.appId), String(nodeData.actionKey), resolvedInput, automationId).catch(() => null);
    if (!answer) return "The app couldn't be asked";
    if (answer.status !== "FAILED") return "The app answered";
    const refusal = String(answer.errorMessage ?? "");
    // Refused before the app was asked, or by the app itself.
    if (refusal === "App is not installed for this workspace") return didNothing("the app isn't installed any more");
    if (refusal === "This app has not been granted automations write access") return didNothing("the app may not be used by automations");
    if (refusal.startsWith("App has no webhook URL")) return didNothing("the app is suspended, or has no address");
    if (refusal.startsWith("Unknown or inactive action")) return didNothing("the app no longer has this action");
    if (refusal.startsWith("Missing required input")) return didNothing(`the app needs a value that is empty: ${refusal.slice(refusal.indexOf(":") + 1).trim().slice(0, 150)}`);
    return `The app didn't do it: ${refusal.slice(0, 150)}`;
  }

  if (type === "run_automation") {
    const targetId = String(nodeData.targetAutomationId ?? "");
    if (!targetId || !user.tenantId) return didNothing("no automation is chosen in the step");
    // Cycle guard: visitedAutomationIds carries every automation already running in this
    // call chain (seeded with the top-level automation's own id in executeAutomationWorkflow,
    // extended here before recursing). A->B->A silently no-ops on the repeat visit rather
    // than recursing until the stack blows up -- matches this file's existing convention of
    // quietly skipping an action when its target can't be resolved (see share_opportunity,
    // clear_field, change_stage above) rather than throwing and failing the whole execution.
    if (visitedAutomationIds?.has(targetId)) return didNothing("that automation is running already");
    const targetAutomation = await queryOne<any>(
      'select id, name, trigger, workflow, "isActive" from "AutomationV2" where id = $1 and "tenantId" = $2 and "deletedAt" is null and "isActive" = true',
      [targetId, user.tenantId],
      client,
    );
    if (!targetAutomation) return didNothing("that automation was deleted or is turned off");
    const nextVisited = new Set(visitedAutomationIds ?? []);
    nextVisited.add(targetId);
    const startedAt = new Date().toISOString();
    const log = await executeAutomationWorkflow(user, targetAutomation, entityType, entityId, record, "LIVE", {
      client,
      visitedAutomationIds: nextVisited,
      afterCommit,
      run: { executionId: run?.executionId ?? null, idempotencyBase: `${run?.idempotencyBase ?? randomUUID()}:${targetId}`, counted: run?.counted, retry: run?.retry },
    });
    const waiting = log.some((step) => step.status === "WAITING");
    await execute(
      `insert into "AutomationExecution"
        (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, null)`,
      [randomUUID(), user.tenantId, targetAutomation.id, waiting ? "WAITING" : "COMPLETED", entityType, entityId, { subAutomation: true }, { steps: log }, targetAutomation.workflow, startedAt, waiting ? null : new Date().toISOString()],
      client,
    );
    return;
  }

  // A step type with no handler fails the run; it must never "complete" having done nothing.
  throw new Error(`AUTOMATION_STEP_NOT_IMPLEMENTED:${type}`);
}

// Where a waiting step keeps the AI app whose change set the run off (ai-origin.ts). Taken out again before the run
// goes on, so no condition, message or webhook ever sees it.
export const AI_HOLD = "__aiHold" as const;
/** The same for an entry that nobody proved with a code (entry-origin.ts). `held`: the row waits for the decision in "HeldContact". */
export const ENTRY_HOLD = "__entryHold" as const;
const aiOriginMark = () => { const origin = currentAiOrigin(); return origin ? { aiOrigin: keptOrigin(origin) } : {}; };

/** Steps that write to somebody or call them, or make the CRM do so. Webhooks and apps are outside addresses: not ours to hold. */
export const CONTACT_STEPS: ReadonlySet<string> = new Set([
  "send_email", WHATSAPP_STEP, "call_with_voice_bot", "send_case_acknowledgement", "send_case_response", "apply_case_macro",
  // A closed case asks the customer for a rating.
  "close_case",
  // The portal tells an applicant about a new stage, and about a fee that begins there.
  "change_stage", "change_application_stage",
]);

/** What the steps after a bot call read when a person declined it. */
export const DECLINED_BOT_CALL = { id: null, status: "BLOCKED", outcome: "BLOCKED", blockedReason: "DECLINED" };

/** Whether this step would contact somebody now. One that has nothing to send or nobody to call runs as it always did, and says so. */
async function contactsSomebody(user: TenantUser, entityType: string, entityId: string, record: Record<string, unknown>, nodeData: Record<string, unknown>, client?: Queryable): Promise<boolean> {
  const type = String(nodeData.type ?? "");
  if (!CONTACT_STEPS.has(type) || !user.tenantId) return false;
  if (type === "send_email") return !!(await buildSendStepMessage(user, entityType, record, nodeData, client).catch(() => null));
  if (type === "apply_case_macro") return entityType === "CASE" && !!(await queryOne(`select id from "CaseMacro" where "tenantId" = $1 and id = $2 and not "isInternalNote" and channel is not null`, [user.tenantId, String(nodeData.macroId ?? "")], client));
  if (["send_case_acknowledgement", "send_case_response", "close_case"].includes(type)) return entityType === "CASE";
  if (type === "change_stage" || type === "change_application_stage") {
    const { toldByPortal } = await import("@/lib/server/portals/payments/stage-move");
    const applicationId = entityType === "APPLICATION" ? entityId : isPortalRecord(record) ? String(record.applicationId ?? "") : "";
    const id = type === "change_stage" ? (entityType === "OPPORTUNITY" ? entityId : String(record.opportunityId ?? "")) : applicationId;
    return !!id && toldByPortal(client, user.tenantId, type === "change_stage" ? { opportunityId: id } : { applicationId: id });
  }
  const about = await heldAbout(user.tenantId, entityType, entityId, record, client);
  return about.recordType === "LEAD" && !!(await queryOne(`select id from "Lead" where "tenantId" = $1 and id = $2 and coalesce(phone, '') <> ''`, [user.tenantId, about.recordId], client));
}

/** The person a run is about: everything one change would send them is asked for together. */
async function heldAbout(tenantId: string, entityType: string, entityId: string, record: Record<string, unknown>, client?: Queryable): Promise<{ recordType: string; recordId: string }> {
  const opportunityId = entityType === "OPPORTUNITY" ? entityId : record.opportunityId ?? record.relatedOpportunityId;
  const leadId = entityType === "LEAD" ? entityId : record.leadId ?? record.relatedLeadId
    ?? (opportunityId ? (await queryOne<{ leadId: string | null }>(`select "leadId" from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, String(opportunityId)], client))?.leadId : null);
  return leadId ? { recordType: "LEAD", recordId: String(leadId) } : { recordType: entityType, recordId: entityId };
}

/** Whether this step's email went out on an earlier try of the same queued run: on the routed path it isn't part of the run's transaction. */
async function sentBefore(client: Queryable, key: Parameters<typeof routedSendIdempotencyKey>[0]): Promise<boolean> {
  const { storedIntentIdempotencyKey } = await import("@/lib/server/comm-send-intent");
  return !!(await queryOne(`select id from "CommunicationOutbox" where "tenantId" = $1 and "idempotencyKey" = $2 and status <> 'SUPPRESSED'`, [key.tenantId, storedIntentIdempotencyKey("WORKFLOW", routedSendIdempotencyKey(key))], client));
}
/** What became of a counted message or call: none went out, so it is given back; or it is out for good, and a rollback gives nothing back. */
async function settleCount(run: AutomationRunRef, taken: EntryTaken, { sent, isOut }: StepContact) {
  if (sent !== false && !isOut) return;
  const at = run.counted?.indexOf(taken) ?? -1;
  if (at >= 0) run.counted!.splice(at, 1);
  if (sent === false) await giveBackEntry(taken);
}

async function scheduleAutomationResume(
  user: TenantUser,
  automation: any,
  entityType: string,
  entityId: string,
  record: Record<string, unknown>,
  resumeNodeIds: string[],
  runAt: Date,
  waitingNodeId: string,
  client?: Queryable,
  // HELD: nobody's turn until a person confirms it. The worker takes PENDING rows only.
  status: "PENDING" | "HELD" = "PENDING",
  heldEntry?: EntryOrigin,
) {
  const id = randomUUID(), origin = currentAiOrigin(), entry = heldEntry ? { ...heldEntry, held: true } : currentEntryOrigin();
  await execute(
    `insert into "AutomationQueue"
      (id, "tenantId", "userId", "automationId", "entityType", "entityId", record, "resumeNodeIds", "waitingNodeId", status, "runAt", attempts, "lastError", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $12, $10, 0, null, $11, $11)`,
    [id, user.tenantId, user.id, automation.id, entityType, entityId, jsonbParam(origin || entry ? { ...record, ...(origin ? { [AI_HOLD]: origin } : {}), ...(entry ? { [ENTRY_HOLD]: entry } : {}) } : record), jsonbParam(resumeNodeIds), waitingNodeId, runAt.toISOString(), new Date().toISOString(), status],
    client,
  );
  return id;
}

// "Call with voice bot" (voice bot plan wave F): queues a bot call to the record's phone. With
// "wait for the outcome", the next steps run once the call and its retries are over (or after
// the longest wait), and can branch on voiceBotCall.outcome; otherwise they run straight away.
async function startVoiceBotCallStep(
  user: TenantUser, automation: any, entityType: string, entityId: string, record: Record<string, unknown>,
  nodeData: Record<string, unknown>, nextNodeIds: string[], nodeId: string, client?: Queryable,
) {
  const tenantId = user.tenantId as string;
  const waitFor = nodeData.waitForOutcome === true && nextNodeIds.length > 0;
  const days = Math.min(14, Math.max(1, Number(nodeData.maxWaitDays) || 3));
  const queueId = waitFor ? await scheduleAutomationResume(user, automation, entityType, entityId, record, nextNodeIds, new Date(Date.now() + days * 86_400_000), nodeId, client) : null;
  const opportunityId = entityType === "OPPORTUNITY" ? entityId : typeof record.opportunityId === "string" ? record.opportunityId : null;
  const leadId = entityType === "LEAD" ? entityId : typeof record.leadId === "string" ? record.leadId : null;
  const { queueVoiceBotCallAsSystem } = await import("@/lib/server/voice-bot-calls");
  const result = await queueVoiceBotCallAsSystem(tenantId, String(nodeData.botId ?? ""), opportunityId ? { opportunityId } : { leadId }, {
    trigger: "AUTOMATION", startedBy: user.id, automationQueueId: queueId,
  });
  // Not called at all: carry on now (the wait row may not be committed yet for the bot calls code to see).
  if (result.reason && queueId) {
    await execute(
      `update "AutomationQueue" set "runAt" = now(), record = coalesce(record, '{}'::jsonb) || $2::jsonb, "updatedAt" = now() where id = $1`,
      [queueId, JSON.stringify({ voiceBotCall: { id: result.callId, botId: nodeData.botId ?? null, status: "BLOCKED", outcome: "BLOCKED", blockedReason: result.reason } })],
      client,
    );
  }
  return { waiting: waitFor, reason: result.reason, callId: result.callId };
}

// "activity.<field>" (valueAtPath's existing entity-prefix convention) always means the
// specific Activity that fired this trigger -- there was no way at all to reference "the
// lead's most recent activity" from a Lead- or Opportunity-triggered automation, since only
// the triggering row itself was ever reachable. Enriching `record` once, up front, lets
// valueAtPath resolve "leadActivity.<field>" via its ordinary generic-object-path lookup with
// no changes to the (deeply, synchronously, recursively used) condition evaluator itself.
async function attachLatestLeadActivity(user: TenantUser, entityType: string, entityId: string, record: Record<string, unknown>, client?: Queryable) {
  const leadId = entityType === "LEAD" ? entityId : String(record.leadId ?? "");
  if (!leadId || !user.tenantId) return record;
  const latest = await queryOne<any>(
    `select * from "Activity" where "tenantId" = $1 and "leadId" = $2 and ${notFirstCaptureSql("outcome")} order by "createdAt" desc limit 1`,
    [user.tenantId, leadId],
    client,
  );
  // Added in place (the caller made its own copy): a copy would lose the hidden current values.
  return Object.assign(record, { leadActivity: latest ?? null });
}

export async function executeAutomationWorkflow(
  user: TenantUser,
  automation: any,
  entityType: string,
  entityId: string,
  record: Record<string, unknown>,
  mode: "LIVE" | "TEST",
  options: { startNodeIds?: string[]; resumeJobId?: string; client?: Queryable; visitedAutomationIds?: Set<string>; afterCommit?: AfterCommitTasks; segment?: { pause: PendingWebhookCall | null }; visitedNodeIds?: Set<string>; run?: AutomationRunRef; confirmedWait?: boolean; releasedEntry?: boolean } = {},
) {
  const visitedAutomationIds = options.visitedAutomationIds ?? new Set<string>([automation.id]);
  // Everything this run writes (record fields, activities, tasks, messages) is shown as made by
  // this automation or journey, not by the user it runs under.
  user = { ...user, changeSource: (await automationChangeSource(user.tenantId, automation, options.client)) ?? user.changeSource ?? null, newOptions: undefined } as typeof user;
  const run: AutomationRunRef = options.run ?? { executionId: null, idempotencyBase: randomUUID() };
  // Started by another automation, the record may carry that one's values: this one's own setting decides.
  record = user.tenantId && usesCurrentValues(entityType, automation.workflow, record)
    ? await withCurrentValues(user.tenantId, entityType, entityId, record, options.client)
    : { ...record };
  record = await attachLatestLeadActivity(user, entityType, entityId, record, options.client);
  // Typed phone values in conditions are converted once, so every evaluator below sees stored-format values.
  const workflow = normalizePhoneConditionValues(automation.workflow ?? {}, await getTenantPhoneCountry(user.tenantId, options.client)) as { nodes?: any[]; edges?: any[]; config?: Record<string, unknown> };
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const edges = Array.isArray(workflow.edges) ? workflow.edges : [];
  const config = (workflow.config ?? {}) as Record<string, unknown>;
  const timeZone = await conditionTimeZone(user.tenantId, workflow, options.client);
  const exitConditions = Array.isArray(config.exitConditions) ? config.exitConditions : [];
  const exitLogic = String(config.exitConditionLogic ?? "OR").toUpperCase();
  if (exitConditions.length > 0) {
    const checks = exitConditions.map((condition) => automationConditionMatches(record, condition as Record<string, unknown>, timeZone));
    const shouldExit = exitLogic === "AND" ? checks.every(Boolean) : checks.some(Boolean);
    if (shouldExit) {
      return [{
        node: "__workflow_exit__",
        type: "exit_condition",
        action: "Workflow exit condition",
        status: "STOPPED",
        result: exitLogic,
        timestamp: new Date().toISOString(),
      }];
    }
  }
  const firstNode = nodes.find((node) => node.data?.type === "trigger") ?? nodes[0];
  const queue = options.startNodeIds?.length ? [...options.startNodeIds] : firstNode ? [firstNode.id] : [];
  // Carried across the segments of one run, so a step that ran before a "wait" webhook doesn't
  // run again after it.
  const visited = options.visitedNodeIds ?? new Set<string>();
  const log: Array<Record<string, unknown>> = [];
  const maxSteps = Math.max(1, Math.min(500, Number(config.maxStepsPerRun ?? 100)));
  // Set off by an AI app's change, in a workspace where that may not contact anybody by itself (SVC-10).
  const aiOrigin = mode === "LIVE" ? await contactWaitsFor(user.tenantId, null, options.client) : null;
  // A held step that a person confirmed: what comes after it ran when the run passed it.
  const onlyThisStep = mode === "LIVE" && (currentAiOrigin()?.only === true || currentEntryOrigin()?.only === true);
  // Set off by an entry that nobody proved with a code: each message and call counts against the day's number (ATK-03).
  const entry = mode === "LIVE" && user.tenantId ? currentEntryOrigin() : null;
  const inTx = <T,>(work: (client: Queryable) => Promise<T>) => (options.client ? work(options.client) : withTransaction(user, work));
  /** Keeps a step for a person's decision; its queue row is made only when it has to wait. */
  const ask = async (origin: AiOrigin, nodeId: string, data: Record<string, unknown>, waits: string[] | null) => inTx(async (client) => {
    const tenantId = user.tenantId as string;
    let queueId = "";
    const decision = await askPerson(tenantId, origin, await heldAbout(tenantId, entityType, entityId, record, client), async (): Promise<HeldItem> => {
      queueId = await scheduleAutomationResume(user, automation, entityType, entityId, record, [nodeId], new Date(), nodeId, client, "HELD");
      return { kind: "STEP", queueId, automationId: String(automation.id), nodeId, step: String(data.type), run: origin.run ?? null, waits };
    }, client, stepKey(String(automation.id), nodeId, data));
    if (typeof decision === "object") options.afterCommit?.push(decision.tell);
    return { decision, queueId };
  });
  /**
   * Counts one message or call of an unproven entry, or keeps the step for the workspace's admins when the day's number is
   * reached. Counted on a connection of its own: the day's row is never locked for as long as this run takes.
   */
  const countOrHold = async (origin: EntryOrigin, nodeId: string, data: Record<string, unknown>, waits: string[] | null): Promise<{ taken: EntryTaken | null } | { queueId: string }> => inTx(async (client) => {
    const tenantId = user.tenantId as string, step = String(data.type), kind = entryKindOf(step);
    if (run.retry && step === "send_email" && await sentBefore(client, { tenantId, automationId: automation.id ?? null, nodeId, idempotencyBase: run.idempotencyBase, entityType, entityId })) return { taken: null };
    const taken = await takeEntry(tenantId, kind, { reader: client });
    if (taken) { run.counted?.push(taken); return { taken }; }
    const about = await heldAbout(tenantId, entityType, entityId, record, client), opportunityId = entityType === "OPPORTUNITY" ? entityId : record.opportunityId ?? record.relatedOpportunityId;
    const queueId = await scheduleAutomationResume(user, automation, entityType, entityId, record, [nodeId], new Date(), nodeId, client, "HELD", origin);
    await holdContact(client, {
      tenantId, origin, kind, what: "STEP", queueId, leadId: about.recordType === "LEAD" ? about.recordId : null, opportunityId: opportunityId ? String(opportunityId) : null,
      payload: { ...about, queueId, automationId: String(automation.id), nodeId, step, run: origin.run ?? null, waits },
    });
    options.afterCommit?.push(() => tellAdmins(tenantId, kind));
    return { queueId };
  });

  while (queue.length > 0) {
    if (log.length >= maxSteps) {
      log.push({
        node: "__step_cap__",
        type: "guard",
        action: "Step cap reached",
        status: "STOPPED",
        result: maxSteps,
        timestamp: new Date().toISOString(),
      });
      break;
    }
    const nodeId = queue.shift()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    const node = nodes.find((item) => item.id === nodeId);
    if (!node) continue;
    // Confirmed as a call whose outcome the run waits for, so it is one, whatever was published since.
    const nodeData = (options.confirmedWait && nodeId === options.startNodeIds?.[0] && node.data?.type === "call_with_voice_bot" ? { ...node.data, waitForOutcome: true } : node.data ?? {}) as Record<string, unknown>;
    const nodeType = String(nodeData.type ?? "step");
    const stepLog: Record<string, unknown> = {
      node: node.id,
      type: nodeType,
      // The first step's own label is the trigger it was made with, not the one chosen since.
      action: (nodeType === "trigger" ? (automation.trigger as Record<string, unknown> | undefined)?.type : null) ?? nodeData.label ?? nodeType,
      status: "COMPLETED",
      timestamp: new Date().toISOString(),
    };

    const branchTypes = ["condition", "if_else", "compare", "multi_if_else", "split_test"];
    // Released by an admin, or confirmed after an AI change: nothing asks or counts a second time.
    const isReleased = onlyThisStep || (options.confirmedWait === true && nodeId === options.startNodeIds?.[0]);
    const asksPerson = !!aiOrigin && !(isReleased && options.releasedEntry), counts = !!entry && !isReleased;
    const contacts = (asksPerson || counts) && !!user.tenantId && await contactsSomebody(user, entityType, entityId, record, { id: node.id, ...nodeData }, options.client);
    const nextNodeIds = contacts ? automationNextEdges(edges, node.id, record, nodeData, undefined, timeZone).map((edge) => edge.target) : [];
    const needsOutcome = nodeType === "call_with_voice_bot" && nodeData.waitForOutcome === true && nextNodeIds.length > 0 && !onlyThisStep;
    const asked = contacts && asksPerson ? await ask(aiOrigin!, String(node.id), nodeData, needsOutcome ? nextNodeIds : null) : null;
    // What a person confirmed isn't counted.
    const gate = contacts && counts && !asked ? await countOrHold(entry!, String(node.id), nodeData, needsOutcome ? nextNodeIds : null) : null;
    const taken = gate && "taken" in gate ? gate.taken : null, contact: StepContact = {};
    if (gate && "queueId" in gate) {
      // As above an AI request: the run goes on without it, and only what asks for a call's outcome waits with it.
      stepLog.status = "WAITING";
      stepLog.result = "Waiting for an admin: today's limit for entries without a code is reached";
      stepLog.heldStep = gate.queueId;
      if (!needsOutcome) queue.push(...nextNodeIds);
    } else if (asked && asked.decision !== "GO") {
      // The run goes on without the message, as it does after one that couldn't be sent. Only a bot call whose outcome
      // the next steps ask for keeps them waiting; declined, it reads as one that wasn't made.
      if (asked.decision === "DECLINED") {
        stepLog.status = "DECLINED";
        stepLog.result = "Not sent: the messages of this run were declined";
        if (needsOutcome) record.voiceBotCall = { ...DECLINED_BOT_CALL, botId: nodeData.botId ?? null };
      } else {
        stepLog.status = "WAITING";
        stepLog.result = "Waiting for a person's confirm";
        stepLog.heldStep = asked.queueId;
      }
      if (asked.decision === "DECLINED" || !needsOutcome) queue.push(...nextNodeIds);
    } else if (nodeType === "stop") {
      stepLog.status = "STOPPED";
      stepLog.reason = nodeData.reason ?? null;
    } else if (branchTypes.includes(nodeType)) {
      const splitKey = splitTestKey({ automationId: automation.id ?? null, entityType, entityId, nodeId: node.id });
      const nextEdges = automationNextEdges(edges, node.id, record, nodeData, splitKey, timeZone);
      stepLog.result = automationBranchLabelForNode(record, nodeData, edges.filter((edge) => edge.source === node.id).length, splitKey, timeZone);
      queue.push(...nextEdges.map((edge) => edge.target));
    } else if (nodeType === WAIT_FOR_ENGAGEMENT_NODE) {
      // P3 WP-3N "wait for engagement": waits until the record opens / clicks an email this automation sent
      // (woken by the durable engagement processor, automation-engagement.ts), else takes the other branch at
      // the deadline. TEST runs don't wait: they follow the "No engagement" branch.
      const config = waitStepConfig(nodeData);
      const outgoing = edges.filter((edge) => edge.source === node.id);
      if (mode !== "LIVE") {
        stepLog.status = "TEST_WAIT_SKIPPED";
        queue.push(...waitBranchEdges(outgoing, false).map((edge) => edge.target));
      } else {
        const now = new Date();
        const outcome = waitOutcome(record, node.id, config, now);
        // The message it waits for may itself wait for a person: then this step does too, and its time starts with the
        // confirm. Declined, nobody can open it.
        const origin = currentAiOrigin();
        const isItsEmail = (item: HeldItem) => item.kind === "STEP" && item.automationId === String(automation.id) && item.step === "send_email" && (!config.sendNodeId || item.nodeId === config.sendNodeId)
          && String(nodes.find((entry) => entry.id === item.nodeId)?.data?.channel ?? "EMAIL").toUpperCase() === "EMAIL";
        const asked = outcome.kind === "START" && origin?.run && user.tenantId ? await inTx((client) => messageDecision(user.tenantId as string, origin, isItsEmail, client)) : null;
        // The same for a message above the day's number of unproven entries.
        const heldWith = outcome.kind === "START" && !asked && entry?.run ? await inTx(async (client) => {
          const tenantId = user.tenantId as string, about = await heldAbout(tenantId, entityType, entityId, record, client);
          const held = await heldOfRun(client, tenantId, entry.run!, about.recordType === "LEAD" ? about.recordId : null, (step) => isItsEmail({ kind: "STEP", run: null, ...step }));
          if (!held?.isWaiting) return held && "DROPPED";
          const queueId = await scheduleAutomationResume(user, automation, entityType, entityId, record, [node.id], new Date(), node.id, client, "HELD", entry);
          await waitWithHeld(client, tenantId, held.id, { queueId, automationId: String(automation.id), nodeId: String(node.id), step: nodeType, waits: waitBranchEdges(outgoing, false).map((edge) => edge.target) });
          return { queueId };
        }) : null;
        if (heldWith && heldWith !== "DROPPED") {
          stepLog.status = "WAITING";
          stepLog.result = "Waiting for an admin: the message before it waits";
          stepLog.heldStep = heldWith.queueId;
        } else if (asked === "DECLINED" || heldWith === "DROPPED") {
          stepLog.result = "No engagement";
          queue.push(...waitBranchEdges(outgoing, false).map((edge) => edge.target));
        } else if (origin && asked) {
          stepLog.status = "WAITING";
          stepLog.result = "Waiting for a person's confirm";
          stepLog.heldStep = (await ask(origin, String(node.id), nodeData, waitBranchEdges(outgoing, false).map((edge) => edge.target))).queueId;
        } else if (outcome.kind === "ENGAGED" || outcome.kind === "TIMED_OUT") {
          const engaged = outcome.kind === "ENGAGED";
          stepLog.result = engaged ? "Engaged" : "No engagement";
          queue.push(...waitBranchEdges(outgoing, engaged).map((edge) => edge.target));
        } else {
          const waits = { ...((record.__engagementWaits as Record<string, WaitState> | undefined) ?? {}) };
          waits[node.id] = { since: waits[node.id]?.since ?? now.toISOString(), deadline: outcome.deadline.toISOString() };
          stepLog.status = "WAITING";
          stepLog.runAt = outcome.deadline.toISOString();
          stepLog.resumeNodeIds = [node.id];
          if (user.tenantId) await scheduleAutomationResume(user, automation, entityType, entityId, { ...record, __engagementWaits: waits }, [node.id], outcome.deadline, node.id, options.client);
        }
      }
    } else if (["delay", "wait", "wait_until_activity"].includes(nodeType)) {
      const nextNodeIds = automationNextEdges(edges, node.id, record, nodeData, undefined, timeZone).map((edge) => edge.target);
      if (nodeType === "wait_until_activity" && mode === "LIVE") {
        const satisfied = await automationWaitUntilActivitySatisfied(user, entityType, entityId, record, nodeData, options.client);
        stepLog.result = satisfied;
        if (satisfied) {
          queue.push(...nextNodeIds);
          log.push(stepLog);
          continue;
        }
      }
      const waitConfig = nodeType === "wait_until_activity" && nodeData.timeoutDuration
        ? { ...nodeData, duration: nodeData.timeoutDuration, unit: nodeData.timeoutUnit ?? nodeData.unit }
        : nodeData;
      const runAt = await automationDelayDate(waitConfig, user.tenantId);
      stepLog.status = mode === "LIVE" ? "WAITING" : "TEST_WAIT_SKIPPED";
      const resumeNodeIds = nodeType === "wait_until_activity" && String(nodeData.timeoutAction ?? "continue") === "exit" ? [] : nextNodeIds;
      stepLog.resumeNodeIds = resumeNodeIds;
      stepLog.runAt = runAt.toISOString();
      if (mode === "LIVE" && resumeNodeIds.length > 0 && user.tenantId) {
        await scheduleAutomationResume(user, automation, entityType, entityId, record, resumeNodeIds, runAt, node.id, options.client);
      } else if (mode === "TEST") {
        queue.push(...resumeNodeIds);
      }
    } else if (nodeType === "call_with_voice_bot") {
      // What comes after a confirmed step that its run didn't wait for is done already.
      const nextNodeIds = onlyThisStep ? [] : automationNextEdges(edges, node.id, record, nodeData, undefined, timeZone).map((edge) => edge.target);
      if (mode === "LIVE" && user.tenantId) {
        const started = await startVoiceBotCallStep(user, automation, entityType, entityId, record, nodeData, nextNodeIds, node.id, options.client);
        stepLog.result = started.reason ? `Not called (${started.reason})` : "Call queued";
        // Queued outside this transaction, so it is made whatever becomes of the run.
        if (taken) await settleCount(run, taken, { sent: !started.reason, isOut: true });
        if (started.waiting) {
          stepLog.status = "WAITING";
          stepLog.resumeNodeIds = nextNodeIds;
        } else {
          queue.push(...nextNodeIds);
        }
      } else {
        stepLog.status = "TEST_WAIT_SKIPPED";
        queue.push(...nextNodeIds);
      }
    } else if (nodeType === "webhook" && mode === "LIVE" && options.segment && webhookDeliveryMode(nodeData) === "wait" && String(nodeData.url ?? "").trim()) {
      // Stop here. The run commits what it did so far, then the call is made with no transaction
      // open; the remaining queue and this step's next steps continue if the call succeeds.
      stepLog.status = "CALLING";
      log.push(stepLog);
      const nextNodeIds = automationNextEdges(edges, node.id, record, nodeData, undefined, timeZone).map((edge) => edge.target);
      options.segment.pause = { nodeId: node.id, nodeData, resumeNodeIds: [...new Set([...queue, ...nextNodeIds])], remainingNodeIds: [...new Set(queue)] };
      return log;
    } else {
      if (mode === "LIVE") {
        try {
          const origin = currentAiOrigin();
          // Named in a window that a person confirmed.
          const outcome = await withAiOrigin((asked || (isReleased && options.releasedEntry)) && origin ? { ...origin, released: true } : null, () => executeAutomationAction(user, entityType, entityId, record, nodeData, String((automation.trigger as Record<string, unknown> | undefined)?.type ?? "AUTOMATION"), options.client, visitedAutomationIds, automation.id ?? null, options.afterCommit, { ...run, nodeId: node.id, ...(taken ? { contact } : {}) }));
          const nothing = isStepDeferral(outcome) ? null : reasonForNothing(outcome);
          if (taken) await settleCount(run, taken, isStepDeferral(outcome) || nothing ? { sent: false } : contact);
          // P3 WP-3N: the step must wait (its throttle / quiet hours on the routed path): this branch stops
          // here and the same step runs again at `until` (a new resume row; nothing was sent).
          if (isStepDeferral(outcome)) {
            stepLog.status = "WAITING";
            stepLog.result = `Waiting (${outcome.reason === "QUIET_HOURS" ? "quiet hours" : outcome.reason === "THROTTLE" ? "throttle" : outcome.reason})`;
            stepLog.runAt = outcome.until;
            stepLog.resumeNodeIds = [node.id];
            if (user.tenantId) await scheduleAutomationResume(user, automation, entityType, entityId, record, [node.id], new Date(outcome.until), node.id, options.client);
            log.push(stepLog);
            continue;
          }
          if (nothing) {
            stepLog.status = "SKIPPED";
            stepLog.result = nothing;
          } else if (outcome !== undefined) stepLog.result = outcome;
        } catch (error) {
          // The run fails; its step log shows how far it got and which step failed.
          stepLog.status = "FAILED";
          stepLog.error = error instanceof Error ? error.message : String(error);
          log.push(stepLog);
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { automationLog: log });
        }
      }
      queue.push(...automationNextEdges(edges, node.id, record, nodeData, undefined, timeZone).map((edge) => edge.target));
    }

    log.push(stepLog);
    if (onlyThisStep) break;
  }
  return log;
}

export async function listAutomationsForTenant(user: TenantUser, options: { archived?: boolean } = {}) {
  const tenant = tenantWhere(user);
  const automations = await query<any>(
    `select id, name, description, trigger, workflow, "isActive", "createdAt", "updatedAt", "deletedAt",
            "publishedVersion", (draft is not null) as "hasDraft", draft->>'name' as "draftName", draft->'writtenWithAi' as "writtenWithAi"
     from "AutomationV2"
     where ${tenant.sql} and ${options.archived ? `"deletedAt" is not null` : `"deletedAt" is null`}
     order by ${options.archived ? `"deletedAt" desc` : `"createdAt" desc`}`,
    tenant.values,
  );
  const ids = automations.map((item) => item.id);
  const counts = new Map<string, number>();
  if (ids.length > 0) {
    const executionRows = await query<any>(
      `select "automationId", count(*)::int as count
       from "AutomationExecution"
       where ${tenant.sql} and "automationId" = any($${tenant.values.length + 1}::text[]) and ${COUNTS_AS_RUN_SQL}
       group by "automationId"`,
      [...tenant.values, ids],
    );
    for (const row of executionRows) counts.set(row.automationId, Number(row.count ?? 0));
  }
  return automations.map((item) => ({ ...item, _count: { executions: counts.get(item.id) ?? 0 } }));
}

export async function getAutomationForTenant(user: TenantUser, id: string) {
  const tenant = tenantWhere(user, 2);
  return queryOne<any>(
    `select ${AUTOMATION_COLUMNS} from "AutomationV2" where id = $1 and ${tenant.sql} limit 1`,
    [id, ...tenant.values],
  );
}

// Types the workflow loop in executeAutomationWorkflow handles itself (branching, waiting,
// stopping, voice bot calls); every other type in AUTOMATION_NODE_TYPES is an action that
// executeAutomationAction must handle.
export const AUTOMATION_FLOW_NODE_TYPES: ReadonlySet<string> = new Set([
  "trigger", "branch", "condition", "if_else", "compare", "multi_if_else", "split_test",
  "delay", "wait", "wait_until_activity", WAIT_FOR_ENGAGEMENT_NODE, "stop", "call_with_voice_bot",
]);

// Step types a workflow may contain (voice bot plan wave A): every step the builder offers plus
// older names still found in saved workflows. A workflow with any other step can't be saved or
// published; before, it was stored and the step silently did nothing.
// Step types the builder no longer offers and the engine refuses to run.
export const AUTOMATION_RETIRED_STEP_TYPES: ReadonlySet<string> = new Set(["increment_score"]);

export const AUTOMATION_NODE_TYPES: ReadonlySet<string> = new Set([
  "trigger", "condition", "if_else", "multi_if_else", "compare", "branch", "split_test", "wait", "delay", "wait_until_activity", WAIT_FOR_ENGAGEMENT_NODE, "stop",
  "update_lead", "update_opportunity", "update_activity", "update_field", "clear_field", "add_activity", "create_activity", "add_opportunity",
  "distribute_lead", "distribute_opportunity", "assign_owner", "change_stage", "change_application_stage", "update_application", "share_opportunity", "stop_share_opportunity",
  "calculate_commission", "award_points", "evaluate_badges", "tag_lead", "remove_tag", "add_to_list", "remove_from_list", "star_lead",
  "create_task", "apply_task_playbook", "update_task", "assign_task", "reschedule_task", "complete_task",
  "notify_user", "send_email", WHATSAPP_STEP, "webhook", "run_automation", "call_app_action", "call_with_voice_bot",
  "assign_case", "add_case_comment", "create_case", "update_case", "escalate_case", "send_case_acknowledgement", "send_case_response",
  "pause_case_sla", "resume_case_sla", "apply_case_macro", "add_case_to_queue", "close_case", "reopen_case",
]);

export function assertWorkflowStepsSupported(workflow: unknown) {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  for (const node of nodes) {
    const type = node?.data?.type;
    // A node without a type is a plain step (the runner skips it), as older workflows have.
    if (type === undefined || type === null || type === "") continue;
    if (typeof type !== "string" || !AUTOMATION_NODE_TYPES.has(type)) throw new Error("AUTOMATION_STEP_UNSUPPORTED");
  }
}

// Only workspace admins make an automation live: publish it, create it live, change the trigger
// or workflow it runs, or switch it on. An automation acts on every record in the workspace
// whatever its author can see, and a webhook step can send every new lead off-platform. Anyone
// with Automations write access can still build and save drafts. Every admin also has
// integrations access, so no separate check is needed for webhook / app-action steps.
export function assertCanPublishAutomations(user: TenantUser) {
  const candidate = user as TenantUser & { isTenantAdmin?: boolean };
  if (candidate.isTenantAdmin || candidate.isPlatformAdmin) return;
  throw new Error("AUTOMATION_PUBLISH_FORBIDDEN");
}

// The fields an update/clear step names must be ones automations may write -- an allow-listed
// standard field or one of the tenant's active custom fields for that record. Checked when a
// workflow goes live (create without asDraft, update of the workflow, publish); draft autosave
// stays unchecked because a draft is work in progress. A literal owner id (not a {{token}}) in
// an owner change must be an active, non-partner user of the workspace.
/** The fields an "Update application" step sets, by key. "Clear a field" of an application is the same with an empty value. */
function applicationStepUpdates(data: Record<string, unknown>): Record<string, unknown> {
  const list = String(data.type) === "clear_field" ? [{ field: data.field, value: null }] : Array.isArray(data.updates) ? data.updates as Array<Record<string, unknown>> : data.field ? [{ field: data.field, value: data.value }] : [];
  return Object.fromEntries(list.map((update) => [String(update.field ?? "").trim().replace(/^application\./, "").replace(/^customFields\./, ""), update.value ?? null] as const).filter(([key]) => key));
}

const setsApplicationFields = (data: Record<string, unknown>) => data.type === "update_application" || (data.type === "clear_field" && String(data.field ?? "").startsWith("application."));

/** An application field that is hidden from the person putting the automation live, or read-only for them. */
export class AutomationFieldClosedError extends Error {
  constructor(readonly label: string) {
    super(`AUTOMATION_FIELD_CLOSED:${label}`);
    this.name = "AutomationFieldClosedError";
  }
}
/**
 * Whoever puts an automation live can't have it change an application's field that they may not change themselves
 * (owner, 30 Dec 2026). A permission template counts for an admin who has it too; an admin without one may publish it.
 */
export async function assertApplicationFieldsOpen(user: TenantUser, workflow: unknown, client?: Queryable) {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  const keys = new Set<string>(nodes.flatMap((node: any) => (node?.data && setsApplicationFields(node.data) ? Object.keys(applicationStepUpdates(node.data)) : [])));
  if (!keys.size) return;
  const access = fieldPermissionMap(user as never, "applications"), closed = [...keys].find((key) => access[key] === "hidden" || access[key] === "readonly");
  if (!closed) return;
  const field = await queryOne<{ label: string | null }>(
    `select fd.label from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId" and od.name = 'application' where fd."tenantId" = $1 and fd.key = $2 and fd."deletedAt" is null limit 1`, [user.tenantId, closed], client);
  throw new AutomationFieldClosedError(field?.label?.trim() || closed);
}

const UPDATE_STEP_TABLES: Record<string, AutomationRecordTable[]> = {
  update_lead: ["Lead"],
  update_opportunity: ["Opportunity"],
  update_activity: ["Activity"],
  // Lead or opportunity, whichever record the run is about.
  update_field: ["Lead", "Opportunity"],
};

export async function assertWorkflowFieldsWritable(tenantId: string | null, workflow: unknown, client?: Queryable) {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  const checks: Array<{ tables: AutomationRecordTable[]; field: string }> = [];
  const literalOwners = new Map<string, AutomationRecordTable>();
  const ofApplications = new Set<string>();
  const noteOwner = (value: unknown, table: AutomationRecordTable) => {
    if (typeof value === "string" && value.trim() && !value.includes("{{")) literalOwners.set(value.trim(), table);
  };
  for (const node of nodes) {
    const data = (node?.data ?? {}) as Record<string, unknown>;
    const type = String(data.type ?? "");
    if (UPDATE_STEP_TABLES[type]) {
      const updates = Array.isArray(data.updates) ? data.updates as Array<Record<string, unknown>> : data.field ? [{ field: data.field, value: data.value }] : [];
      for (const update of updates) {
        const field = normalizeAutomationField(String(update.field ?? ""));
        if (!field) continue;
        checks.push({ tables: UPDATE_STEP_TABLES[type], field });
        if (field === "ownerId") noteOwner(update.value, UPDATE_STEP_TABLES[type][0]);
      }
    } else if (setsApplicationFields(data)) {
      Object.keys(applicationStepUpdates(data)).forEach((key) => ofApplications.add(key));
    } else if (type === "clear_field" && data.field) {
      const raw = String(data.field);
      const table: AutomationRecordTable = raw.startsWith("opportunity.") ? "Opportunity" : raw.startsWith("activity.") ? "Activity" : "Lead";
      checks.push({ tables: [table], field: normalizeAutomationField(raw) });
    } else if (type === "assign_owner") {
      noteOwner(data.ownerId, "Lead");
    }
  }
  const needsCustom = checks.filter((check) => !check.tables.some((table) => isStepWritableStandardField(table, check.field)));
  if (needsCustom.length || ofApplications.size) {
    const applicationKeys = new Set<string>();
    const customKeys = new Map<AutomationRecordTable, Set<string>>([["Lead", new Set()], ["Opportunity", new Set()], ["Activity", new Set()]]);
    if (tenantId) {
      const rows = await query<{ object: string; key: string }>(
        `select od.name as object, fd.key
           from "FieldDefinition" fd
           join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
          where fd."tenantId" = $1 and fd."isCustom" = true and fd."deletedAt" is null and fd."isActive" = true`,
        [tenantId],
        client,
      );
      const tableFor: Record<string, AutomationRecordTable> = { lead: "Lead", opportunity: "Opportunity", activity: "Activity" };
      for (const row of rows ?? []) if (row.object === "application") applicationKeys.add(row.key);
      for (const row of rows ?? []) if (tableFor[row.object]) customKeys.get(tableFor[row.object])!.add(row.key);
    }
    for (const check of needsCustom) {
      if (!check.tables.some((table) => customKeys.get(table)!.has(check.field))) throw new AutomationFieldNotWritableError(check.tables[0], check.field);
    }
    for (const key of ofApplications) if (!applicationKeys.has(key)) throw new AutomationFieldNotWritableError("Application", key);
  }
  if (literalOwners.size && tenantId) {
    const ids = [...literalOwners.keys()];
    const eligible = await query<{ id: string }>(
      `select u.id from "User" u left join "Role" r on r.id = u."roleId"
        where u."tenantId" = $1 and u.id = any($2::text[]) and u."deletedAt" is null and u.status = 'ACTIVE'
          and coalesce(r.permissions->>'isPartnerRole','false') <> 'true'`,
      [tenantId, ids],
      client,
    );
    const ok = new Set((eligible ?? []).map((row) => row.id));
    const bad = ids.find((id) => !ok.has(id));
    if (bad) throw new AutomationFieldNotWritableError(literalOwners.get(bad)!, "ownerId");
  }
}

// Builder save model (decision 29): the live definition (name, description, trigger, workflow)
// is what runs; `draft` holds unpublished changes; each publish is an AutomationVersion.
type AutomationDefinition = { name: string; description: string | null; trigger: Record<string, unknown>; workflow: Record<string, unknown> };

/** The mark belongs to what is live. It is never part of a draft, a version, a comparison or a request. */
function withoutPublishMark(trigger: Record<string, unknown>): Record<string, unknown> {
  const { [PUBLISHED_FOR_OPPORTUNITY]: _mark, ...rest } = trigger;
  return rest;
}

function definitionOf(source: Record<string, any>): AutomationDefinition {
  return {
    name: String(source.name ?? "").trim(),
    description: source.description ? String(source.description) : null,
    trigger: source.trigger && typeof source.trigger === "object" ? withoutPublishMark(source.trigger) : { type: "MANUAL" },
    workflow: source.workflow && typeof source.workflow === "object" ? source.workflow : { nodes: [], edges: [] },
  };
}

// jsonb stores object keys in its own order, so compare with keys sorted.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * A short word for exactly what the builder shows of an automation: its draft with the AI mark, else what is
 * published. Sent back with a save or a publish, it proves that nobody changed the draft in between.
 */
export function automationDraftVersion(row: Record<string, any>): string {
  return createHash("sha256").update(canonicalJson([definitionOf(row.draft ?? row), aiMarkOf(row.draft)])).digest("hex").slice(0, 32);
}
/** An automation as the builder's requests answer it. */
export const withDraftVersion = <T extends Record<string, any>>(row: T) => ({ ...row, draftVersion: automationDraftVersion(row) });

/** Nothing in the CRM starts these: published or switched on, such an automation would look fine and never run. */
function assertTriggerStarts(trigger: unknown) {
  const type = String((trigger as { type?: unknown } | null)?.type ?? "");
  if (TRIGGERS_NOTHING_STARTS.has(type)) throw new Error(`AUTOMATION_TRIGGER_NEVER_STARTS:${type}`);
}

function sameDefinition(left: AutomationDefinition, right: AutomationDefinition) {
  return canonicalJson(left) === canonicalJson(right);
}

async function recordAutomationVersion(user: TenantUser, automationId: string, version: number, definition: AutomationDefinition, notes: string | null, client: Queryable) {
  await execute(
    `insert into "AutomationVersion" (id, "tenantId", "automationId", version, name, description, trigger, workflow, notes, "publishedBy", "publishedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
    [randomUUID(), user.tenantId, automationId, version, definition.name, definition.description, definition.trigger, definition.workflow, notes, user.id],
    client,
  );
}

// A webhook step needs a full http(s) address outside our network, a known method and a known
// delivery mode. Checked when a workflow goes live (create without asDraft, publish, live
// workflow update), like the field check; drafts stay unchecked. The address is checked again
// right before every call (it can start resolving somewhere else).
export class AutomationWebhookStepInvalidError extends Error {
  readonly nodeId: string;
  readonly problem: WebhookStepProblem | "UNSAFE_URL";
  constructor(nodeId: string, problem: WebhookStepProblem | "UNSAFE_URL") {
    super(`AUTOMATION_WEBHOOK_STEP_INVALID:${problem}`);
    this.name = "AutomationWebhookStepInvalidError";
    this.nodeId = nodeId;
    this.problem = problem;
  }
}

export async function assertWebhookStepsValid(workflow: unknown) {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  for (const node of nodes) {
    const data = (node?.data ?? {}) as Record<string, unknown>;
    if (data.type !== "webhook") continue;
    const nodeId = String(node?.id ?? "");
    const problem = webhookStepProblem(data);
    if (problem) throw new AutomationWebhookStepInvalidError(nodeId, problem);
    try {
      await assertSafeOutboundUrl(String(data.url).trim());
    } catch {
      throw new AutomationWebhookStepInvalidError(nodeId, "UNSAFE_URL");
    }
  }
}

// P3 WP-3N: a send step that sends a template must name an APPROVED email version of this workspace whose
// purpose is the step's category. Checked when a workflow goes live (like the webhook check; drafts stay
// unchecked) and again at run time. Going live binds the version: markTemplateVersionUsed (WP-3B) makes it
// undeletable, like a campaign version that names it.
export async function assertTemplateStepsValid(tenantId: string | null, workflow: unknown, client: Queryable | undefined, trigger?: unknown) {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  if (client && nodes.some((node: any) => node?.data?.type === WHATSAPP_STEP)) {
    const { assertWhatsAppStepsValid } = await import("@/lib/server/whatsapp/automation");
    await assertWhatsAppStepsValid(tenantId, workflow, client, (trigger as { type?: unknown } | null | undefined)?.type);
  }
  const bound = new Set<string>();
  for (const node of nodes) {
    const data = (node?.data ?? {}) as Record<string, unknown>;
    if (data.type !== "send_email") continue;
    const templateId = sendStepTemplateId(data);
    const mode = String(data.contentMode ?? "").toUpperCase();
    const nodeId = String(node?.id ?? "");
    if (!templateId) {
      if (mode === "TEMPLATE" && String(data.channel ?? "EMAIL").toUpperCase() === "EMAIL") throw new AutomationTemplateStepInvalidError(nodeId, "TEMPLATE_NOT_FOUND");
      continue;
    }
    const row = tenantId ? await loadSendStepTemplate(tenantId, templateId, client) : null;
    const problem = templateStepProblem(data, row);
    if (problem) throw new AutomationTemplateStepInvalidError(nodeId, problem);
    bound.add(templateId);
  }
  if (!bound.size || !tenantId || !client) return;
  const { markTemplateVersionUsed } = await import("@/lib/server/communication-template-catalogue");
  for (const templateId of bound) await markTemplateVersionUsed(client as TransactionClient, tenantId, templateId);
}

// `asDraft` (the builder): a new automation starts as an unpublished draft and stays off until
// published. Other callers (journeys, the API, apps) create a live automation as before, which
// is recorded as version 1.
export async function createAutomationForTenant(user: TenantUser, payload: Record<string, unknown>) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const asDraft = payload.asDraft === true;
  // Journeys create their automation switched off (isActive: false); switching it on is checked
  // in updateAutomationForTenant.
  if (!asDraft && payload.isActive !== false) assertCanPublishAutomations(user);
  return withTransaction(user, async (client) => {
    const now = new Date().toISOString();
    const definition = definitionOf(payload);
    assertWorkflowStepsSupported(definition.workflow);
    if (!asDraft) {
      assertTriggerStarts(definition.trigger);
      await assertWorkflowFieldsWritable(user.tenantId, definition.workflow, client);
      await assertApplicationFieldsOpen(user, definition.workflow, client);
      await assertWorkflowLeadStatusesKnown(user.tenantId, definition.trigger, definition.workflow, client);
      await assertWebhookStepsValid(definition.workflow);
      await assertTemplateStepsValid(user.tenantId, definition.workflow, client, definition.trigger);
    }
    const row = await queryOne<any>(
      `insert into "AutomationV2" (id, "tenantId", name, description, trigger, steps, workflow, "isActive", "createdAt", "updatedAt", draft, "draftUpdatedAt", "draftUpdatedBy", "publishedVersion", "publishedAt", "createdBy")
       values ($1, $2, $3, $4, $5, null, $6, $7, $8, $8, $9, $10, $11, $12, $13, $14)
       returning ${AUTOMATION_COLUMNS}`,
      [
        randomUUID(),
        user.tenantId,
        payload.name,
        payload.description ?? null,
        definition.trigger,
        payload.workflow ?? { nodes: [], edges: [] },
        asDraft ? false : payload.isActive ?? true,
        now,
        asDraft ? withAiMark(definition, aiMarkFor(user, now)) : null,
        asDraft ? now : null,
        asDraft ? user.id : null,
        asDraft ? 0 : 1,
        asDraft ? null : now,
        user.id === "system" ? null : user.id,
      ],
      client,
    );
    if (!row) throw new Error("AUTOMATION_INSERT_FAILED");
    if (!asDraft) await recordAutomationVersion(user, row.id, 1, definitionOf(row), null, client);
    await createAuditLog(user, "CREATE", "AUTOMATION", row.id, null, row, null, client);
    return row;
  });
}

const withAiMark = (definition: AutomationDefinition, mark: AiMark | null) => (mark ? { ...definition, writtenWithAi: mark } : definition);

// Autosave: stores unpublished changes without touching what runs. A draft identical to the
// live definition is cleared (nothing to publish).
// `expected`: the version (automationDraftVersion) the caller last saw. Somebody else's changes since then are
// never overwritten: AUTOMATION_DRAFT_CHANGED. `replace`: the whole draft gives way to an earlier version, so
// the mark of the AI app that wrote it goes too; otherwise the mark stays until the draft is published.
export async function saveAutomationDraftForTenant(user: TenantUser, id: string, draftInput: Record<string, unknown>, options: { expected?: string | null; replace?: boolean } = {}) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return withTransaction(user, async (client) => {
    const existing = await queryOne<any>(`select ${AUTOMATION_COLUMNS} from "AutomationV2" where id = $1 and "tenantId" = $2 for update`, [id, user.tenantId], client);
    if (!existing) throw new Error("AUTOMATION_NOT_FOUND");
    if (existing.deletedAt) throw new Error("AUTOMATION_ARCHIVED");
    const draft = definitionOf(draftInput);
    if (options.expected && options.expected !== automationDraftVersion(existing)) {
      // The same save again, after an answer that got lost on the way: it is there already.
      if (existing.draft && sameDefinition(draft, definitionOf(existing.draft))) return existing;
      throw new Error("AUTOMATION_DRAFT_CHANGED");
    }
    const unchanged = Number(existing.publishedVersion ?? 0) > 0 && sameDefinition(draft, definitionOf(existing));
    const now = new Date().toISOString();
    const mark = aiMarkFor(user, now) ?? (options.replace ? null : aiMarkOf(existing.draft));
    const row = await queryOne<any>(
      `update "AutomationV2" set draft = $1, "draftUpdatedAt" = $2, "draftUpdatedBy" = $3
       where id = $4 and "tenantId" = $5 and "deletedAt" is null returning ${AUTOMATION_COLUMNS}`,
      [unchanged ? null : withAiMark(draft, mark), unchanged ? null : now, unchanged ? null : user.id, id, user.tenantId],
      client,
    );
    if (!row) throw new Error("AUTOMATION_NOT_FOUND");
    return row;
  });
}

export async function discardAutomationDraftForTenant(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const row = await queryOne<any>(
    `update "AutomationV2" set draft = null, "draftUpdatedAt" = null, "draftUpdatedBy" = null
     where id = $1 and "tenantId" = $2 and "deletedAt" is null and "publishedVersion" > 0 returning ${AUTOMATION_COLUMNS}`,
    [id, user.tenantId],
  );
  if (!row) throw new Error("AUTOMATION_NOT_FOUND");
  return row;
}

// Publish: the draft becomes what runs, as the next version. Validated first.
// `expected`: the version (automationDraftVersion) the admin looked at. A draft changed since then is not published.
export async function publishAutomationForTenant(user: TenantUser, id: string, notes?: string | null, options: { expected?: string | null } = {}) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  assertCanPublishAutomations(user);
  return withTransaction(user, async (client) => {
    const existing = await queryOne<any>(
      `select ${AUTOMATION_COLUMNS} from "AutomationV2" where id = $1 and "tenantId" = $2 for update`,
      [id, user.tenantId],
      client,
    );
    if (!existing) throw new Error("AUTOMATION_NOT_FOUND");
    if (existing.deletedAt) throw new Error("AUTOMATION_ARCHIVED");
    if (options.expected && options.expected !== automationDraftVersion(existing)) throw new Error("AUTOMATION_DRAFT_CHANGED");
    if (!existing.draft && Number(existing.publishedVersion ?? 0) > 0 && !needsPublishingAgain(existing.trigger)) throw new Error("AUTOMATION_NOTHING_TO_PUBLISH");
    const definition = definitionOf(existing.draft ?? existing);
    if (!definition.name) throw new Error("AUTOMATION_NAME_REQUIRED");
    if (typeof definition.trigger.type !== "string" || !definition.trigger.type) throw new Error("AUTOMATION_TRIGGER_REQUIRED");
    assertTriggerStarts(definition.trigger);
    if (!Array.isArray((definition.workflow as any).nodes)) throw new Error("AUTOMATION_WORKFLOW_INVALID");
    assertWorkflowStepsSupported(definition.workflow);
    await assertWorkflowFieldsWritable(user.tenantId, definition.workflow, client);
    await assertApplicationFieldsOpen(user, definition.workflow, client);
    await assertWorkflowLeadStatusesKnown(user.tenantId, definition.trigger, definition.workflow, client);
    await assertWebhookStepsValid(definition.workflow);
    await assertTemplateStepsValid(user.tenantId, definition.workflow, client, definition.trigger);
    const version = Number(existing.publishedVersion ?? 0) + 1;
    // Publishing is the only way to this mark. The same trigger keeps the time it was first published with.
    const before = existing.trigger?.[PUBLISHED_FOR_OPPORTUNITY];
    const liveTrigger = !isOnOpportunityTrigger(definition.trigger.type) ? definition.trigger
      : { ...definition.trigger, [PUBLISHED_FOR_OPPORTUNITY]: before && canonicalJson(definitionOf(existing).trigger) === canonicalJson(definition.trigger) ? before : new Date().toISOString() };
    const row = await queryOne<any>(
      `update "AutomationV2"
       set name = $1, description = $2, trigger = $3, workflow = $4, draft = null, "draftUpdatedAt" = null, "draftUpdatedBy" = null,
           "publishedVersion" = $5, "publishedAt" = now(), "updatedAt" = now()
       where id = $6 and "tenantId" = $7 returning ${AUTOMATION_COLUMNS}`,
      [definition.name, definition.description, liveTrigger, definition.workflow, version, id, user.tenantId],
      client,
    );
    // The mark leaves the draft with it and stays in the history, in the words of the version's notes.
    const mark = aiMarkOf(existing.draft);
    await recordAutomationVersion(user, id, version, definition, [notes?.trim(), mark && aiMarkNote(mark)].filter(Boolean).join("\n") || null, client);
    await createAuditLog(user, "PUBLISH", "AUTOMATION", id, definitionOf(existing), definition, { version }, client);
    return row;
  });
}

export async function listAutomationVersionsForTenant(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return query<any>(
    `select v.version, v.name, v.notes, v."publishedAt", v."publishedBy", u.name as "publishedByName",
            jsonb_array_length(coalesce(v.workflow->'nodes', '[]'::jsonb)) as "stepCount", v.trigger->>'type' as "triggerType"
     from "AutomationVersion" v
     left join "User" u on u.id = v."publishedBy"
     where v."tenantId" = $1 and v."automationId" = $2
     order by v.version desc`,
    [user.tenantId, id],
  );
}

// Restore as draft: the chosen version is loaded into the draft; publishing it makes it live.
export async function restoreAutomationVersionAsDraftForTenant(user: TenantUser, id: string, version: number) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const snapshot = await queryOne<any>(
    `select name, description, trigger, workflow from "AutomationVersion" where "tenantId" = $1 and "automationId" = $2 and version = $3`,
    [user.tenantId, id, version],
  );
  if (!snapshot) throw new Error("AUTOMATION_VERSION_NOT_FOUND");
  return saveAutomationDraftForTenant(user, id, snapshot, { replace: true });
}

// `options.publishChecked`: the caller already checked who may make this live (journeys allow
// Marketing = Full as well as admins), so the admin-only rule is not applied again.
export async function updateAutomationForTenant(user: TenantUser, id: string, payload: Record<string, unknown>, options: { publishChecked?: boolean } = {}) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return withTransaction(user, async (client) => {
    const existing = await getAutomationForTenant(user, id);
    if (!existing) throw new Error("AUTOMATION_NOT_FOUND");
    if (existing.deletedAt) throw new Error("AUTOMATION_ARCHIVED");
    // Switching on, or changing what runs, makes the automation live. Renaming and switching off
    // don't. A full-object PATCH that sends the same trigger/workflow back isn't a change.
    const switchesOn = payload.isActive === true && existing.isActive !== true;
    // The same trigger sent back stays as it is, with its publish mark; another one comes without.
    const asked = payload.trigger && typeof payload.trigger === "object" ? withoutPublishMark(payload.trigger as Record<string, unknown>) : payload.trigger;
    const newTrigger = asked !== undefined && canonicalJson(asked) !== canonicalJson(existing.trigger && withoutPublishMark(existing.trigger)) ? asked : undefined;
    const changesWhatRuns =
      newTrigger !== undefined ||
      (payload.workflow !== undefined && canonicalJson(payload.workflow) !== canonicalJson(existing.workflow));
    if ((switchesOn || changesWhatRuns) && !options.publishChecked) assertCanPublishAutomations(user);
    if (payload.isActive === true && Number(existing.publishedVersion ?? 0) === 0) throw new Error("AUTOMATION_NOT_PUBLISHED");
    // Renaming and switching off stay possible for one that was saved with such a trigger.
    if (switchesOn || changesWhatRuns) {
      assertTriggerStarts(newTrigger ?? existing.trigger);
      // Also when only the switch or the trigger is sent, without the steps.
      await assertApplicationFieldsOpen(user, payload.workflow ?? existing.workflow, client);
    }
    if (payload.workflow !== undefined) {
      assertWorkflowStepsSupported(payload.workflow);
      await assertWorkflowFieldsWritable(user.tenantId, payload.workflow, client);
      // Only when this save changes what runs or switches it on: renaming or switching off an older
      // automation that still names a retired status stays possible.
      if (changesWhatRuns || switchesOn) await assertWorkflowLeadStatusesKnown(user.tenantId, payload.trigger ?? existing.trigger, payload.workflow, client);
      await assertWebhookStepsValid(payload.workflow);
      if (changesWhatRuns || switchesOn) await assertTemplateStepsValid(user.tenantId, payload.workflow, client, payload.trigger ?? existing.trigger);
    }
    const patch = {
      name: payload.name,
      description: payload.description,
      trigger: newTrigger,
      workflow: payload.workflow,
      isActive: payload.isActive,
      updatedAt: new Date().toISOString(),
    };
    const columns = Object.keys(patch).filter((key) => (patch as Record<string, unknown>)[key] !== undefined);
    const values = columns.map((key) => (patch as Record<string, unknown>)[key]);
    const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
    const row = await queryOne<any>(
      `update "AutomationV2" set ${assignments} where id = $${columns.length + 1} and "tenantId" = $${columns.length + 2} and "deletedAt" is null returning ${AUTOMATION_COLUMNS}`,
      [...values, id, user.tenantId],
      client,
    );
    if (!row) throw new Error("AUTOMATION_NOT_FOUND");
    const diff: Record<string, unknown> = {};
    for (const key of ["name", "description", "trigger", "workflow", "isActive"] as const) {
      if (JSON.stringify(existing[key]) !== JSON.stringify(row[key])) diff[key] = { before: existing[key], after: row[key] };
    }
    // A direct change to what runs (journeys, the API) is still kept in the version history.
    if (["name", "description", "trigger", "workflow"].some((key) => key in diff)) {
      const version = Number(existing.publishedVersion ?? 0) + 1;
      await execute(`update "AutomationV2" set "publishedVersion" = $1, "publishedAt" = now() where id = $2 and "tenantId" = $3`, [version, row.id, user.tenantId], client);
      await recordAutomationVersion(user, row.id, version, definitionOf(row), "Changed outside the builder", client);
      row.publishedVersion = version;
    }
    await createAuditLog(user, "UPDATE", "AUTOMATION", row.id, existing, row, Object.keys(diff).length ? diff : null, client);
    return row;
  });
}

// Archive (the Delete action): refused while a journey runs on this automation, because the
// journey would silently stop -- archive the journey instead.
export async function archiveAutomationForTenant(user: TenantUser, id: string) {
  const tenant = tenantWhere(user, 2);
  const journeys = await query<{ name: string }>(
    `select name from "MarketingJourney" where "automationId" = $1 and ${tenant.sql} and status <> 'ARCHIVED'`,
    [id, ...tenant.values],
  );
  if (journeys.length) throw Object.assign(new Error("AUTOMATION_USED_BY_JOURNEY"), { journeys: journeys.map((row) => row.name) });
  const current = await queryOne<{ createdBy: string | null }>(`select "createdBy" from "AutomationV2" where id = $1 and ${tenant.sql} and "deletedAt" is null`, [id, ...tenant.values]);
  if (!current) throw new Error("AUTOMATION_NOT_FOUND");
  assertCreatorOrAdmin(user, current.createdBy);
  const row = await queryOne<any>(
    `update "AutomationV2" set "deletedAt" = now(), "deletedBy" = $${tenant.values.length + 2}
     where id = $1 and ${tenant.sql} and "deletedAt" is null returning ${AUTOMATION_COLUMNS}`,
    [id, ...tenant.values, user.id],
  );
  if (!row) throw new Error("AUTOMATION_NOT_FOUND");
  await createAuditLog(user, "ARCHIVE", "AUTOMATION", id, null, row, null).catch(() => undefined);
  return { ...row, purgeAfter: new Date(new Date(row.deletedAt).getTime() + ARCHIVE_RETENTION_DAYS * 86_400_000).toISOString() };
}

// Restore puts it back exactly as it was, on or off.
export async function restoreAutomationForTenant(user: TenantUser, id: string) {
  const tenant = tenantWhere(user, 2);
  const current = await queryOne<{ createdBy: string | null }>(`select "createdBy" from "AutomationV2" where id = $1 and ${tenant.sql} and "deletedAt" is not null`, [id, ...tenant.values]);
  if (!current) throw new Error("AUTOMATION_NOT_FOUND");
  assertCreatorOrAdmin(user, current.createdBy);
  const row = await queryOne<any>(
    `update "AutomationV2" set "deletedAt" = null, "deletedBy" = null, "updatedAt" = now()
     where id = $1 and ${tenant.sql} and "deletedAt" is not null returning ${AUTOMATION_COLUMNS}`,
    [id, ...tenant.values],
  );
  if (!row) throw new Error("AUTOMATION_NOT_FOUND");
  await createAuditLog(user, "RESTORE", "AUTOMATION", id, null, row, null).catch(() => undefined);
  return row;
}

// Permanent delete, only for an archived automation; its run history goes with it.
export async function deleteAutomationForTenant(user: TenantUser, id: string) {
  const tenant = tenantWhere(user, 2);
  const existing = await queryOne<any>(`select ${AUTOMATION_COLUMNS} from "AutomationV2" where id = $1 and ${tenant.sql}`, [id, ...tenant.values]);
  if (!existing) throw new Error("AUTOMATION_NOT_FOUND");
  assertCreatorOrAdmin(user, existing.createdBy);
  if (!existing.deletedAt) throw new Error("AUTOMATION_NOT_ARCHIVED");
  await execute(`delete from "AutomationV2" where id = $1 and ${tenant.sql} and "deletedAt" is not null`, [id, ...tenant.values]);
  await createAuditLog(user, "DELETE", "AUTOMATION", id, existing, null, null).catch(() => undefined);
}

// Worker: removes automations archived more than ARCHIVE_RETENTION_DAYS ago (all workspaces).
// One still referenced by a journey is left alone.
export async function purgeArchivedAutomations(limit = 200) {
  const rows = await queryAsSystem<{ id: string }>(
    `delete from "AutomationV2" a
     where a.id in (
       select id from "AutomationV2"
       where "deletedAt" < now() - make_interval(days => $1)
         and not exists (select 1 from "MarketingJourney" j where j."automationId" = "AutomationV2".id)
       order by "deletedAt" limit $2
     )
     returning a.id`,
    [ARCHIVE_RETENTION_DAYS, limit],
  );
  return rows.length;
}

export async function listAutomationExecutionsForTenant(user: TenantUser, automationId: string) {
  const tenant = tenantWhere(user, 2);
  return query<any>(
    `select e.id, e.status, e."entityType", e."entityId", e."executionLog", e."startedAt", e."completedAt", e.error,
            coalesce((select jsonb_agg(jsonb_build_object(
                        'id', w.id, 'nodeId', w."automationNodeId", 'status', w.status, 'attempts', w."retryCount",
                        'error', w.error, 'nextRetryAt', w."nextRetryAt", 'attemptLog', w."attemptLog") order by w."createdAt")
                       from "WebhookOutbox" w where w."automationExecutionId" = e.id and w."tenantId" = e."tenantId"), '[]'::jsonb) as "webhookDeliveries"
     from "AutomationExecution" e
     where e."automationId" = $1 and e.${tenant.sql}
     order by e."startedAt" desc
     limit 50`,
    [automationId, ...tenant.values],
  );
}

export async function loadAutomationTestRecord(user: TenantUser, entityType: string, entityId: string) {
  const type = entityType.toUpperCase();
  const table = type === "OPPORTUNITY" ? "Opportunity" : type === "ACTIVITY" ? "Activity" : type === "APPLICATION" ? "Application" : "Lead";
  const tenant = tenantWhere(user, 2);
  return (await queryOne<any>(`select * from "${table}" where id = $1 and ${tenant.sql} limit 1`, [entityId, ...tenant.values])) ?? { id: entityId };
}

export async function testAutomationForTenant(user: TenantUser, automationId: string, input: { entityType: string; entityId: string }) {
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const automation = await getAutomationForTenant(user, automationId);
  if (!automation) throw new Error("AUTOMATION_NOT_FOUND");
  if (automation.deletedAt) throw new Error("AUTOMATION_ARCHIVED");
  // A test run tries what's in the builder: the draft if there is one (decision 29).
  const tested = automation.draft ? { ...automation, ...definitionOf(automation.draft) } : automation;
  let record = await loadAutomationTestRecord(user, input.entityType, input.entityId);
  // What a portal trigger brings along: from this lead's latest form there.
  const testedType = (tested.trigger as { type?: unknown } | null)?.type;
  if (isPortalTrigger(testedType) && user.tenantId && input.entityType.toUpperCase() === "LEAD") record = { ...record, ...(await (await import("@/lib/server/portals/automation-events")).portalTestRecord(user.tenantId, input.entityId, testedType)) };
  const log = await executeAutomationWorkflow(user, tested, input.entityType, input.entityId, record, "TEST");
  const now = new Date().toISOString();
  await execute(
    `insert into "AutomationExecution"
      (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
     values ($1, $2, $3, 'COMPLETED', $4, $5, $6, $7, $8, $9, $9, null)`,
    [randomUUID(), user.tenantId, automationId, input.entityType, input.entityId, { mode: "TEST", draft: !!automation.draft }, { steps: log, mode: "TEST" }, tested.workflow, now],
  );
  return { success: true, log };
}

type AutomationExecutionRow = {
  id: string; tenantId: string | null; automationId: string; entityType: string; entityId: string;
  context: Record<string, unknown>; log: Record<string, unknown>; workflow: unknown; startedAt: string;
};

// One run-history row per run, under the id chosen when the run started: a run that pauses at a
// "wait" webhook is saved as RUNNING, then updated with how it ended. executionLog sits at index 7
// here and at index 6 in the FAILED writer.
async function saveAutomationExecution(
  row: AutomationExecutionRow & { status: "RUNNING" | "WAITING" | "COMPLETED" | "QUEUED" | "CANCELLED" | "SKIPPED"; error?: string | null },
  client?: Queryable,
) {
  const finished = row.status === "COMPLETED" || row.status === "CANCELLED" || row.status === "SKIPPED";
  await execute(
    `insert into "AutomationExecution"
      (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (id) do update set
       status = excluded.status,
       context = coalesce("AutomationExecution".context, '{}'::jsonb) || coalesce(excluded.context, '{}'::jsonb),
       "executionLog" = excluded."executionLog",
       "workflowSnapshot" = coalesce(excluded."workflowSnapshot", "AutomationExecution"."workflowSnapshot"),
       "startedAt" = excluded."startedAt",
       "completedAt" = excluded."completedAt",
       error = excluded.error`,
    [row.id, row.tenantId, row.automationId, row.status, row.entityType, row.entityId, row.context, row.log, row.workflow, row.startedAt, finished ? new Date().toISOString() : null, row.error ?? null],
    client,
  );
}

async function saveFailedAutomationExecution(row: AutomationExecutionRow & { error: string }, client?: Queryable) {
  await execute(
    `insert into "AutomationExecution"
      (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
     values ($1, $2, $3, 'FAILED', $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (id) do update set
       status = 'FAILED',
       context = coalesce("AutomationExecution".context, '{}'::jsonb) || coalesce(excluded.context, '{}'::jsonb),
       "executionLog" = excluded."executionLog",
       "workflowSnapshot" = coalesce(excluded."workflowSnapshot", "AutomationExecution"."workflowSnapshot"),
       "completedAt" = excluded."completedAt",
       error = excluded.error`,
    [row.id, row.tenantId, row.automationId, row.entityType, row.entityId, row.context, row.log, row.workflow, row.startedAt, new Date().toISOString(), row.error.slice(0, 2000)],
    client,
  );
}

/** A person may have decided about a held step while its run was still on (a slow webhook): the run keeps that in its own copy. */
async function noteDecisions(client: Queryable, executionId: string, steps: Array<Record<string, unknown>>) {
  const open = steps.filter((step) => step.heldStep && step.status === "WAITING");
  if (!open.length) return;
  const row = await queryOne<{ log: { steps?: Array<Record<string, unknown>> } | null }>(`select "executionLog" as log from "AutomationExecution" where id = $1 for update`, [executionId], client);
  for (const step of open) Object.assign(step, row?.log?.steps?.find((entry) => entry.heldStep === step.heldStep));
}

type AutomationRunStatus = "RUNNING" | "WAITING" | "COMPLETED" | "FAILED";

// For a resumed delayed step: `beforeCommit` runs inside each segment's transaction (the queue
// row's fence and checkpoint; it throws AUTOMATION_QUEUE_LEASE_LOST to roll the segment back);
// `afterCall` runs after a successful "wait" call (checkpoint past the webhook; false = the claim
// was lost); `afterStop` runs after a failed "wait" call (no retry: the run stopped as designed).
export type AutomationRunHooks = {
  beforeCommit?: (client: Queryable | undefined, state: { status: AutomationRunStatus; checkpoint: string[] | null; error: string | null }) => Promise<void>;
  afterCall?: (resumeNodeIds: string[]) => Promise<boolean>;
  afterStop?: (error: string) => Promise<void>;
};

export type AutomationRunOutcome = {
  status: "COMPLETED" | "WAITING" | "FAILED" | "LEASE_LOST";
  error: string | null;
  log: Array<Record<string, unknown>>;
  // FAILED only: true when the failing segment was rolled back (a database error or a failing
  // step); false when the run stopped at a "wait" webhook and kept everything before it.
  rolledBack: boolean;
};

// Runs one automation for one record. The run is cut into segments at each top-level "wait for
// the response" webhook: a segment runs in its own transaction and commits; the call is made with
// no transaction open; the next segment carries on after it. A failed call ends the run as FAILED
// at that step and keeps every committed segment. A segment that fails (database error, failing
// step) rolls back only itself. Writes the run-history row in every case.
export async function runAutomationInSegments(input: {
  user: TenantUser;
  automation: any;
  entityType: string;
  entityId: string;
  record: Record<string, unknown>;
  executionId: string;
  context: Record<string, unknown>;
  logExtra?: Record<string, unknown>;
  startNodeIds?: string[];
  resumeJobId?: string;
  /** The first step is a call that was confirmed while its run waited for the outcome. */
  confirmedWait?: boolean;
  /** An admin released the first step, above the day's number of unproven entries (entry-held.ts). */
  releasedEntry?: boolean;
  /** A queued step that is tried again. */
  retry?: boolean;
  idempotencyBase?: string;
  // Identity the segments' transactions run as (default: the user).
  transactionUser?: TenantUser;
  hooks?: AutomationRunHooks;
}): Promise<AutomationRunOutcome> {
  const { automation, hooks } = input;
  // One run for a person's decision, also after its waits (ai-contact-hold.ts).
  const ai = currentAiOrigin();
  if (ai && !(input.resumeJobId && ai.run) && ai.run !== input.executionId) return withAiOrigin({ ...ai, run: input.executionId, released: undefined, only: undefined }, () => runAutomationInSegments(input));
  const entry = currentEntryOrigin(input.user);
  if (entry && !(input.resumeJobId && entry.run) && entry.run !== input.executionId) return withEntryOrigin({ source: entry.source, sourceId: entry.sourceId, run: input.executionId }, () => runAutomationInSegments(input));
  // B18: a run the system started (delivery events, SLA timers, survey answers, inbound cases)
  // acts as the automation's author, else the workspace's first user -- the rule its audit rows
  // and activities already used -- so steps never write the "system" label into a User column.
  // Writes still show this automation as their source (executeAutomationWorkflow).
  const user = isSystemActor(input.user) && input.user.tenantId
    ? await runWithTenantContext({ tenantId: input.user.tenantId, userId: null, roleId: null }, () => resolveAutomationActor(input.user, automation.id))
    : input.user;
  // One place that keeps a suspended workspace from running any automation, whatever started it.
  if (user.tenantId) {
    const tenant = await queryOneAsSystem<{ status: string }>('select status from "Tenant" where id = $1', [user.tenantId]);
    if (tenant?.status && tenant.status !== "ACTIVE") return { status: "FAILED", error: "TENANT_NOT_ACTIVE", log: [], rolledBack: false };
  }
  const txUser = input.transactionUser ?? user;
  const run: AutomationRunRef = { executionId: input.executionId, idempotencyBase: input.idempotencyBase ?? input.executionId, counted: [], retry: input.retry };
  const base: AutomationExecutionRow = {
    id: input.executionId, tenantId: user.tenantId, automationId: automation.id, entityType: input.entityType, entityId: input.entityId,
    context: input.context, log: {}, workflow: automation.workflow ?? null, startedAt: new Date().toISOString(),
  };
  const logOf = (steps: Array<Record<string, unknown>>) => ({ steps, ...(input.logExtra ?? {}) });
  const log: Array<Record<string, unknown>> = [];
  const visitedNodeIds = new Set<string>();
  let startNodeIds = input.startNodeIds;
  let resumed = false;

  for (;;) {
    const segment: { pause: PendingWebhookCall | null } = { pause: null };
    const afterCommit: AfterCommitTasks = [];
    run.counted = [];
    // Assigned inside the transaction callback (an object, so TypeScript doesn't narrow it away).
    const state: { steps: Array<Record<string, unknown>>; stopped: string | null } = { steps: [], stopped: null };
    try {
      await withTransaction(txUser, async (client) => {
        // After a webhook with no next steps there is nothing left to run: just finish the run.
        if (!(resumed && !startNodeIds?.length)) {
          try {
            state.steps = await executeAutomationWorkflow(user, automation, input.entityType, input.entityId, input.record, "LIVE", {
              startNodeIds, resumeJobId: input.resumeJobId, client, afterCommit, segment, visitedNodeIds, run, confirmedWait: input.confirmedWait && !resumed, releasedEntry: input.releasedEntry,
            });
          } catch (error) {
            if (!(error instanceof AutomationRunStoppedError)) throw error;
            // Nothing was written by the stopping step: commit what the earlier steps did.
            state.steps = (error as { automationLog?: Array<Record<string, unknown>> }).automationLog ?? [];
            state.stopped = error.message;
          }
        }
        const steps = [...log, ...state.steps];
        await noteDecisions(client, input.executionId, steps);
        const status: AutomationRunStatus = state.stopped ? "FAILED" : segment.pause ? "RUNNING" : steps.some((step) => step.status === "WAITING") ? "WAITING" : "COMPLETED";
        await hooks?.beforeCommit?.(client, { status, checkpoint: segment.pause ? [segment.pause.nodeId, ...segment.pause.remainingNodeIds] : null, error: state.stopped });
        if (state.stopped) await saveFailedAutomationExecution({ ...base, log: logOf(steps), error: state.stopped }, client);
        else await saveAutomationExecution({ ...base, status: status as "RUNNING" | "WAITING" | "COMPLETED", log: logOf(steps) }, client);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Automation failed";
      // What it would have sent is rolled back with it.
      for (const taken of run.counted ?? []) await giveBackEntry(taken);
      if (message === "AUTOMATION_QUEUE_LEASE_LOST") return { status: "LEASE_LOST", error: message, log, rolledBack: true };
      // This segment rolled back; the segments before it stay committed. So did its question to a person.
      const steps = [...log, ...((error as { automationLog?: Array<Record<string, unknown>> } | null)?.automationLog ?? state.steps)];
      for (const step of steps.slice(log.length)) if (step.heldStep && step.status === "WAITING") Object.assign(step, { status: "SKIPPED", result: "not asked for, because a later step failed", heldStep: undefined });
      await withTransaction(txUser, async (client) => { await noteDecisions(client, input.executionId, log); await saveFailedAutomationExecution({ ...base, log: logOf(steps), error: message }, client); });
      return { status: "FAILED", error: message, log: steps, rolledBack: true };
    }
    log.push(...state.steps);
    await runAfterCommit(afterCommit);
    if (state.stopped) return { status: "FAILED", error: state.stopped, log, rolledBack: false };
    const pause = segment.pause;
    if (!pause) return { status: log.some((step) => step.status === "WAITING") ? "WAITING" : "COMPLETED", error: null, log, rolledBack: false };

    // The call: no transaction open, no pooled connection held, at most 10 s.
    const payload = await buildAutomationWebhookPayload(user, input.entityType, input.entityId, input.record, pause.nodeData);
    const attempt = await callAutomationWebhook(automationWebhookRequest(pause.nodeData, payload, `${run.idempotencyBase}:${pause.nodeId}`));
    const callStep = log[log.length - 1]; // the CALLING step the loop stopped at
    if (attempt.ok) {
      callStep.status = "COMPLETED";
      callStep.result = `HTTP ${attempt.status}`;
    } else {
      const code = attempt.code ?? "AUTOMATION_WEBHOOK_FAILED";
      callStep.status = "FAILED";
      callStep.error = code;
      await withTransaction(txUser, async (client) => { await noteDecisions(client, input.executionId, log); await saveFailedAutomationExecution({ ...base, log: logOf(log), error: code }, client); });
      await hooks?.afterStop?.(code);
      return { status: "FAILED", error: code, log, rolledBack: false };
    }
    if (hooks?.afterCall && !(await hooks.afterCall(pause.resumeNodeIds))) {
      return { status: "LEASE_LOST", error: "AUTOMATION_QUEUE_LEASE_LOST", log, rolledBack: false };
    }
    startNodeIds = pause.resumeNodeIds;
    resumed = true;
  }
}

// A run that threw out of runAutomationInSegments (not a step failure: that is an outcome). Record
// it as FAILED for that one run so the caller's loop carries on with the next item.
async function recordRunnerCrash(user: TenantUser, automation: any, entityType: string, entityId: string, executionId: string, context: Record<string, unknown>, error: unknown) {
  const message = error instanceof Error ? error.message : "Automation failed";
  console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "AUTOMATION_RUN_CRASHED", automationId: automation.id, entityType, entityId, error: redactForLog(message) }));
  await withTransaction(user, (client) => saveFailedAutomationExecution({
    id: executionId, tenantId: user.tenantId, automationId: automation.id, entityType, entityId, context, log: { steps: [] },
    workflow: automation.workflow ?? null, startedAt: new Date().toISOString(), error: message,
  }, client)).catch(() => undefined);
  return message;
}

// A workspace may start at most this many automation events a minute. Above it the event is not
// skipped: it is queued, with a QUEUED run in each matching automation's history, and
// processAutomationEventBacklog runs it shortly after, in the order the events happened, from the
// same per-minute budget.
export const AUTOMATION_EVENTS_PER_MINUTE = 1000;
export const AUTOMATION_BACKLOG_LEASE_MS = 10 * 60 * 1000;
// A workspace's waiting events are capped, so a runaway loop can't grow the table without limit.
// Past the cap an event is dropped and logged, as every event over the limit used to be.
export const AUTOMATION_BACKLOG_MAX_WAITING = 50_000;
const automationRateKey = (tenantId: string) => `automation:tenant:${tenantId}`;

async function matchingAutomations(tenantId: string, eventType: string, record: Record<string, unknown>) {
  const automations = await query<any>(
    `select id, name, trigger, workflow, "isActive"
     from "AutomationV2"
     where "tenantId" = $1 and "isActive" = true and "deletedAt" is null and "publishedVersion" > 0`,
    [tenantId],
  );
  const country = await getTenantPhoneCountry(tenantId);
  const timeZone = await conditionTimeZone(tenantId, automations.map((automation) => automation.trigger));
  const opportunityType = await opportunityTypeForMatching(tenantId, automations, eventType, record);
  return automations.filter((automation) => triggerMatches(normalizePhoneConditionValues((automation.trigger ?? {}) as Record<string, unknown>, country), eventType, record, timeZone, opportunityType));
}

// The per-automation workflow-safety cap (maxExecutionsPerRecord). A queued run is waiting for its
// turn, not a run yet, so it doesn't count; nor does a single step that a person confirmed.
async function recordRunCapReached(tenantId: string, automation: any, entityType: string, entityId: string) {
  const workflowConfig = ((automation.workflow ?? {}) as { config?: Record<string, unknown> }).config ?? {};
  const maxExecutionsPerRecord = Math.max(1, Math.min(100, Number(workflowConfig.maxExecutionsPerRecord ?? 10)));
  const previous = await queryOne<{ count: number }>(
    `select count(*)::int as count
     from "AutomationExecution"
     where "tenantId" = $1 and "automationId" = $2 and "entityType" = $3 and "entityId" = $4 and status <> 'QUEUED' and coalesce(context ->> 'confirmedStep', '') <> 'true'`,
    [tenantId, automation.id, entityType, entityId],
  );
  return (previous?.count ?? 0) >= maxExecutionsPerRecord;
}

export async function runAutomationsForEvent(user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>) {
  // What an AI app's change starts keeps that origin through waits and queues. A confirm was for one run, not for the next one.
  const origin = currentAiOrigin(user), entry = currentEntryOrigin(user);
  return backgroundStep("automations for an event", () => withEntryOrigin(entry && { source: entry.source, sourceId: entry.sourceId }, () => withAiOrigin(origin && { ...origin, run: undefined, released: undefined, only: undefined }, () => startAutomationsForEvent(user, eventType, entityType, entityId, record))), { eventType, entityType, entityId });
}

async function startAutomationsForEvent(user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>) {
  if (!user.tenantId) return [];
  // Every call site is a fire-and-forget `.catch(() => undefined)` from another repository's
  // own mutation (leads, opportunities, forms, distribution, cases, etc.) -- a thrown error
  // here would look identical to a genuine automation failure instead of the deliberate
  // "nothing to do here" outcome a disabled tenant should produce. Mirrors distributeRecord's
  // graceful no-op for the same reason.
  if (!(await isFeatureEnabledForTenant(user.tenantId, "automationEnabled"))) return [];

  const matched = await matchingAutomations(user.tenantId, eventType, record);
  if (!matched.length) return [];

  // While this workspace has queued events, a new one queues behind them, so events still run in
  // the order they happened. Otherwise the per-minute budget decides.
  const backlog = await query<{ pending: boolean }>(
    `select exists (select 1 from "AutomationEventBacklog" where "tenantId" = $1 and status in ('PENDING', 'PROCESSING')) as pending`,
    [user.tenantId],
  );
  let mustQueue = backlog?.[0]?.pending === true;
  if (!mustQueue) {
    const throttle = await checkRateLimitWithAlert({
      key: automationRateKey(user.tenantId),
      limit: AUTOMATION_EVENTS_PER_MINUTE,
      windowSeconds: 60,
      tenantId: user.tenantId,
      category: "AUTOMATION",
      detail: `tenant ${user.tenantId}, event ${eventType}`,
    });
    mustQueue = !throttle.allowed;
  }
  if (mustQueue) return enqueueMatchedAutomationEvent(user, eventType, entityType, entityId, record, matched);

  const results = [];
  for (const automation of matched) {
    if (await recordRunCapReached(user.tenantId, automation, entityType, entityId)) {
      results.push({ automationId: automation.id, status: "SKIPPED", reason: "MAX_EXECUTIONS_PER_RECORD" });
      continue;
    }
    const executionId = randomUUID();
    try {
      const outcome = await runAutomationInSegments({ user, automation, entityType, entityId, record, executionId, context: { eventType } });
      results.push(outcome.status === "FAILED"
        ? { automationId: automation.id, status: "FAILED", error: outcome.error }
        : { automationId: automation.id, status: outcome.status });
    } catch (error) {
      results.push({ automationId: automation.id, status: "FAILED", error: await recordRunnerCrash(user, automation, entityType, entityId, executionId, { eventType }, error) });
    }
  }
  return results;
}

/**
 * P3 WP-3N: the live, published automations of a workspace whose trigger matches an event (the same rule as
 * matchingAutomations), read on the caller's transaction. For the durable engagement processor.
 */
export async function findTriggeredAutomations(client: Queryable, tenantId: string, eventType: string, record: Record<string, unknown>) {
  const automations = await query<any>(
    `select id, name, trigger, workflow, "isActive", "publishedAt", "createdAt"
     from "AutomationV2"
     where "tenantId" = $1 and "isActive" = true and "deletedAt" is null and "publishedVersion" > 0 and trigger->>'type' = $2`,
    [tenantId, eventType],
    client,
  );
  if (!automations.length) return [];
  const country = await getTenantPhoneCountry(tenantId, client);
  const timeZone = await conditionTimeZone(tenantId, automations.map((automation) => automation.trigger), client);
  return automations.filter((automation) => triggerMatches(normalizePhoneConditionValues((automation.trigger ?? {}) as Record<string, unknown>, country), eventType, record, timeZone));
}

/**
 * P3 WP-3N: queues an event for the given automations on the caller's transaction (one backlog row, one
 * QUEUED run per automation, with the execution ids the caller chose), so the caller can write its own
 * exactly-once ledger in the same transaction. processAutomationEventBacklog runs them (claiming each
 * QUEUED run once). Returns false when the workspace's backlog is full (nothing written).
 */
export async function enqueueAutomationEventOnClient(
  client: Queryable, user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>,
  executions: Array<{ automationId: string; executionId: string }>, context: Record<string, unknown> = {},
): Promise<boolean> {
  if (!executions.length) return true;
  const waiting = await queryOne<{ count: number }>(
    `select count(*)::int as count from (select 1 from "AutomationEventBacklog" where "tenantId" = $1 and status in ('PENDING', 'PROCESSING') limit ${AUTOMATION_BACKLOG_MAX_WAITING}) w`,
    [user.tenantId],
    client,
  );
  if ((waiting?.count ?? 0) >= AUTOMATION_BACKLOG_MAX_WAITING) return false;
  const queuedAt = new Date().toISOString();
  await execute(
    `insert into "AutomationEventBacklog" (id, "tenantId", actor, "eventType", "entityType", "entityId", record, executions, status, attempts, "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', 0, now())`,
    [randomUUID(), user.tenantId, { id: user.id, tenantId: user.tenantId, name: user.name ?? null, email: user.email ?? null }, eventType, entityType, entityId, jsonbParam(record), jsonbParam(executions)],
    client,
  );
  for (const item of executions) {
    await saveAutomationExecution({
      id: item.executionId, tenantId: user.tenantId, automationId: item.automationId, entityType, entityId, status: "QUEUED",
      context: { eventType, queuedAt, ...context }, log: { steps: [] }, workflow: null, startedAt: queuedAt,
    }, client);
  }
  return true;
}

// One backlog row for the event, and a QUEUED run-history row per matched automation (the ids the
// worker later runs into), in one transaction.
async function enqueueMatchedAutomationEvent(user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>, matched: any[]) {
  const waiting = await queryOne<{ count: number }>(
    `select count(*)::int as count from (select 1 from "AutomationEventBacklog" where "tenantId" = $1 and status in ('PENDING', 'PROCESSING') limit ${AUTOMATION_BACKLOG_MAX_WAITING}) w`,
    [user.tenantId],
  );
  if ((waiting?.count ?? 0) >= AUTOMATION_BACKLOG_MAX_WAITING) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "AUTOMATION_BACKLOG_FULL", tenantId: user.tenantId, eventType }));
    return matched.map((automation) => ({ automationId: String(automation.id), status: "SKIPPED", reason: "AUTOMATION_BACKLOG_FULL" }));
  }
  const executions = matched.map((automation) => ({ automationId: String(automation.id), executionId: randomUUID() })), origin = currentAiOrigin(), entry = currentEntryOrigin(user);
  const queuedAt = new Date().toISOString();
  await withTransaction(user, async (client) => {
    await execute(
      `insert into "AutomationEventBacklog" (id, "tenantId", actor, "eventType", "entityType", "entityId", record, executions, status, attempts, "createdAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', 0, now())`,
      [randomUUID(), user.tenantId, { id: user.id, tenantId: user.tenantId, name: user.name ?? null, email: user.email ?? null, ...(origin ? { aiOrigin: origin } : {}), ...(entry ? { entryOrigin: entry } : {}) }, eventType, entityType, entityId, jsonbParam(record), jsonbParam(executions)],
      client,
    );
    for (const item of executions) {
      await saveAutomationExecution({
        id: item.executionId, tenantId: user.tenantId, automationId: item.automationId, entityType, entityId, status: "QUEUED",
        context: { eventType, queuedBy: "TENANT_EVENT_RATE_LIMIT", queuedAt }, log: { steps: [] }, workflow: null, startedAt: queuedAt,
      }, client);
    }
  });
  return executions.map((item) => ({ automationId: item.automationId, status: "QUEUED", reason: "TENANT_EVENT_RATE_LIMIT" }));
}

// Queues an event without trying to run it now (the smoke test; later, an import option to run
// its automations afterwards).
export async function queueAutomationEvent(user: TenantUser, eventType: string, entityType: string, entityId: string, record: Record<string, unknown>) {
  if (!user.tenantId) return [];
  const matched = await matchingAutomations(user.tenantId, eventType, record);
  return matched.length ? enqueueMatchedAutomationEvent(user, eventType, entityType, entityId, record, matched) : [];
}

type BacklogEvent = {
  id: string;
  tenantId: string;
  actor: TenantUser & { aiOrigin?: unknown; entryOrigin?: unknown };
  eventType: string;
  entityType: string;
  entityId: string;
  record: Record<string, unknown> | null;
  executions: Array<{ automationId: string; executionId: string }> | null;
  attempts: number;
};

// Worker job automation.processEventBacklog (every 15 s). Workspaces take turns, the one waiting
// longest first: up to sliceSize events from each, round after round, until maxEvents. Each event
// first takes a slot from the workspace's per-minute budget (shared with live events); when it is
// used up the workspace waits for the next tick.
export async function processAutomationEventBacklog(options: { tenantId?: string; maxEvents?: number; sliceSize?: number } = {}) {
  const maxEvents = options.maxEvents ?? 600;
  const sliceSize = options.sliceSize ?? 25;
  const tenants = await queryAsSystem<{ tenantId: string }>(
    `select b."tenantId"
       from "AutomationEventBacklog" b
       join "Tenant" t on t.id = b."tenantId" and t.status = 'ACTIVE'
      where (b.status = 'PENDING' or (b.status = 'PROCESSING' and b."leaseExpiresAt" <= now()))${options.tenantId ? ' and b."tenantId" = $1' : ""}
      group by b."tenantId"
      order by min(b.seq) asc`,
    options.tenantId ? [options.tenantId] : [],
  );
  let active = tenants.map((row) => row.tenantId);
  let processed = 0;
  let failed = 0;
  while (active.length && processed + failed < maxEvents) {
    const stillWaiting: string[] = [];
    for (const tenantId of active) {
      let taken = 0;
      while (taken < sliceSize && processed + failed < maxEvents) {
        const budget = await checkRateLimit({ key: automationRateKey(tenantId), limit: AUTOMATION_EVENTS_PER_MINUTE, windowSeconds: 60 });
        if (!budget.allowed) break;
        const event = await claimBacklogEvent(tenantId);
        if (!event) break;
        taken += 1;
        // An error here leaves the event PROCESSING under its lease: this workspace waits (the
        // oldest event stays the oldest) and the event is retried when the lease runs out.
        const ok = await runBacklogEvent(event).catch((error) => {
          console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "AUTOMATION_BACKLOG_EVENT_CRASHED", tenantId, eventId: event.id, error: redactForLog(error instanceof Error ? error.message : String(error)) }));
          return false;
        });
        if (ok) processed += 1;
        else failed += 1;
      }
      if (taken === sliceSize) stillWaiting.push(tenantId);
      if (processed + failed >= maxEvents) break;
    }
    active = stillWaiting;
  }
  return { processed, failed };
}

// Claims the workspace's OLDEST unfinished event, and only if no other worker holds it: events of
// one workspace run one at a time, in order. Two workers racing for the same row: Postgres re-checks
// the status/lease condition under the row lock, so only one update matches.
async function claimBacklogEvent(tenantId: string) {
  return queryOneAsSystem<BacklogEvent>(
    `update "AutomationEventBacklog" b
        set status = 'PROCESSING', attempts = b.attempts + 1, "leaseExpiresAt" = $2
      where b.id = (select id from "AutomationEventBacklog"
                     where "tenantId" = $1 and status in ('PENDING', 'PROCESSING')
                     order by seq asc limit 1)
        and (b.status = 'PENDING' or b."leaseExpiresAt" <= now())
      returning b.id, b."tenantId", b.actor, b."eventType", b."entityType", b."entityId", b.record, b.executions, b.attempts`,
    [tenantId, new Date(Date.now() + AUTOMATION_BACKLOG_LEASE_MS).toISOString()],
  );
}

// Runs each automation the event matched, into the QUEUED run row made when it was queued. A run
// that crashes is recorded as FAILED for that automation only; the others still run.
async function runBacklogEvent(event: BacklogEvent): Promise<boolean> {
  const { aiOrigin, entryOrigin, ...actor } = event.actor;
  const user: TenantUser = { ...actor, tenantId: event.tenantId };
  const executions = Array.isArray(event.executions) ? event.executions : [];
  const finish = (error: string | null) => executeAsSystem(
    `update "AutomationEventBacklog" set status = 'DONE', "processedAt" = now(), "leaseExpiresAt" = null, "lastError" = $2 where id = $1`,
    [event.id, error],
  );
  if (event.attempts > AUTOMATION_QUEUE_MAX_ATTEMPTS) {
    // The worker kept stopping while running this event: close what is still queued, visibly.
    for (const item of executions) {
      await executeAsSystem(
        `update "AutomationExecution" set status = 'FAILED', "completedAt" = now(), error = 'AUTOMATION_QUEUE_ABANDONED' where id = $1 and status = 'QUEUED'`,
        [item.executionId],
      );
    }
    await finish("AUTOMATION_QUEUE_ABANDONED");
    return false;
  }
  const automationsOn = await isFeatureEnabledForTenant(event.tenantId, "automationEnabled");
  let allOk = true;
  for (const item of executions) {
    // Already run on an earlier try of this event (the worker stopped part-way through it).
    const current = await queryOneAsSystem<{ status: string }>(`select status from "AutomationExecution" where id = $1`, [item.executionId]);
    if (current && current.status !== "QUEUED") continue;
    const automation = automationsOn
      ? await queryOneAsSystem<any>(
          `select id, name, trigger, workflow, "isActive" from "AutomationV2"
            where id = $1 and "tenantId" = $2 and "isActive" = true and "deletedAt" is null and "publishedVersion" > 0`,
          [item.automationId, event.tenantId],
        )
      : null;
    const closeAs = (status: "CANCELLED" | "SKIPPED", error: string) => saveAutomationExecution({
      id: item.executionId, tenantId: event.tenantId, automationId: item.automationId, entityType: event.entityType, entityId: event.entityId,
      status, context: { closedFromQueue: true }, log: { steps: [] }, workflow: null, startedAt: new Date().toISOString(), error,
    });
    if (!automation) {
      await closeAs("CANCELLED", "AUTOMATION_NOT_ACTIVE");
      continue;
    }
    if (await recordRunCapReached(event.tenantId, automation, event.entityType, event.entityId)) {
      await closeAs("SKIPPED", "MAX_EXECUTIONS_PER_RECORD");
      continue;
    }
    // Claim the run before starting it: if this event's lease lapsed and another worker took it,
    // only one of them gets to run this execution.
    const claimed = await queryAsSystem<{ id: string }>(
      `update "AutomationExecution" set status = 'RUNNING' where id = $1 and status = 'QUEUED' returning id`,
      [item.executionId],
    );
    if (claimed && claimed.length === 0 && current) continue;
    const context = { eventType: event.eventType, ranFromQueue: true };
    try {
      const outcome = await withEntryOrigin(readEntryOrigin(entryOrigin), () => withAiOrigin(readAiOrigin(aiOrigin), () => runAutomationInSegments({
        user, automation, entityType: event.entityType, entityId: event.entityId, record: event.record ?? {},
        executionId: item.executionId, context,
      })));
      if (outcome.status === "FAILED") allOk = false;
    } catch (error) {
      allOk = false;
      await recordRunnerCrash(user, automation, event.entityType, event.entityId, item.executionId, context, error);
    }
  }
  await finish(allOk ? null : "One or more automations failed; see their run history");
  return allOk;
}

// Manual bulk enrollment: runs an Automation's own workflow steps directly for a batch of
// existing records, bypassing the normal event-trigger matching entirely (an enrolled record
// doesn't need to match the automation's trigger condition -- enrollment IS the trigger).
// Mirrors runAutomationsForEvent's per-record execute-and-log shape exactly, but against a
// caller-supplied id list instead of trigger-matched automations, and tracked under one
// AutomationEnrollmentJob row per batch.
export async function enrollRecordsInAutomation(
  user: TenantUser,
  automationId: string,
  entityType: "LEAD" | "OPPORTUNITY",
  recordIds: string[],
  // For records nobody chose by hand: the AI app whose change brought one in (a journey that takes in new people by itself).
  broughtIn?: ReadonlyMap<string, AiOrigin>,
  // And those an entry without a code brought in.
  enteredBy?: ReadonlyMap<string, EntryOrigin>,
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const ids = [...new Set(recordIds.filter(Boolean))].slice(0, 500);
  if (!ids.length) throw new Error("NO_RECORDS_PROVIDED");

  const automation = await queryOne<any>(
    'select id, name, trigger, workflow, "isActive" from "AutomationV2" where id = $1 and "tenantId" = $2 and "deletedAt" is null and "publishedVersion" > 0',
    [automationId, user.tenantId],
  );
  if (!automation) throw new Error("AUTOMATION_NOT_FOUND");

  const table = entityType === "OPPORTUNITY" ? "Opportunity" : "Lead";
  const records = await query<any>(`select * from "${table}" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, ids]);
  const recordById = new Map(records.map((record: any) => [record.id, record]));

  const jobId = randomUUID();
  const now = new Date().toISOString();
  await execute(
    `insert into "AutomationEnrollmentJob" (id, "tenantId", "automationId", "entityType", "totalRecords", "processed", "succeeded", "failed", status, errors, "createdBy", "createdAt")
     values ($1, $2, $3, $4, $5, 0, 0, 0, 'PROCESSING', '[]', $6, $7)`,
    [jobId, user.tenantId, automationId, entityType, ids.length, user.id, now],
  );

  let succeeded = 0;
  const errors: Array<{ recordId: string; message: string }> = [];
  for (const id of ids) {
    const record = recordById.get(id);
    if (!record) {
      errors.push({ recordId: id, message: "Record not found" });
      continue;
    }
    const executionId = randomUUID();
    try {
      const outcome = await withEntryOrigin(enteredBy?.get(id) ?? null, () => withAiOrigin(broughtIn?.get(id) ?? null, () => runAutomationInSegments({ user, automation, entityType, entityId: id, record, executionId, context: { manualEnrollment: true, jobId } })));
      if (outcome.status === "FAILED") errors.push({ recordId: id, message: outcome.error ?? "Automation failed" });
      else succeeded += 1;
    } catch (error) {
      errors.push({ recordId: id, message: await recordRunnerCrash(user, automation, entityType, id, executionId, { manualEnrollment: true, jobId }, error) });
    }
  }

  const status = errors.length === 0 ? "COMPLETED" : "COMPLETED_WITH_ERRORS";
  await execute(
    `update "AutomationEnrollmentJob" set processed = $1, succeeded = $2, failed = $3, status = $4, errors = $5, "completedAt" = $6 where id = $7`,
    [ids.length, succeeded, errors.length, status, JSON.stringify(errors), new Date().toISOString(), jobId],
  );

  return { jobId, totalRecords: ids.length, succeeded, failed: errors.length, status };
}

export async function listAutomationEnrollmentJobsForTenant(user: TenantUser, automationId: string) {
  if (!user.tenantId) return [];
  return query<any>(
    `select id, "entityType", "totalRecords", processed, succeeded, failed, status, errors, "createdAt", "completedAt"
     from "AutomationEnrollmentJob"
     where "tenantId" = $1 and "automationId" = $2
     order by "createdAt" desc
     limit 20`,
    [user.tenantId, automationId],
  );
}

async function resolveAutomationJobUser(job: any, fallbackUser?: TenantUser, client?: Queryable): Promise<TenantUser> {
  if (fallbackUser && fallbackUser.tenantId === job.tenantId) return fallbackUser;
  if (job.userId) {
    const user = await queryOne<TenantUser & Record<string, unknown>>(
      'select id, name, email, "tenantId" from "User" where id = $1 and "tenantId" = $2 limit 1',
      [job.userId, job.tenantId],
      client,
    );
    if (user?.id) return user;
  }
  const user = await queryOne<TenantUser & Record<string, unknown>>(
    `select id, name, email, "tenantId" from "User" where "tenantId" = $1 and status = 'ACTIVE' limit 1`,
    [job.tenantId],
    client,
  );
  return user ?? { id: "automation-worker", tenantId: job.tenantId };
}

// WP07 (F04): this internal helper is shared by two genuinely different callers --
// processDueAutomationJobsForTenant (a normal authenticated request, real ambient tenant
// context present, `input.tenantId` set) and processDueAutomationJobs (the worker's own
// platform-wide sweep, no tenantId, no ambient context at all -- BACKGROUND_JOB, disposition
// B). Rather than converting the whole shared function (which would incorrectly bypass RLS for
// the normal per-tenant caller), only the no-tenantId/worker-sweep branch uses the system pool.
// How long a claim on a delayed step is honoured before another worker may take it over
// (a run is at most a few hundred steps with 10 s webhook calls; this is far above that).
export const AUTOMATION_QUEUE_LEASE_MS = 10 * 60 * 1000;
export const AUTOMATION_QUEUE_MAX_ATTEMPTS = 3;

async function processDueAutomationJobsInternal(input: { tenantId?: string; fallbackUser?: TenantUser; limit: number }) {
  const scoped = Boolean(input.tenantId);
  const readMany = scoped ? query : queryAsSystem;
  const readOne = scoped ? queryOne : queryOneAsSystem;
  const write = scoped ? execute : executeAsSystem;
  // Runs paused at a "wait" webhook are RUNNING between segments; one that stays RUNNING for 15
  // minutes lost its process. Worker sweep only (system pool, stale RUNNING rows only).
  if (!scoped) {
    await executeAsSystem(
      `update "AutomationExecution" set status = 'FAILED', error = 'AUTOMATION_RUN_INTERRUPTED', "completedAt" = now()
        where status = 'RUNNING' and "startedAt" < now() - interval '15 minutes'
          and "tenantId" in (select id from "Tenant" where status = 'ACTIVE')`,
    ).catch((error) => console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "AUTOMATION_STALE_RUN_SWEEP_FAILED", error: redactForLog(error instanceof Error ? error.message : String(error)) })));
  }
  const values: unknown[] = [new Date().toISOString(), input.limit];
  const tenantClause = scoped ? ' and q."tenantId" = $3' : "";
  if (scoped) values.push(input.tenantId);
  // Due: waiting steps whose time has come, and claims whose lease ran out. A suspended
  // workspace's steps wait until it is reactivated.
  const due = await readMany<{ id: string }>(
    `select q.id from "AutomationQueue" q
      join "Tenant" t on t.id = q."tenantId" and t.status = 'ACTIVE'
      where ((q.status = 'PENDING' and q."runAt" <= $1) or (q.status = 'RUNNING' and q."leaseExpiresAt" <= $1))${tenantClause}
      order by q."runAt" asc
      limit $2`,
    values,
  );
  let processed = 0;
  let failed = 0;
  for (const { id } of due) {
    // Atomic claim: of two callers that read the same row, only one update matches.
    const job = await readOne<any>(
      `update "AutomationQueue"
          set status = 'RUNNING', attempts = attempts + 1, "leaseExpiresAt" = $2, "updatedAt" = now()
        where id = $1
          and ((status = 'PENDING' and "runAt" <= now()) or (status = 'RUNNING' and "leaseExpiresAt" <= now()))
        returning id, "tenantId", "userId", "automationId", "entityType", "entityId", record, "resumeNodeIds", attempts`,
      [id, new Date(Date.now() + AUTOMATION_QUEUE_LEASE_MS).toISOString()],
    );
    if (!job) continue;
    const attempts = Number(job.attempts);
    const retry = attempts < AUTOMATION_QUEUE_MAX_ATTEMPTS;
    const { [AI_HOLD]: storedOrigin, [ENTRY_HOLD]: storedEntry, ...record } = (job.record ?? {}) as Record<string, unknown>;
    const stored = readAiOrigin(storedOrigin), aiOrigin = stored && { ...stored, waits: undefined };
    const entry = readEntryOrigin(storedEntry), entryOrigin = entry && { ...entry, waits: undefined };
    const context = { mode: "RESUME", queueId: job.id, attempt: attempts, willRetry: retry, ...(stored?.only || stored?.waits || entry?.only || entry?.waits ? { confirmedStep: true } : {}) };
    // Every queue write below is fenced: it only applies while this worker still holds the claim
    // (attempts is the fencing token).
    const FENCE = "where id = $1 and status = 'RUNNING' and attempts = $2";

    // The queue row's outcome after a failed run, in its own statement: the run's transaction is
    // gone. The run-history row was already written by runAutomationInSegments.
    const recordQueueFailure = async (message: string) => (await write(
      `update "AutomationQueue" set status = $1, "lastError" = $2, "runAt" = coalesce($3::timestamptz, "runAt"), "leaseExpiresAt" = null, "updatedAt" = now()
        where id = $4 and status = 'RUNNING' and attempts = $5`,
      [retry ? "PENDING" : "FAILED", message.slice(0, 2000), retry ? new Date(Date.now() + attempts * attempts * 60_000).toISOString() : null, job.id, attempts],
    )) > 0;

    if (attempts > AUTOMATION_QUEUE_MAX_ATTEMPTS) {
      // Its claims kept running out (the process died during the run each time).
      const message = "AUTOMATION_QUEUE_ABANDONED: the step stopped before finishing too many times";
      if (await recordQueueFailure(message)) {
        await write(
          `insert into "AutomationExecution"
            (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "workflowSnapshot", "startedAt", "completedAt", error)
           values ($1, $2, $3, 'FAILED', $4, $5, $6, $7, null, now(), now(), $8)`,
          [randomUUID(), job.tenantId, job.automationId, job.entityType, job.entityId, { ...context, willRetry: false }, { steps: [], mode: "RESUME" }, message],
        );
        failed += 1;
      }
      continue;
    }

    const workerUser: TenantUser = { id: "automation-worker", tenantId: job.tenantId };
    const user = await withTransaction(workerUser, (client) => resolveAutomationJobUser(job, input.fallbackUser, client));
    const automation = await getAutomationForTenant(user, job.automationId);
    // Archived, switched off, or the tenant turned Automations off since the step was queued:
    // cancel rather than run a workflow they no longer want, or drop it silently.
    if (!automation || !automation.isActive || automation.deletedAt || !(await isFeatureEnabledForTenant(job.tenantId, "automationEnabled"))) {
      await write(`update "AutomationQueue" set status = $1, "leaseExpiresAt" = null, "updatedAt" = now() where id = $2 and status = 'RUNNING' and attempts = $3`, ["CANCELLED", job.id, attempts]);
      continue;
    }

    const executionId = randomUUID();
    let outcome: AutomationRunOutcome;
    try {
      outcome = await withEntryOrigin(entryOrigin, () => withAiOrigin(aiOrigin, () => runAutomationInSegments({
        user, automation, entityType: job.entityType, entityId: job.entityId, record,
        executionId,
        context,
        logExtra: { mode: "RESUME" },
        startNodeIds: Array.isArray(job.resumeNodeIds) ? job.resumeNodeIds : [],
        resumeJobId: job.id,
        confirmedWait: stored?.waits || entry?.waits,
        releasedEntry: entry?.only || entry?.waits,
        retry: attempts > 1,
        idempotencyBase: `queue:${job.id}`,
        transactionUser: workerUser,
        hooks: {
          beforeCommit: async (client, state) => {
            const rows = state.status === "RUNNING"
              // Paused at a "wait" webhook: if this worker dies during the call, the retry starts at the webhook.
              ? await execute(`update "AutomationQueue" set "resumeNodeIds" = $3, "updatedAt" = now() ${FENCE}`, [job.id, attempts, jsonbParam(state.checkpoint)], client)
              : state.status === "FAILED"
                ? await execute(`update "AutomationQueue" set status = 'FAILED', "lastError" = $3, "leaseExpiresAt" = null, "updatedAt" = now() ${FENCE}`, [job.id, attempts, String(state.error).slice(0, 2000)], client)
                : await execute(`update "AutomationQueue" set status = 'COMPLETED', "lastError" = null, "leaseExpiresAt" = null, "updatedAt" = now() where id = $1 and status = 'RUNNING' and attempts = $2`, [job.id, attempts], client);
            // Someone else owns the row now (a journey cancelled it, or the claim was taken over).
            if (!rows) throw new Error("AUTOMATION_QUEUE_LEASE_LOST");
          },
          // Past the webhook: a later retry starts after it, never repeating committed steps.
          afterCall: async (resumeNodeIds) => (await write(
            `update "AutomationQueue" set "resumeNodeIds" = $3, "leaseExpiresAt" = $4, "updatedAt" = now() ${FENCE}`,
            [job.id, attempts, jsonbParam(resumeNodeIds), new Date(Date.now() + AUTOMATION_QUEUE_LEASE_MS).toISOString()],
          )) > 0,
          // A failed "wait" webhook ends the run as designed: no retry.
          afterStop: async (error) => {
            await write(`update "AutomationQueue" set status = 'FAILED', "lastError" = $3, "leaseExpiresAt" = null, "updatedAt" = now() ${FENCE}`, [job.id, attempts, error.slice(0, 2000)]);
          },
        },
      })));
    } catch (error) {
      // One job's error must not abort the batch: record it for this row and go on.
      const message = await recordRunnerCrash(user, automation, job.entityType, job.entityId, executionId, context, error);
      if (await recordQueueFailure(message).catch(() => false)) failed += 1;
      continue;
    }
    if (outcome.status === "LEASE_LOST") continue;
    if (outcome.status === "FAILED") {
      // A rolled-back failure is retried with back-off; a stop at a webhook is not.
      if (!outcome.rolledBack || (await recordQueueFailure(outcome.error ?? "Automation resume failed"))) failed += 1;
      continue;
    }
    processed += 1;
  }
  return { processed, failed };
}

export async function processDueAutomationJobsForTenant(user: TenantUser, limit = 25) {
  if (!user.tenantId) return { processed: 0, failed: 0 };
  return processDueAutomationJobsInternal({ tenantId: user.tenantId, fallbackUser: user, limit });
}

export async function processDueAutomationJobs(limit = 50) {
  return processDueAutomationJobsInternal({ limit });
}
