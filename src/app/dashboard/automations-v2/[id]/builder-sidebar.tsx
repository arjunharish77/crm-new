"use client";

import { automationRunStatusLabel, describeAutomationRunError, describeWebhookDelivery } from "@/lib/automation-run-errors";
import { afterDayNote } from "@/lib/after-day-note";
import { SourceValues } from "@/components/leads/source-values";
import { TRIGGERS_NOTHING_STARTS, stepName } from "@/components/automations/trigger-types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Plus, Trash2, History } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { ENGAGEMENT_TRIGGER_NOTE, OPEN_ESTIMATE_CAVEAT, SUSPECTED_AUTOMATED_NOTE } from "@/lib/automation-engagement-copy";
import { cn } from "@/lib/utils";
import { ExecutionLogViewer } from "@/components/automation/execution-log-viewer";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { MultiValueDropdown } from "./builder-shared";
import { TriggerChoices, TriggerSettings } from "./trigger-settings";
import type { AutomationBuilder } from "./use-automation-builder";

// The builder's side panel (Designer, History and Steps tabs), moved here from page.tsx unchanged.
export function BuilderSidebar({ s }: { s: AutomationBuilder }) {
    const { activePanel, nodes, selectedNode, setAddAfterNodeId, triggerType, setTriggerType, getAvailableTriggerTypes, tabValue, setTabValue, executions, activityTypes, opportunityTypes, triggerOpportunityTypeId, setTriggerOpportunityTypeId, triggerActivityTypeId, setTriggerActivityTypeId, triggerAppId, setTriggerAppId, triggerIncludeSuspected, setTriggerIncludeSuspected, triggerEventName, setTriggerEventName, availableAutomationApps, maxExecutionsPerRecord, setMaxExecutionsPerRecord, maxStepsPerRun, setMaxStepsPerRun, currentValues, setCurrentValues, currentValuesOffered, exitConditionLogic, setExitConditionLogic, exitConditions, onNodeClick, addNode, stepOutline, focusStep, updateExitCondition, addExitCondition, removeExitCondition, triggerScope, isOpportunityScopedTrigger, isActivityScopedTrigger, allConditionFields, fieldMetaForValue, fieldOptionsForValue, isLeadSource } = s;
    return (
        <>
                {/* Sidebar - Node Palette & Config */}
                <div className="builder-panel builder-library border-r bg-card" data-active={activePanel === "library"}>
                    <Tabs value={String(tabValue)} onValueChange={(v) => setTabValue(Number(v))}>
                        <TabsList aria-label="Builder panel" className="px-1">
                            <TabsTrigger value="0">Designer</TabsTrigger>
                            <TabsTrigger value="1">History</TabsTrigger>
                            <TabsTrigger value="2">Steps</TabsTrigger>
                        </TabsList>
                    </Tabs>

                    {tabValue === 2 ? (
                        // The steps as a list in flow order (UI/UX plan deferred item): for working
                        // without dragging on the canvas, and for keyboard and screen-reader use.
                        <div className="flex-1 overflow-y-auto p-3">
                            <p className="mb-2 px-1 text-xs text-muted-foreground">Steps in the order they run. Select a step on the canvas or here and press <kbd className="rounded border px-1">A</kbd> to add a step after it.</p>
                            <ol className="space-y-1">
                                {stepOutline.map(({ node, depth, viaLabel, connected }) => {
                                    const type = String(node.data?.type ?? "");
                                    const isSelected = selectedNode?.id === node.id;
                                    return (
                                        <li key={node.id} style={{ paddingLeft: `${Math.min(depth, 6) * 12}px` }}>
                                            <div className={cn("flex flex-wrap items-center gap-1 rounded-md border px-2 py-1.5", isSelected && "border-primary bg-primary/5")}>
                                                <button type="button" className="min-w-0 flex-1 basis-32 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => focusStep(node)}>
                                                    <span className="block truncate text-sm font-medium">{viaLabel ? <span className="text-muted-foreground">{viaLabel} → </span> : null}{stepName(node.data, triggerType)}</span>
                                                    <span className="block text-xs text-muted-foreground">{type === "branch" ? "Branch" : type.replace(/_/g, " ")}{connected ? "" : " · not connected"}</span>
                                                </button>
                                                {type !== "branch" ? <Button size="sm" variant="ghost" onClick={() => onNodeClick({} as React.MouseEvent, node)}>Configure</Button> : null}
                                                <Button size="sm" variant="ghost" aria-label={`Add a step after ${stepName(node.data, triggerType)}`} onClick={() => setAddAfterNodeId(node.id)}><Plus className="size-4" /></Button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ol>
                        </div>
                    ) : tabValue === 0 ? (
                        <div className="flex-1 overflow-y-auto p-3">
                            <div className="space-y-4">
                            {/* Basic Info */}
                            <div className="mb-4">
                                <p className="mb-1.5 px-1 text-xs font-semibold text-muted-foreground">
                                    Details
                                </p>
                                <div className="space-y-3">
                                    <div className="space-y-1.5">
                                        <Label>Trigger</Label>
                                        <Select value={triggerType} onValueChange={(value) => setTriggerType(value)}>
                                            <SelectTrigger aria-label="Trigger" className="w-full">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <TriggerChoices triggers={getAvailableTriggerTypes(triggerType)} />
                                            </SelectContent>
                                        </Select>
                                        {TRIGGERS_NOTHING_STARTS.has(triggerType) ? <p className="text-xs text-destructive">Nothing in the CRM starts this yet. Choose another trigger.</p> : null}
                                    </div>
                                    <TriggerSettings s={s} />
                                    {isOpportunityScopedTrigger && (
                                        <div className="space-y-1.5">
                                            <Label>Opportunity type</Label>
                                            <Select value={triggerOpportunityTypeId} onValueChange={(value) => setTriggerOpportunityTypeId(String(value))}>
                                                <SelectTrigger aria-label="Opportunity type" className="w-full">
                                                    <SelectValue />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    {opportunityTypes.map((type) => (
                                                        <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                        </div>
                                    )}
                                    {isActivityScopedTrigger && (
                                        <div className="space-y-1.5">
                                            <Label>Activity type</Label>
                                            <Select value={triggerActivityTypeId} onValueChange={(value) => setTriggerActivityTypeId(String(value))}>
                                                <SelectTrigger aria-label="Activity type" className="w-full">
                                                    <SelectValue />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    {activityTypes.map((type) => (
                                                        <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                        </div>
                                    )}
                                    {["COMMUNICATION_DELIVERED", "COMMUNICATION_OPENED", "COMMUNICATION_CLICKED", "COMMUNICATION_BOUNCED", "COMMUNICATION_COMPLAINED", "COMMUNICATION_UNSUBSCRIBED"].includes(triggerType) && (
                                        <div className="space-y-2 rounded-lg border bg-muted/20 p-3 text-xs leading-5 text-muted-foreground">
                                            <p>{ENGAGEMENT_TRIGGER_NOTE}</p>
                                            {triggerType === "COMMUNICATION_OPENED" && <p role="note" className="font-medium text-foreground">{OPEN_ESTIMATE_CAVEAT}</p>}
                                            {(triggerType === "COMMUNICATION_OPENED" || triggerType === "COMMUNICATION_CLICKED") && (
                                                <>
                                                    <p>{SUSPECTED_AUTOMATED_NOTE}</p>
                                                    <div className="flex items-center justify-between gap-3">
                                                        <Label htmlFor="trigger-include-suspected" className="text-xs">Include events that look automated</Label>
                                                        <Switch id="trigger-include-suspected" checked={triggerIncludeSuspected} onCheckedChange={(checked) => setTriggerIncludeSuspected(checked === true)} />
                                                    </div>
                                                </>
                                            )}
                                        </div>
                                    )}
                                    {/* An application's and a portal's automations always use them. */}
                                    {currentValuesOffered && triggerScope !== "application" && triggerScope !== "portal" && (
                                        <div className="space-y-1.5 rounded-lg border p-3">
                                            <div className="flex items-center justify-between gap-3">
                                                <Label htmlFor="automation-current-values">Use up-to-date details</Label>
                                                <Switch id="automation-current-values" aria-describedby="automation-current-values-help" checked={currentValues} onCheckedChange={(checked) => setCurrentValues(checked === true)} />
                                            </div>
                                            <p id="automation-current-values-help" className="text-xs leading-5 text-muted-foreground">
                                                Conditions and messages read the lead and the opportunity as they are at that moment, with your own fields. An email without a &ldquo;To&rdquo; goes to the lead. Check the steps before you turn this on: messages that weren&apos;t sent until now may start going out.
                                            </p>
                                        </div>
                                    )}
                                    {triggerScope === "app_event" && (
                                        <>
                                            <div className="space-y-1.5">
                                                <Label>App (leave unset for any app)</Label>
                                                <Select value={triggerAppId || "__any__"} onValueChange={(value) => setTriggerAppId(value === "__any__" ? "" : value)}>
                                                    <SelectTrigger aria-label="App (leave unset for any app)" className="w-full">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="__any__">Any app</SelectItem>
                                                        {availableAutomationApps.map((app) => (
                                                            <SelectItem key={app.appId} value={app.appId}>{app.appName}</SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                            <div className="space-y-1.5">
                                                <Label>Event name (leave blank for any event)</Label>
                                                <Input aria-label="Event name (leave blank for any event)" value={triggerEventName} onChange={(e) => setTriggerEventName(e.target.value)} placeholder="e.g. order.completed" />
                                            </div>
                                        </>
                                    )}
                                </div>
                            </div>

                            {/* Node Add Guidance */}
                            <div className="mb-4">
                                <p className="mb-1.5 px-1 text-xs font-semibold text-muted-foreground">
                                    Add steps
                                </p>
                                <div className="rounded-lg border bg-muted/20 p-3">
                                    <p className="text-xs leading-5 text-muted-foreground">
                                        Use the + button on a node to add the next step. Branch nodes automatically create their paths.
                                    </p>
                                    {nodes.length === 0 && (
                                        <Button className="mt-3" onClick={() => addNode("trigger")}>
                                            Add trigger
                                        </Button>
                                    )}
                                </div>
                            </div>
                            <div className="mb-4">
                                <p className="mb-1.5 px-1 text-xs font-semibold text-muted-foreground">
                                    Safety guards
                                </p>
                                <div className="space-y-3 rounded-lg border p-3">
                                    <div className="grid items-end gap-2 sm:grid-cols-2">
                                        <div className="space-y-1.5">
                                            <Label>Max runs per record</Label>
                                            <Input aria-label="Max runs per record"
                                                type="number"
                                                min={1}
                                                max={100}
                                                value={maxExecutionsPerRecord}
                                                onChange={(event) => setMaxExecutionsPerRecord(Math.max(1, Number(event.target.value || 1)))}
                                            />
                                        </div>
                                        <div className="space-y-1.5">
                                            <Label>Max steps per run</Label>
                                            <Input aria-label="Max steps per run"
                                                type="number"
                                                min={1}
                                                max={500}
                                                value={maxStepsPerRun}
                                                onChange={(event) => setMaxStepsPerRun(Math.max(1, Number(event.target.value || 1)))}
                                            />
                                        </div>
                                    </div>
                                    <div className="space-y-2 rounded-md bg-muted/30 p-2">
                                        <div className="flex items-center justify-between gap-2">
                                            <div>
                                                <p className="text-xs font-semibold">Exit conditions</p>
                                                <p className="text-xs text-muted-foreground">Stop before running when these match.</p>
                                            </div>
                                            <Button variant="outline" size="sm" onClick={addExitCondition}>
                                                <Plus className="size-3.5" />
                                                Add
                                            </Button>
                                        </div>
                                        {exitConditions.length > 0 ? (
                                            <Select value={exitConditionLogic} onValueChange={(value) => setExitConditionLogic(value as "AND" | "OR")}>
                                                <SelectTrigger aria-label="When to exit" className="h-8"><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="OR">Exit when any condition matches</SelectItem>
                                                    <SelectItem value="AND">Exit when all conditions match</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        ) : null}
                                        <div className="space-y-2">
                                            {exitConditions.map((condition, index) => {
                                                const options = fieldOptionsForValue(condition.field);
                                                const valueDisabled = ['contains_data', 'not_contains_data'].includes(condition.operator || 'equals');
                                                const dayNote = afterDayNote(condition, fieldMetaForValue(condition.field)?.type);
                                                return (
                                                    <div key={index} className="grid gap-2 rounded-md border bg-background p-2">
                                                        <Select value={condition.field || ""} onValueChange={(value) => updateExitCondition(index, { field: value, value: "" })}>
                                                            <SelectTrigger aria-label="Field" className="h-8"><SelectValue placeholder="Field" /></SelectTrigger>
                                                            <SelectContent>
                                                                {allConditionFields.map((field) => (
                                                                    <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>
                                                                ))}
                                                            </SelectContent>
                                                        </Select>
                                                        <div className="grid gap-2 sm:grid-cols-[130px_1fr_auto]">
                                                            <Select value={condition.operator || "equals"} onValueChange={(value) => updateExitCondition(index, { operator: value })}>
                                                                <SelectTrigger aria-label="Comparison" className="h-8"><SelectValue /></SelectTrigger>
                                                                <SelectContent>
                                                                    <SelectItem value="equals">Is</SelectItem>
                                                                    <SelectItem value="not_equals">Is not</SelectItem>
                                                                    <SelectItem value="in">Is one of</SelectItem>
                                                                    <SelectItem value="not_in">Is not one of</SelectItem>
                                                                    <SelectItem value="contains">Contains</SelectItem>
                                                                    <SelectItem value="contains_data">Has value</SelectItem>
                                                                    <SelectItem value="not_contains_data">No value</SelectItem>
                                                                    <SelectItem value="greater_than">Greater than</SelectItem>
                                                                    <SelectItem value="less_than">Less than</SelectItem>
                                                                    <SelectItem value="before">Before</SelectItem>
                                                                    <SelectItem value="after">After</SelectItem>
                                                                </SelectContent>
                                                            </Select>
                                                            {isLeadSource(condition.field) && !valueDisabled && condition.operator !== 'contains' ? (
                                                                <SourceValues size="sm" ariaLabel="Value" value={condition.value} onChange={(value) => updateExitCondition(index, { value })} />
                                                            ) : options.length > 0 && !valueDisabled ? (
                                                                <MultiValueDropdown
                                                                    options={options}
                                                                    value={condition.value}
                                                                    onChange={(value) => updateExitCondition(index, { value })}
                                                                    className="h-8 w-full"
                                                                />
                                                            ) : (
                                                                <Input aria-label="Value"
                                                                    className="h-8"
                                                                    value={valueDisabled ? "" : condition.value || ""}
                                                                    disabled={valueDisabled}
                                                                    placeholder={valueDisabled ? "Not required" : "Value"}
                                                                    onChange={(event) => updateExitCondition(index, { value: event.target.value })}
                                                                />
                                                            )}
                                                            <Button variant="ghost" size="icon-sm" onClick={() => removeExitCondition(index)} aria-label="Remove exit condition">
                                                                <Trash2 className="size-4" />
                                                            </Button>
                                                            {dayNote ? <p className="col-span-full text-xs text-muted-foreground">{dayNote}</p> : null}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>
                                </div>
                            </div>
                            </div>

                        </div>
                    ) : (
                        <div className="flex-1 overflow-y-auto p-3">
                            <p className="mb-1.5 px-1 text-xs font-semibold text-muted-foreground">
                                Execution log
                            </p>
                            {executions.length === 0 ? (
                                <div className="p-5 text-center">
                                    <p className="text-sm text-muted-foreground/60">No executions yet</p>
                                </div>
                            ) : (
                                <div className="mt-3 space-y-3">
                                    {executions.map((exe) => (
                                        <div key={exe.id} className="rounded-2xl border p-3">
                                            <div className="mb-1.5 flex items-center justify-between">
                                                <Badge
                                                    variant="outline"
                                                    className={cn(
                                                        "h-5 text-xs font-bold",
                                                        exe.status === 'COMPLETED' && "border-status-success bg-status-success text-status-success-foreground",
                                                        exe.status === 'FAILED' && "border-destructive/30 bg-destructive/10 text-destructive",
                                                        exe.status !== 'COMPLETED' && exe.status !== 'FAILED' && "border-primary/30 bg-primary/10 text-primary"
                                                    )}
                                                >
                                                    {automationRunStatusLabel(exe.status)}
                                                </Badge>
                                                <span className="text-xs text-muted-foreground">
                                                    {formatWorkspaceDateTime(exe.startedAt)}
                                                </span>
                                            </div>
                                            <p className="text-xs font-semibold">
                                                {String(exe.entityType || "Record").replace(/_/g, " ")}
                                            </p>
                                            {exe.error ? (
                                                <p className="mt-1 break-words text-xs text-destructive">{describeAutomationRunError(exe.error)}</p>
                                            ) : null}
                                            {Array.isArray(exe.webhookDeliveries) && exe.webhookDeliveries.length > 0 ? (
                                                <ul className="mt-1 space-y-1">
                                                    {exe.webhookDeliveries.map((delivery: any) => (
                                                        <li key={delivery.id} className="text-xs text-muted-foreground">
                                                            {describeWebhookDelivery(delivery)}
                                                            {Array.isArray(delivery.attemptLog) && delivery.attemptLog.length > 0 ? (
                                                                <details className="mt-0.5">
                                                                    <summary className="cursor-pointer">Each try</summary>
                                                                    <ol className="ml-4 list-decimal">
                                                                        {delivery.attemptLog.map((entry: any) => (
                                                                            <li key={entry.attempt}>
                                                                                {formatWorkspaceDateTime(entry.at)}: {entry.result === "DELIVERED" ? `delivered (HTTP ${entry.httpStatus})` : describeAutomationRunError(entry.result)}
                                                                            </li>
                                                                        ))}
                                                                    </ol>
                                                                </details>
                                                            ) : null}
                                                        </li>
                                                    ))}
                                                </ul>
                                            ) : null}
                                            {exe.executionLog?.steps && (
                                                <div className="mt-2 border-t pt-2">
                                                    <ExecutionLogViewer steps={exe.executionLog.steps} />
                                                </div>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </div>
        </>
    );
}
