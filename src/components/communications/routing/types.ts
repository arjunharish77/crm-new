import type { SenderCategory } from "@/lib/communication-senders/constants";
import type { RoutingConditions } from "@/lib/communication-senders/routing";

// Shapes returned by /api/communications/routing-rules (src/lib/server/comm-routing-rules.ts).
export type RoutingSenderView = { id: string; name: string | null; address: string | null; status: string; categories: SenderCategory[]; blockedReason: string | null };

export type RoutingRuleView = {
    id: string;
    name: string;
    description: string | null;
    priority: number;
    status: "ACTIVE" | "DISABLED";
    version: number;
    categories: SenderCategory[];
    conditions: RoutingConditions;
    sender: RoutingSenderView;
    updatedAt: string | null;
};

type Option = { id: string; name: string };
export type RoutingAdminView = {
    rules: RoutingRuleView[];
    senders: RoutingSenderView[];
    defaults: Record<SenderCategory, string | null>;
    options: { users: Option[]; teams: Option[]; roles: Option[]; campaigns: Option[]; automations: Option[]; entryPoints: ReadonlyArray<{ value: string; label: string }> };
    limits: { rules: number; conditions: number };
};

export type RoutingRuleInput = {
    name: string;
    description: string;
    categories: SenderCategory[];
    conditions: RoutingConditions["conditions"];
    conditionLogic: "AND" | "OR";
    senderId: string;
    status: "ACTIVE" | "DISABLED";
};

export type RoutingPreviewView = {
    result: { ok: true; route: "EXPLICIT" | "RULE" | "DEFAULT"; sender: { id: string; name: string; address: string; replyTo: string | null } }
        | { ok: false; code: string; reason: string | null; senderId: string | null; message: string };
    decision: { reason: string | null; label: string | null; ruleId: string | null; ruleVersion: number | null };
    trace: Array<{ ruleId: string; version: number; priority: number; name: string; categoryMatches: boolean; matched: boolean }>;
};

export type RoutingVersionView = {
    version: number; name: string; description: string | null; priority: number | null; categories: SenderCategory[];
    conditions: RoutingConditions; senderId: string; status: string; changedBy: string | null; createdAt: string | null;
};
