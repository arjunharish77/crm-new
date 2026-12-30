"use client";

import { memo } from "react";
import { Handle, Position, NodeProps } from "reactflow";
import {
    Zap,
    GitBranch,
    Database,
    Play,
    Mail,
    Webhook,
    Clock,
    MoreHorizontal,
    Plus,
    Trash2,
    Copy,
    User,
    MinusCircle,
    Square,
    Bell,
} from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { nodeColor } from './node-colors';
import { humanizeEnum } from "@/lib/display/status";

const ICONS: Record<string, any> = {
    trigger: Zap,
    condition: GitBranch,
    update_field: Database,
    create_activity: Play,
    send_email: Mail,
    webhook: Webhook,
    delay: Clock,
    wait: Clock,
    if_else: GitBranch,
    update_lead: Database,
    update_opportunity: Database,
    add_activity: Play,
    distribute_lead: GitBranch,
    distribute_opportunity: GitBranch,
    assign_owner: User,
    change_stage: Database,
    change_application_stage: Database,
    update_application: Database,
    notify_user: Bell,
    remove_tag: MinusCircle,
    increment_score: Database,
    clear_field: MinusCircle,
    stop: Square,
    branch: GitBranch,
};


function fieldText(value: unknown) {
    return String(value || "")
        .replace(/^(lead|opportunity|activity|application|portal)\./, "")
        .replace(/^customFields\./, "")
        .replace(/([A-Z])/g, " $1")
        .replace(/_/g, " ")
        .replace(/^./, (letter) => letter.toUpperCase());
}

function operatorText(value: unknown) {
    return String(value || "equals")
        .replace(/_/g, " ")
        .replace(/^./, (letter) => letter.toUpperCase());
}

function valueText(value: unknown) {
    if (value === null || value === undefined || value === "") return "set value";
    if (Array.isArray(value)) return value.join(", ");
    if (typeof value === "object") return "configured value";
    return String(value);
}

function summarizeNode(data: Record<string, any>) {
    const conditions = Array.isArray(data.conditions) ? data.conditions : data.field ? [data] : [];
    if (["condition", "compare", "multi_if_else"].includes(data.type) && conditions.length > 0) {
        const first = conditions[0];
        const suffix = conditions.length > 1 ? ` +${conditions.length - 1} more` : "";
        return `${fieldText(first.field)} ${operatorText(first.operator).toLowerCase()} ${valueText(first.value)}${suffix}`;
    }

    const updates = Array.isArray(data.updates) ? data.updates : data.field ? [data] : [];
    if (["update_field", "update_lead", "update_opportunity", "update_activity", "update_application"].includes(data.type) && updates.length > 0) {
        const first = updates[0];
        const suffix = updates.length > 1 ? ` +${updates.length - 1} more` : "";
        return `Set ${fieldText(first.field)} to ${valueText(first.value)}${suffix}`;
    }

    if (data.type === "assign_owner") return data.ownerName ? `Assign to ${data.ownerName}` : "Select owner";
    if (data.type === "change_stage") return data.stageName ? `Move to ${data.stageName}` : "Select stage";
    if (data.type === "change_application_stage") return data.stageName ? `Move to ${data.stageName}` : "Select stage";
    if (data.type === "wait") return data.duration ? `Wait ${data.duration} ${Number(data.duration) === 1 ? String(data.unit || "minutes").replace(/s$/, "") : data.unit || "minutes"}` : "Configure wait time";
    if (["create_task", "send_email"].includes(data.type)) return [data.title, data.templateName, data.subject].find((text) => typeof text === "string" && text.trim()) || "";
    if (["tag_lead", "remove_tag"].includes(data.type)) return data.value ? valueText(data.value) : "";
    if (data.type === "notify_user") return data.title || "Configure notification";
    if (data.type === "webhook") return data.url || "Configure webhook";
    if (data.type === "stop") return data.reason || "Stop this automation";
    return "";
}

export const ExpressiveNode = memo(({ data, selected }: NodeProps) => {
    const Icon = ICONS[data.type] || Zap;
    const color = nodeColor(data.type);
    const summary = summarizeNode(data);

    return (
        <div
            className={cn(
                "group relative flex min-w-[180px] items-center gap-3 rounded-3xl border-2 bg-card p-3 transition-all",
                selected ? "border-primary shadow-lg" : "border-border shadow-sm hover:border-primary/50 hover:shadow-md"
            )}
        >
            <Handle
                type="target"
                position={Position.Top}
                style={{
                    background: 'var(--primary)',
                    width: 10,
                    height: 10,
                    border: '2px solid var(--card)',
                }}
            />

            <div
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-card"
                style={{ backgroundColor: color, boxShadow: `0 4px 12px color-mix(in srgb, ${color} 30%, transparent)` }}
            >
                <Icon className="size-5" />
            </div>

            <div className="flex flex-col">
                <span className="mb-0.5 text-xs font-semibold text-muted-foreground">
                    {humanizeEnum(data.type)}
                </span>
                <span className="text-sm font-semibold leading-tight">{data.label}</span>
                {summary ? (
                    <span className="mt-1 max-w-[220px] truncate text-xs font-medium text-muted-foreground">
                        {summary}
                    </span>
                ) : null}
            </div>

            <div
                className={cn(
                    "ml-auto flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100",
                    selected && "opacity-100"
                )}
            >
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button aria-label="Clone node"
                            type="button"
                            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={(event) => {
                                event.stopPropagation();
                                data.onCloneNode?.(data.nodeId);
                            }}
                        >
                            <Copy className="size-3.5" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent>Clone node</TooltipContent>
                </Tooltip>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button aria-label="Delete node"
                            type="button"
                            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={(event) => {
                                event.stopPropagation();
                                data.onDeleteNode?.(data.nodeId);
                            }}
                        >
                            <Trash2 className="size-3.5" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent>Delete node</TooltipContent>
                </Tooltip>
                <MoreHorizontal className="size-3.5 self-center text-muted-foreground/50" />
            </div>

            <Handle
                type="source"
                position={Position.Bottom}
                style={{
                    background: 'var(--primary)',
                    width: 10,
                    height: 10,
                    border: '2px solid var(--card)',
                }}
            />
            <Tooltip>
                <TooltipTrigger asChild>
                    <button aria-label="Add next step"
                        type="button"
                        className="absolute -bottom-[18px] left-1/2 flex size-7 -translate-x-1/2 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-md hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                        onClick={(event) => {
                            event.stopPropagation();
                            data.onAddChild?.(data.nodeId);
                        }}
                    >
                        <Plus className="size-4" />
                    </button>
                </TooltipTrigger>
                <TooltipContent>Add next step</TooltipContent>
            </Tooltip>
        </div>
    );
});

ExpressiveNode.displayName = "ExpressiveNode";
