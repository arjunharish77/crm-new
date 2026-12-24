// How the assignment rules list is ordered, numbered and checked. The server sends the rules in the
// order the engine tries them (ASSIGNMENT_RULE_ORDER_SQL in lib/server/distribution-engine.ts):
// ordinary rules from the top, then the default rule. Leads and opportunities never share rules,
// so each has its own 1, 2, 3.

export type OrderedRule = {
    id: string;
    name: string;
    entityType: string;
    priority: number;
    isActive?: boolean;
    isDefault?: boolean;
    type?: string;
    config?: Record<string, any> | null;
};

export type RuleSection<T> = { entityType: "LEAD" | "OPPORTUNITY"; title: string; rules: T[] };

export const RULE_ENTITY_LABELS: Record<string, { title: string; many: string }> = {
    LEAD: { title: "Lead rules", many: "leads" },
    OPPORTUNITY: { title: "Opportunity rules", many: "opportunities" },
};

function recordsWord(entityType: string) {
    return RULE_ENTITY_LABELS[entityType]?.many ?? "records";
}

/** Rules split by record type, in the order they're tried, default rules at the end. */
export function ruleSections<T extends OrderedRule>(rules: T[]): RuleSection<T>[] {
    return (["LEAD", "OPPORTUNITY"] as const)
        .map((entityType) => {
            const own = rules.filter((rule) => rule.entityType === entityType);
            return {
                entityType,
                title: RULE_ENTITY_LABELS[entityType].title,
                rules: [...own.filter((rule) => !rule.isDefault), ...own.filter((rule) => rule.isDefault)],
            };
        })
        .filter((section) => section.rules.length > 0);
}

export function ruleHasConditions(rule: OrderedRule) {
    if (rule.isDefault) return false;
    const conditions = rule.config?.conditions;
    return Array.isArray(conditions) && conditions.some((condition) => condition?.field);
}

/** True when the rule takes every record that reaches it, with no end date. */
function takesEverything(rule: OrderedRule, now: Date) {
    if (rule.isActive === false || ruleHasConditions(rule)) return false;
    const config = rule.config ?? {};
    // Outside its dates a rule is skipped, so one that hasn't started or will end isn't "never".
    if (config.activeUntil) return false;
    if (config.activeFrom && now < new Date(config.activeFrom)) return false;
    if (config.fallbackUserId) return true;
    // Territory rules only find people for records in a sales group's territory; a rule with nobody
    // in it finds no one. Both pass the record on to the next rule.
    if (rule.type === "TERRITORY_BASED") return false;
    return Boolean(config.salesGroupId) || (Array.isArray(config.userPool) && config.userPool.length > 0);
}

/** Position (from 1) and, when the rule can never be used, why. `rules` is one section's rules. */
export function describeRuleOrder<T extends OrderedRule>(rules: T[], now = new Date()) {
    let blocker: { rule: T; position: number } | null = null;
    return rules.map((rule, index) => {
        const position = index + 1;
        const warning = blocker && rule.isActive !== false ? unreachableWarning(rule, blocker) : null;
        if (!blocker && takesEverything(rule, now)) blocker = { rule, position };
        return { rule, position, warning };
    });
}

function unreachableWarning(rule: OrderedRule, blocker: { rule: OrderedRule; position: number }) {
    const records = recordsWord(rule.entityType);
    if (blocker.rule.isDefault) {
        return `Never used: rule ${blocker.position}, “${blocker.rule.name}”, is also a default rule and takes all remaining ${records}. Keep one default rule and pause or delete the other.`;
    }
    const fix = rule.isDefault
        ? "Add conditions to that rule, or pause it."
        : "Add conditions to that rule, or move this one above it.";
    return `Never used: rule ${blocker.position}, “${blocker.rule.name}”, has no conditions, so it takes all ${records} first. ${fix}`;
}

/** The priority that puts a new rule first, or after the other ordinary rules (above the default). */
export function priorityForNewRule(rules: OrderedRule[], entityType: string, place: "first" | "last") {
    const priorities = rules
        .filter((rule) => rule.entityType === entityType && !rule.isDefault)
        .map((rule) => Number(rule.priority) || 0);
    if (priorities.length === 0) return 1;
    return place === "first" ? Math.max(...priorities) + 1 : Math.min(...priorities) - 1;
}
