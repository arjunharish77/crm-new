import { queryOne } from "@/lib/db/query";
import { listAssignmentRulesForTenant } from "@/lib/server/admin-modules";
import type { DistributionTrace } from "@/lib/server/distribution-engine";
import type { McpCaller } from "@/lib/server/mcp/access";
import { closedCustomFields } from "@/lib/server/mcp/open-fields";
import { getRecordHistoryForUser } from "@/lib/server/record-history";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { compact, cut } from "@/mcp/inputs";

// "Why did this lead go to this person?": the owner changes in the record's own history, and what the
// assignment rule looked at when it chose. The caller has opened the record and is a workspace admin (rules
// are theirs to see, as in Settings › Automation › Assignment rules).

const HISTORY_PAGES = 4;
const MAX_CHANGES = 20;
const MAX_PEOPLE = 50;

/** The words of the rule window (settings/automation/assignment-rules/rule-builder.tsx). */
const STRATEGIES: Record<string, string> = {
  ROUND_ROBIN: "people take turns",
  LOAD_BASED: "the person with the fewest open records",
  SKILL_BASED: "people with every skill asked for take turns",
  WEIGHTED: "people take turns, and a bigger share gets more records",
  STICKY_TO_OWNER: "the person who already owns the related record; otherwise people take turns",
  TERRITORY_BASED: "the sales group whose territory includes the record's value",
};

type Reader = McpCaller["user"];

export async function ownerStory(caller: McpCaller, reader: Reader, type: "LEAD" | "OPPORTUNITY", recordId: string, currentOwnerId: string | null) {
  const [changes, rule] = await Promise.all([ownerChanges(reader, type, recordId), lastRuleDecision(caller, reader, type, recordId, currentOwnerId)]);
  return { changes: changes.found, ...(changes.more ? { olderChangesLeftOut: true } : {}), lastRuleDecision: rule };
}

async function ownerChanges(reader: Reader, type: "LEAD" | "OPPORTUNITY", recordId: string) {
  const found: Array<Record<string, unknown>> = [];
  let cursor: string | null = null;
  for (let page = 0; page < HISTORY_PAGES; page++) {
    const history = await getRecordHistoryForUser(reader as any, type, recordId, cursor);
    for (const entry of history.items) {
      const owner = entry.changes.find((change) => change.field === "ownerId");
      if (owner) found.push(compact({ at: entry.at, from: owner.beforeUnknown ? null : owner.before ?? "nobody", to: owner.after ?? "nobody", by: entry.by.text, when: entry.action === "CREATE" ? "the record was added" : null, reason: cut(entry.reason, 500) }));
    }
    cursor = history.nextCursor;
    if (!cursor || found.length >= MAX_CHANGES) break;
  }
  return { found: found.slice(0, MAX_CHANGES), more: !!cursor || found.length > MAX_CHANGES };
}

type LogRow = { ruleId: string; assignedToId: string; person: string | null; reason: string | null; trace: DistributionTrace[] | null; assignedAt: Date | string };

async function lastRuleDecision(caller: McpCaller, reader: Reader, type: "LEAD" | "OPPORTUNITY", recordId: string, currentOwnerId: string | null) {
  const log = await queryOne<LogRow>(
    `select a."ruleId", a."assignedToId", u.name as person, a.reason, a.trace, a."assignedAt" from "AssignmentLog" a
       left join "User" u on u.id = a."assignedToId" and u."tenantId" = a."tenantId"
      where a."tenantId" = $1 and a."entityType" = $2 and a."entityId" = $3 and a."ruleId" is not null
      order by a."assignedAt" desc, a.id desc limit 1`,
    [reader.tenantId, type, recordId]);
  if (!log) return null;
  const steps = Array.isArray(log.trace) ? log.trace : [];
  const step = steps.find((entry) => entry.ruleId === log.ruleId);
  const people = step?.candidates ?? [];
  // The rule as it is today, which may have been changed since. Off with its module: then only what was kept then.
  const rules = await listAssignmentRulesForTenant(reader as any).catch((error) => { if (String(error?.message).startsWith("MODULE_DISABLED")) return []; throw error; });
  const now = rules.find((entry) => entry.id === log.ruleId);
  const part = type === "LEAD" ? "leads" : "opportunities";
  const all = Array.isArray(now?.config.conditions) ? now.config.conditions as Array<{ field?: unknown; operator?: unknown; value?: unknown }> : [];
  const keyOf = (entry: { field?: unknown }) => String(entry.field).replace(/^customFields\./, "");
  // A condition says what the record holds, so one on a field that AI apps never get stays out, by name too.
  const closed = await closedCustomFields(caller, [...new Set(all.map(keyOf))]);
  const conditions = all.filter((entry) => !closed.has(keyOf(entry)) && !isFieldHidden(reader as any, part, keyOf(entry)));
  const leftOut = all.length - conditions.length;
  return {
    at: log.assignedAt, wentTo: log.person, stillTheOwner: log.assignedToId === currentOwnerId,
    rule: step?.ruleName ?? now?.name ?? "A rule that isn't there any more",
    chooses: STRATEGIES[String(step?.strategy ?? now?.strategy).toUpperCase()] ?? null,
    ...(step?.usedFallback ? { usedFallback: "Nobody in the rule could take it, so it went to the rule's fallback person." } : {}),
    peopleItLookedAt: people.slice(0, MAX_PEOPLE).map((person) => compact({ name: person.name, result: person.id === log.assignedToId ? "chosen" : person.excludedReason ? `left out: ${person.excludedReason}` : "could have had it" })),
    ...(people.length > MAX_PEOPLE ? { morePeople: people.length - MAX_PEOPLE } : {}),
    rulesThatMatchedBeforeWithNobodyFree: steps.filter((entry) => entry !== step && !entry.selectedUserId).map((entry) => entry.ruleName).filter(Boolean),
    ruleToday: now ? compact({ name: now.name, on: now.isActive, appliesWhen: conditions.map((entry) => compact({ field: String(entry.field), operator: String(entry.operator ?? "equals"), value: entry.value })), conditionsLeftOut: leftOut ? `${leftOut} more, on a field that isn't shown here` : null }) : "It isn't in the list of rules any more, or assignment rules are switched off.",
  };
}
