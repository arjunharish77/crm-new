"use client";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { afterDayNote } from "@/lib/after-day-note";
import { SourceValue, SourceValues } from "@/components/leads/source-values";
import { humanizeEnum } from "@/lib/display/status";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { SamplePayload, type SamplePayloadData } from "@/components/common/sample-payload";
import { Save, Split, User, Plus, Trash2, Info, Users } from "lucide-react";
import { DEFAULT_WORKSPACE_TIME_ZONE, getDisplaySettings } from "@/lib/date-format";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { WEBHOOK_DELIVERY_MODE_OPTIONS, WEBHOOK_STEP_PROBLEM_TEXT, webhookDeliveryMode, webhookStepProblem } from "@/lib/automation-webhook-step";
import { WHATSAPP_STEP } from "@/lib/whatsapp/automation-step";
import { WhatsAppStepSettings } from "@/components/whatsapp/settings/automation-step";
import { stepName } from "@/components/automations/trigger-types";
import { NODE_TYPES, MultiValueDropdown, STEP_EXPLANATIONS, messageTokens } from "./builder-shared";
import { TriggerChoices } from "./trigger-settings";
import { FieldValueInput } from "./field-value-input";
import type { AutomationBuilder } from "./use-automation-builder";
import { OPEN_ESTIMATE_CAVEAT, SUSPECTED_AUTOMATED_NOTE } from "@/lib/automation-engagement-copy";
import { pickableTypes } from "@/lib/type-choices";

const CATEGORY_LABELS: Record<string, string> = { TRANSACTIONAL: "Transactional", BUSINESS_COMMUNICATION: "Business communication", MARKETING: "Marketing" };

// What the step will send for an example lead, built by the server with the step's own code.
// Refreshed when the method, format or address change.
function WebhookStepSample({ url, method, phoneFormat }: { url: string; method: string; phoneFormat: string }) {
    const [sample, setSample] = useState<SamplePayloadData | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        const timer = setTimeout(() => {
            apiFetch<SamplePayloadData>("/automations/webhook-sample", { method: "POST", body: JSON.stringify({ url, method, phoneFormat }) })
                .then((data) => { if (!cancelled) { setSample(data); setError(null); } })
                .catch((e: any) => { if (!cancelled) setError(e?.message || "Could not build the sample"); })
                .finally(() => { if (!cancelled) setLoading(false); });
        }, 300);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [url, method, phoneFormat]);
    return (
        <div className="min-w-0 space-y-3 rounded-lg border p-3 md:col-span-2">
            <div>
                <h3 className="text-sm font-medium">What is sent</h3>
                <p className="text-xs text-muted-foreground">Values come from an example lead.</p>
            </div>
            <SamplePayload sample={sample} loading={loading} error={error} />
        </div>
    );
}

// The dialog that configures a step, moved here from page.tsx unchanged.
export function StepSettingsDialog({ s }: { s: AutomationBuilder }) {
    const { automationId, selectedNode, configDialogOpen, setConfigDialogOpen, description, triggerType, fieldMetaForValue, getAvailableTriggerTypes, activityTypes, opportunityTypes, users, teams, otherAutomations, taskPlaybooks, leadLists, availableAppActions, voiceBots, emailTemplates, nodes, nodeConfig, setNodeConfig, updateNodeConfig, closeStepDialog, updateMultiBranch, addMultiBranch, removeMultiBranch, updateCondition, addCondition, removeCondition, updateFieldUpdate, addFieldUpdate, removeFieldUpdate, updateSplitVariant, addSplitVariant, removeSplitVariant, stageOptions, allConditionFields, defaultConditionField, fieldOptionsForValue, isLeadSource, fieldOptionsForNode, applicationStageNames, applicationOwnFields, currentValues, triggerScope } = s;
    // P3 WP-3N: a send step that sends an approved template version (email only), and a wait step's events.
    const templateMode = selectedNode?.data?.type === 'send_email' && (nodeConfig.channel || 'EMAIL') === 'EMAIL' && (nodeConfig.contentMode === 'TEMPLATE' || (!nodeConfig.contentMode && !!nodeConfig.templateId));
    const waitEvents: string[] = Array.isArray(nodeConfig.events) && nodeConfig.events.length ? nodeConfig.events.map((value: unknown) => String(value)) : ['CLICKED'];
    // A webhook step can't be saved without a full web address.
    const webhookProblem = selectedNode?.data?.type === 'webhook' ? webhookStepProblem(nodeConfig) : null;
    const webhookUrlError = webhookProblem === 'URL_REQUIRED' || webhookProblem === 'URL_INVALID' ? WEBHOOK_STEP_PROBLEM_TEXT[webhookProblem] : null;
    const deliveryMode = webhookDeliveryMode(nodeConfig);
    return (
        <>
            <StandardDialog
                open={configDialogOpen && Boolean(selectedNode)}
                onClose={closeStepDialog}
                title={selectedNode ? stepName(selectedNode.data, triggerType) : "Step settings"}
                subtitle="Choose conditions and actions from controlled lists wherever values are known."
                maxWidth="md"
                actions={
                    <>
                        <Button variant="ghost" onClick={closeStepDialog}>Cancel</Button>
                        <Button
                            disabled={Boolean(webhookProblem)}
                            onClick={() => {
                                updateNodeConfig();
                                setConfigDialogOpen(false);
                            }}
                        >
                            Save step
                        </Button>
                    </>
                }
            >
                {selectedNode ? (
                    <div className="max-h-[72vh] space-y-4 overflow-y-auto pr-1">
                        <div className="grid gap-4 md:grid-cols-[1fr_220px]">
                            <div className="space-y-2">
                                <Label>Step name</Label>
                                <Input aria-label="Step name" value={nodeConfig.label || ""} onChange={(e) => setNodeConfig({ ...nodeConfig, label: e.target.value })} />
                            </div>
                            <div className="space-y-2">
                                <Label>Step type</Label>
                                <div className="flex h-8 items-center rounded-md border bg-muted/30 px-3 text-sm font-semibold">
                                    {NODE_TYPES.find((nodeType) => nodeType.type === selectedNode.data?.type)?.label ?? humanizeEnum(String(selectedNode.data?.type ?? ""))}
                                </div>
                            </div>
                        </div>

                        {selectedNode.data?.type === 'trigger' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Trigger event</Label>
                                <Select value={nodeConfig.triggerType || triggerType} onValueChange={(value) => setNodeConfig({ ...nodeConfig, triggerType: value })}>
                                    <SelectTrigger aria-label="Trigger event" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <TriggerChoices triggers={getAvailableTriggerTypes(nodeConfig.triggerType || triggerType)} />
                                    </SelectContent>
                                </Select>
                            </div>
                        )}

                        {['condition', 'multi_if_else', 'compare'].includes(selectedNode.data?.type) && (
                            <div className="space-y-3 rounded-xl border bg-card p-4">
                                <div className="flex items-center justify-between">
                                    <div>
                                        <p className="text-sm font-semibold">Conditions</p>
                                        <p className="text-xs text-muted-foreground">Use known field values from dropdowns where available.</p>
                                    </div>
                                    <Button variant="outline" size="sm" onClick={() => addCondition()}>
                                        <Plus className="size-4" />
                                        Add condition
                                    </Button>
                                </div>
                                <Select value={nodeConfig.conditionLogic || 'AND'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, conditionLogic: value })}>
                                    <SelectTrigger aria-label="Match all or any condition" className="w-[220px]"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="AND">Match all conditions</SelectItem>
                                        <SelectItem value="OR">Match any condition</SelectItem>
                                    </SelectContent>
                                </Select>
                                {(Array.isArray(nodeConfig.conditions) && nodeConfig.conditions.length > 0 ? nodeConfig.conditions : [{ field: '', operator: 'equals', value: '' }]).map((condition: any, index: number) => {
                                    const valueOptions = fieldOptionsForValue(condition.field);
                                    const valueDisabled = ['contains_data', 'not_contains_data'].includes(condition.operator || 'equals');
                                    const dayNote = afterDayNote(condition, fieldMetaForValue(condition.field)?.type);
                                    return (
                                        <div key={index} className="grid gap-2 rounded-lg border bg-muted/20 p-3 md:grid-cols-[minmax(220px,1.2fr)_150px_minmax(220px,1fr)_auto] md:items-center">
                                            <Select value={condition.field || ''} onValueChange={(value) => updateCondition(index, { field: value, value: "" })}>
                                                <SelectTrigger aria-label="Field"><SelectValue placeholder="Field" /></SelectTrigger>
                                                <SelectContent>
                                                    {allConditionFields.map((field) => (
                                                        <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                            <Select value={condition.operator || 'equals'} onValueChange={(value) => updateCondition(index, { operator: value })}>
                                                <SelectTrigger aria-label="Comparison"><SelectValue /></SelectTrigger>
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
                                                <SourceValues size="sm" ariaLabel="Value" value={condition.value} onChange={(value) => updateCondition(index, { value })} />
                                            ) : valueOptions.length > 0 && !valueDisabled ? (
                                                <MultiValueDropdown
                                                    options={valueOptions}
                                                    value={condition.value}
                                                    onChange={(value) => updateCondition(index, { value })}
                                                    className="h-8 w-full"
                                                />
                                            ) : (
                                                <Input aria-label="Value"
                                                    value={valueDisabled ? "" : condition.value || ""}
                                                    disabled={valueDisabled}
                                                    placeholder={valueDisabled ? "Not required" : "Value"}
                                                    onChange={(e) => updateCondition(index, { value: e.target.value })}
                                                />
                                            )}
                                            <Button aria-label="Remove" variant="ghost" size="icon-sm" onClick={() => removeCondition(index)} disabled={(nodeConfig.conditions ?? []).length <= 1}>
                                                <Trash2 className="size-4" />
                                            </Button>
                                            {dayNote ? <p className="col-span-full text-xs text-muted-foreground">{dayNote}</p> : null}
                                        </div>
                                    );
                                })}
                                {selectedNode.data?.type === 'multi_if_else' ? (
                                    <div className="space-y-3 rounded-lg border border-dashed bg-muted/20 p-3">
                                        <div className="flex items-center justify-between gap-3">
                                            <div>
                                                <p className="text-sm font-bold">Else-if branches</p>
                                                <p className="text-xs text-muted-foreground">Branches run top to bottom; Else runs when nothing matches.</p>
                                            </div>
                                            <Button variant="outline" size="sm" onClick={addMultiBranch}>
                                                <Plus className="size-4" />
                                                Add else-if
                                            </Button>
                                        </div>
                                        {(Array.isArray(nodeConfig.branches) ? nodeConfig.branches : []).map((branch: any, branchIndex: number) => (
                                            <div key={branchIndex} className="space-y-3 rounded-lg border bg-background p-3">
                                                <div className="flex items-center justify-between gap-3">
                                                    <p className="text-sm font-bold">Else if {branchIndex + 1}</p>
                                                    <div className="flex items-center gap-2">
                                                        <Select
                                                            value={branch.conditionLogic || "AND"}
                                                            onValueChange={(value) => updateMultiBranch(branchIndex, { conditionLogic: value })}
                                                        >
                                                            <SelectTrigger aria-label="Match all or any condition" size="sm" className="w-[170px]"><SelectValue /></SelectTrigger>
                                                            <SelectContent>
                                                                <SelectItem value="AND">Match all</SelectItem>
                                                                <SelectItem value="OR">Match any</SelectItem>
                                                            </SelectContent>
                                                        </Select>
                                                        <Button variant="ghost" size="icon-sm" onClick={() => removeMultiBranch(branchIndex)} aria-label={`Remove else if ${branchIndex + 1}`}>
                                                            <Trash2 className="size-4" />
                                                        </Button>
                                                    </div>
                                                </div>
                                                <div className="space-y-2">
                                                    {(Array.isArray(branch.conditions) && branch.conditions.length > 0 ? branch.conditions : [{ field: branch.field || '', operator: branch.operator || 'equals', value: branch.value || '' }]).map((condition: any, conditionIndex: number) => {
                                                        const valueOptions = fieldOptionsForValue(condition.field);
                                                        const valueDisabled = ['contains_data', 'not_contains_data'].includes(condition.operator || 'equals');
                                                        const dayNote = afterDayNote(condition, fieldMetaForValue(condition.field)?.type);
                                                        const branchConditions = Array.isArray(branch.conditions) ? [...branch.conditions] : [{ field: branch.field || '', operator: branch.operator || 'equals', value: branch.value || '' }];
                                                        const updateBranchCondition = (patch: Record<string, any>) => {
                                                            branchConditions[conditionIndex] = { ...(branchConditions[conditionIndex] ?? {}), ...patch };
                                                            updateMultiBranch(branchIndex, {
                                                                conditions: branchConditions,
                                                                field: branchConditions[0]?.field,
                                                                operator: branchConditions[0]?.operator,
                                                                value: branchConditions[0]?.value,
                                                            });
                                                        };
                                                        return (
                                                            <div key={conditionIndex} className="grid gap-2 rounded-md border bg-muted/20 p-2 md:grid-cols-[minmax(220px,1.2fr)_150px_minmax(220px,1fr)_auto] md:items-center">
                                                                <Select value={condition.field || ''} onValueChange={(value) => updateBranchCondition({ field: value, value: "" })}>
                                                                    <SelectTrigger aria-label="Field"><SelectValue placeholder="Field" /></SelectTrigger>
                                                                    <SelectContent>
                                                                        {allConditionFields.map((field) => (
                                                                            <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>
                                                                        ))}
                                                                    </SelectContent>
                                                                </Select>
                                                                <Select value={condition.operator || 'equals'} onValueChange={(value) => updateBranchCondition({ operator: value })}>
                                                                    <SelectTrigger aria-label="Comparison"><SelectValue /></SelectTrigger>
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
                                                                    <SourceValues size="sm" ariaLabel="Value" value={condition.value} onChange={(value) => updateBranchCondition({ value })} />
                                                                ) : valueOptions.length > 0 && !valueDisabled ? (
                                                                    <MultiValueDropdown
                                                                        options={valueOptions}
                                                                        value={condition.value}
                                                                        onChange={(value) => updateBranchCondition({ value })}
                                                                        className="h-8 w-full"
                                                                    />
                                                                ) : (
                                                                    <Input aria-label="Value"
                                                                        value={valueDisabled ? "" : condition.value || ""}
                                                                        disabled={valueDisabled}
                                                                        placeholder={valueDisabled ? "Not required" : "Value"}
                                                                        onChange={(event) => updateBranchCondition({ value: event.target.value })}
                                                                    />
                                                                )}
                                                                <Button
                                                                    variant="ghost"
                                                                    size="icon-sm"
                                                                    onClick={() => {
                                                                        const nextConditions = branchConditions.filter((_, index) => index !== conditionIndex);
                                                                        updateMultiBranch(branchIndex, {
                                                                            conditions: nextConditions,
                                                                            field: nextConditions[0]?.field,
                                                                            operator: nextConditions[0]?.operator,
                                                                            value: nextConditions[0]?.value,
                                                                        });
                                                                    }}
                                                                    disabled={branchConditions.length <= 1}
                                                                    aria-label={`Remove condition ${conditionIndex + 1}`}
                                                                >
                                                                    <Trash2 className="size-4" />
                                                                </Button>
                                                                {dayNote ? <p className="col-span-full text-xs text-muted-foreground">{dayNote}</p> : null}
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    onClick={() => {
                                                        const conditions = Array.isArray(branch.conditions) ? [...branch.conditions] : [{ field: branch.field || '', operator: branch.operator || 'equals', value: branch.value || '' }];
                                                        updateMultiBranch(branchIndex, { conditions: conditions.concat({ field: defaultConditionField, operator: "equals", value: [] }) });
                                                    }}
                                                >
                                                    <Plus className="size-4" />
                                                    Add condition
                                                </Button>
                                            </div>
                                        ))}
                                    </div>
                                ) : null}
                            </div>
                        )}

                        {['update_field', 'update_lead', 'update_opportunity', 'update_activity', 'update_application'].includes(selectedNode.data?.type) && (
                            <div className="space-y-3 rounded-xl border bg-card p-4">
                                <div className="flex items-center justify-between">
                                    <p className="text-sm font-semibold">Field updates</p>
                                    <Button variant="outline" size="sm" onClick={addFieldUpdate}>
                                        <Plus className="size-4" />
                                        Add update
                                    </Button>
                                </div>
                                {(Array.isArray(nodeConfig.updates) && nodeConfig.updates.length > 0 ? nodeConfig.updates : [{ field: '', value: '' }]).map((update: any, index: number) => {
                                    const valueOptions = fieldOptionsForValue(update.field, fieldOptionsForNode);
                                    return (
                                        <div key={index} className="grid gap-2 rounded-lg border bg-muted/20 p-2 md:grid-cols-[1fr_1fr_auto]">
                                            <Select value={update.field || ''} onValueChange={(value) => updateFieldUpdate(index, { field: value, value: "" })}>
                                                <SelectTrigger aria-label="Field"><SelectValue placeholder="Field" /></SelectTrigger>
                                                <SelectContent>
                                                    {fieldOptionsForNode.map((field) => (
                                                        <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                            {selectedNode.data?.type === 'update_application' ? (
                                                <FieldValueInput type={fieldMetaForValue(update.field, fieldOptionsForNode)?.type} options={valueOptions} value={update.value} onChange={(value) => updateFieldUpdate(index, { value })} />
                                            ) : isLeadSource(update.field, fieldOptionsForNode) ? (
                                                <SourceValue ariaLabel="New value" value={update.value || ''} placeholder="New value" onChange={(value) => updateFieldUpdate(index, { value })} />
                                            ) : valueOptions.length > 0 ? (
                                                <Select value={update.value || ''} onValueChange={(value) => updateFieldUpdate(index, { value })}>
                                                    <SelectTrigger aria-label="New value"><SelectValue placeholder="New value" /></SelectTrigger>
                                                    <SelectContent>
                                                        {valueOptions.map((option: { label: string; value: string }) => (
                                                            <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                            ) : (
                                                <Input aria-label="New value" value={update.value || ''} placeholder="New value" onChange={(e) => updateFieldUpdate(index, { value: e.target.value })} />
                                            )}
                                            <Button aria-label="Remove" variant="ghost" size="icon-sm" onClick={() => removeFieldUpdate(index)} disabled={(nodeConfig.updates ?? []).length <= 1}>
                                                <Trash2 className="size-4" />
                                            </Button>
                                        </div>
                                    );
                                })}
                                {selectedNode.data?.type === 'update_application' ? (
                                    <p className="text-xs text-muted-foreground">
                                        {applicationOwnFields.length ? "A field that the application's own program doesn't have is left out. The stage has a step of its own: Change application stage." : "Your applications have no fields of their own yet. Add them in Settings › Product catalog, under a program's Fields."}
                                    </p>
                                ) : null}
                            </div>
                        )}

                        {['create_activity', 'add_activity'].includes(selectedNode.data?.type) && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <div className="space-y-2">
                                    <Label>Activity type</Label>
                                    <Select value={nodeConfig.activityTypeId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, activityTypeId: value, typeId: value })}>
                                        <SelectTrigger aria-label="Activity type"><SelectValue placeholder="Select activity type" /></SelectTrigger>
                                        <SelectContent>{pickableTypes<any>(activityTypes, nodeConfig.activityTypeId).filter((type) => !type.isSystem).map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}</SelectContent>
                                    </Select>
                                    <p className="text-xs text-muted-foreground">Calls, sent messages and voice-bot calls are logged by the CRM itself, so they aren&apos;t listed.</p>
                                </div>
                                <div className="space-y-2">
                                    <Label>Subject</Label>
                                    <Input aria-label="Subject" value={nodeConfig.subject || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, subject: e.target.value })} />
                                </div>
                                <div className="space-y-2 md:col-span-2">
                                    <Label>Notes</Label>
                                    <Textarea aria-label="Notes" rows={2} value={nodeConfig.notes || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, notes: e.target.value })} />
                                </div>
                            </div>
                        )}

                        {selectedNode.data?.type === 'add_opportunity' && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-3">
                                <div className="space-y-2">
                                    <Label>Opportunity type</Label>
                                    <Select value={nodeConfig.opportunityTypeId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, opportunityTypeId: value })}>
                                        <SelectTrigger aria-label="Opportunity type"><SelectValue placeholder="Select type" /></SelectTrigger>
                                        <SelectContent>{pickableTypes<any>(opportunityTypes, nodeConfig.opportunityTypeId).map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}</SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-2">
                                    <Label>Title</Label>
                                    <Input aria-label="Title" value={nodeConfig.title || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, title: e.target.value })} />
                                </div>
                                <div className="space-y-2">
                                    <Label>Amount</Label>
                                    <Input aria-label="Amount" type="number" value={nodeConfig.amount || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, amount: e.target.value })} />
                                </div>
                            </div>
                        )}

                        {selectedNode.data?.type === 'create_task' && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <div className="space-y-2">
                                    <Label>Task title</Label>
                                    <Input aria-label="Task title" value={nodeConfig.title || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, title: e.target.value })} />
                                </div>
                                <div className="space-y-2">
                                    <Label>Owner</Label>
                                    <Select value={nodeConfig.ownerId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, ownerId: value })}>
                                        <SelectTrigger aria-label="Owner"><SelectValue placeholder="Record owner or select user" /></SelectTrigger>
                                        <SelectContent>{users.map((user) => <SelectItem key={user.id} value={user.id}>{user.name || user.email}</SelectItem>)}</SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-2">
                                    <Label>Priority</Label>
                                    <Select value={nodeConfig.priority || 'MEDIUM'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, priority: value })}>
                                        <SelectTrigger aria-label="Priority"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="LOW">Low</SelectItem>
                                            <SelectItem value="MEDIUM">Medium</SelectItem>
                                            <SelectItem value="HIGH">High</SelectItem>
                                            <SelectItem value="URGENT">Urgent</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-2">
                                    <Label>Due at</Label>
                                    <Input aria-label="Due at" type="datetime-local" value={nodeConfig.dueAt || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, dueAt: e.target.value })} />
                                </div>
                                <div className="space-y-2 md:col-span-2">
                                    <Label>Description</Label>
                                    <Textarea aria-label="Description" rows={2} value={nodeConfig.description || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, description: e.target.value })} />
                                </div>
                                <div className="space-y-2">
                                    <Label>Reminder at</Label>
                                    <Input aria-label="Reminder at" type="datetime-local" value={nodeConfig.reminderAt || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, reminderAt: e.target.value })} />
                                </div>
                            </div>
                        )}

                        {selectedNode.data?.type === 'apply_task_playbook' && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4">
                                <div className="space-y-2">
                                    <Label>Playbook</Label>
                                    <Select value={nodeConfig.playbookId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, playbookId: value })}>
                                        <SelectTrigger aria-label="Playbook"><SelectValue placeholder="Select a task playbook" /></SelectTrigger>
                                        <SelectContent>{taskPlaybooks.map((playbook) => <SelectItem key={playbook.id} value={playbook.id}>{playbook.name} ({playbook.itemCount} tasks)</SelectItem>)}</SelectContent>
                                    </Select>
                                </div>
                                <Alert variant="info">
                                    <Info className="size-4" />
                                    <AlertDescription>Creates every task in the selected playbook against this record&apos;s Lead/Opportunity, due dates offset from when this step runs. Manage playbooks under Settings &gt; Task Playbooks.</AlertDescription>
                                </Alert>
                            </div>
                        )}

                        {['assign_task', 'reschedule_task', 'complete_task'].includes(selectedNode.data?.type) && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                {selectedNode.data?.type === 'assign_task' && (
                                    <div className="space-y-2">
                                        <Label>Task owner</Label>
                                        <Select value={nodeConfig.ownerId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, ownerId: value })}>
                                            <SelectTrigger aria-label="Task owner"><SelectValue placeholder="Select user" /></SelectTrigger>
                                            <SelectContent>{users.map((user) => <SelectItem key={user.id} value={user.id}>{user.name || user.email}</SelectItem>)}</SelectContent>
                                        </Select>
                                    </div>
                                )}
                                {selectedNode.data?.type === 'reschedule_task' && (
                                    <>
                                        <div className="space-y-2">
                                            <Label>Due at</Label>
                                            <Input aria-label="Due at" type="datetime-local" value={nodeConfig.dueAt || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, dueAt: e.target.value })} />
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Reminder at</Label>
                                            <Input aria-label="Reminder at" type="datetime-local" value={nodeConfig.reminderAt || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, reminderAt: e.target.value })} />
                                        </div>
                                    </>
                                )}
                                {selectedNode.data?.type === 'complete_task' && (
                                    <Alert variant="info" className="md:col-span-2">
                                        <Info className="size-4" />
                                        <AlertDescription>This step marks the triggered task as completed and records the automation user as completer.</AlertDescription>
                                    </Alert>
                                )}
                            </div>
                        )}

                        {['delay', 'wait', 'wait_until_activity', 'split_test'].includes(selectedNode.data?.type) && (
                            <div className="space-y-4 rounded-xl border bg-card p-4">
                                {selectedNode.data?.type === 'split_test' ? (
                                    <div className="space-y-3">
                                        <div className="flex items-center justify-between gap-3">
                                            <div>
                                                <p className="text-sm font-semibold">Traffic split</p>
                                                <p className="text-xs text-muted-foreground">Percentages are evaluated top to bottom.</p>
                                            </div>
                                            <Button variant="outline" size="sm" onClick={addSplitVariant}>
                                                <Plus className="size-4" />
                                                Add variant
                                            </Button>
                                        </div>
                                        {(Array.isArray(nodeConfig.splits) ? nodeConfig.splits : [{ label: "Variant A", percentage: 50 }, { label: "Variant B", percentage: 50 }]).map((split: any, index: number) => (
                                            <div key={index} className="grid gap-2 rounded-lg border bg-muted/20 p-2 md:grid-cols-[1fr_120px_auto]">
                                                <Input aria-label="Variant label" value={split.label || ''} placeholder="Variant label" onChange={(event) => updateSplitVariant(index, { label: event.target.value })} />
                                                <Input aria-label="Variant share (%)" type="number" min={0} max={100} value={split.percentage ?? 0} onChange={(event) => updateSplitVariant(index, { percentage: Number(event.target.value || 0) })} />
                                                <Button variant="ghost" size="icon-sm" onClick={() => removeSplitVariant(index)} disabled={(nodeConfig.splits ?? []).length <= 2} aria-label={`Remove variant ${index + 1}`}>
                                                    <Trash2 className="size-4" />
                                                </Button>
                                            </div>
                                        ))}
                                    </div>
                                ) : (
                                    <div className="grid gap-4 md:grid-cols-2">
                                        <div className="space-y-2">
                                            <Label>Resume at</Label>
                                            <Input aria-label="Resume at" type="datetime-local" value={nodeConfig.runAt || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, runAt: e.target.value, timezone: nodeConfig.timezone || getDisplaySettings().timezone || DEFAULT_WORKSPACE_TIME_ZONE })} />
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Timezone</Label>
                                            <Input aria-label="Timezone" value={nodeConfig.timezone || getDisplaySettings().timezone || DEFAULT_WORKSPACE_TIME_ZONE} onChange={(e) => setNodeConfig({ ...nodeConfig, timezone: e.target.value })} />
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Fallback duration</Label>
                                            <Input aria-label="Fallback duration" type="number" value={nodeConfig.duration || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, duration: e.target.value })} />
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Unit</Label>
                                            <Select value={nodeConfig.unit || 'hours'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, unit: value })}>
                                                <SelectTrigger aria-label="Unit"><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="minutes">Minutes</SelectItem>
                                                    <SelectItem value="hours">Hours</SelectItem>
                                                    <SelectItem value="days">Days</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Allowed from</Label>
                                            <Input aria-label="Allowed from" type="time" value={nodeConfig.allowedFrom || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, allowedFrom: e.target.value })} />
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Allowed until</Label>
                                            <Input aria-label="Allowed until" type="time" value={nodeConfig.allowedUntil || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, allowedUntil: e.target.value })} />
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Max wait minutes</Label>
                                            <Input aria-label="Max wait minutes" type="number" min={0} value={nodeConfig.maxWaitMinutes || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, maxWaitMinutes: e.target.value })} />
                                        </div>
                                        {selectedNode.data?.type === 'wait_until_activity' ? (
                                            <>
                                                <div className="space-y-2">
                                                    <Label>Timeout duration</Label>
                                                    <Input aria-label="Timeout duration" type="number" value={nodeConfig.timeoutDuration || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, timeoutDuration: e.target.value })} />
                                                </div>
                                                <div className="space-y-2">
                                                    <Label>Timeout action</Label>
                                                    <Select value={nodeConfig.timeoutAction || 'continue'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, timeoutAction: value })}>
                                                        <SelectTrigger aria-label="Timeout action"><SelectValue /></SelectTrigger>
                                                        <SelectContent>
                                                            <SelectItem value="continue">Continue</SelectItem>
                                                            <SelectItem value="exit">Exit</SelectItem>
                                                        </SelectContent>
                                                    </Select>
                                                </div>
                                            </>
                                        ) : null}
                                    </div>
                                )}
                            </div>
                        )}

                        {selectedNode.data?.type === 'assign_owner' && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <div className="space-y-2">
                                    <Label>Record</Label>
                                    <Select value={['application', 'portal'].includes(triggerScope) && (nodeConfig.target || 'current') === 'current' ? 'lead' : nodeConfig.target || 'current'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, target: value })}>
                                        <SelectTrigger aria-label="Record"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            {!['application', 'portal'].includes(triggerScope) ? <SelectItem value="current">Current record</SelectItem> : null}
                                            <SelectItem value="lead">Lead</SelectItem>
                                            <SelectItem value="opportunity">Opportunity</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-2">
                                    <Label>Owner</Label>
                                    <Select value={nodeConfig.ownerId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, ownerId: value })}>
                                        <SelectTrigger aria-label="Owner"><SelectValue placeholder="Select owner" /></SelectTrigger>
                                        <SelectContent>{users.map((user) => <SelectItem key={user.id} value={user.id}>{user.name || user.email}</SelectItem>)}</SelectContent>
                                    </Select>
                                </div>
                            </div>
                        )}

                        {selectedNode.data?.type === 'change_stage' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Stage</Label>
                                <Select value={nodeConfig.stageId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, stageId: value })}>
                                    <SelectTrigger aria-label="Stage"><SelectValue placeholder="Select stage" /></SelectTrigger>
                                    <SelectContent>{stageOptions.map((stage) => <SelectItem key={stage.id} value={stage.id}>{stage.typeName}: {stage.name}</SelectItem>)}</SelectContent>
                                </Select>
                            </div>
                        )}

                        {selectedNode.data?.type === 'change_application_stage' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Stage</Label>
                                <Select value={nodeConfig.stageName || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, stageName: value })}>
                                    <SelectTrigger aria-label="Stage"><SelectValue placeholder={applicationStageNames.length ? 'Select stage' : 'No application stages yet'} /></SelectTrigger>
                                    <SelectContent>
                                        {/* A stage renamed since: still shown, so the step doesn't look empty. */}
                                        {[...new Set([...applicationStageNames, ...(nodeConfig.stageName ? [String(nodeConfig.stageName)] : [])])].map((stage) => <SelectItem key={stage} value={stage}>{stage}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                                <p className="text-xs text-muted-foreground">Moves the application to the stage of this name in its own program. The stage&apos;s rules still apply: if documents or eligibility are missing, the application stays where it is and History says why.</p>
                            </div>
                        )}

                        {selectedNode.data?.type === 'assign_case' && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <div className="space-y-2">
                                    <Label>Owner</Label>
                                    <Select value={nodeConfig.ownerId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, ownerId: value })}>
                                        <SelectTrigger aria-label="Owner"><SelectValue placeholder="Select owner" /></SelectTrigger>
                                        <SelectContent>{users.map((user) => <SelectItem key={user.id} value={user.id}>{user.name || user.email}</SelectItem>)}</SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-2">
                                    <Label>Reason (optional)</Label>
                                    <Input aria-label="Reason (optional)" placeholder="Assigned by automation" value={nodeConfig.reason || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, reason: e.target.value })} />
                                </div>
                            </div>
                        )}

                        {selectedNode.data?.type === 'add_case_comment' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Comment</Label>
                                <Textarea aria-label="Comment" rows={3} value={nodeConfig.body || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, body: e.target.value })} />
                                <label className="flex items-center gap-2 text-sm font-medium">
                                    <Switch checked={nodeConfig.isInternal !== false} onCheckedChange={(checked) => setNodeConfig({ ...nodeConfig, isInternal: checked })} />
                                    Internal note
                                </label>
                                <p className="text-xs text-muted-foreground">The comment is saved on the case, not sent to the requester. When it isn&apos;t an internal note, it counts as the first reply.</p>
                            </div>
                        )}

                        {(selectedNode.data?.type === 'create_case' || selectedNode.data?.type === 'update_case') && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <div className="space-y-2">
                                    <Label>Subject{selectedNode.data?.type === 'update_case' ? ' (leave blank to keep unchanged)' : ' (optional)'}</Label>
                                    <Input aria-label="Subject" value={nodeConfig.subject || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, subject: e.target.value })} />
                                </div>
                                <div className="space-y-2">
                                    <Label>Description</Label>
                                    <Textarea aria-label="Description" rows={2} value={nodeConfig.description || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, description: e.target.value })} />
                                </div>
                            </div>
                        )}

                        {selectedNode.data?.type === 'escalate_case' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Escalate to (optional -- defaults to the owner&apos;s manager)</Label>
                                <Select value={nodeConfig.escalateToId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, escalateToId: value })}>
                                    <SelectTrigger aria-label="Escalate to (optional -- defaults to the owner’s manager)"><SelectValue placeholder="Owner's manager" /></SelectTrigger>
                                    <SelectContent>{users.map((user) => <SelectItem key={user.id} value={user.id}>{user.name || user.email}</SelectItem>)}</SelectContent>
                                </Select>
                            </div>
                        )}

                        {(selectedNode.data?.type === 'send_case_acknowledgement' || selectedNode.data?.type === 'send_case_response') && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <div className="space-y-2">
                                    <Label>Channel</Label>
                                    <Select value={nodeConfig.channel || 'EMAIL'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, channel: value })}>
                                        <SelectTrigger aria-label="Channel"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="EMAIL">Email</SelectItem>
                                            <SelectItem value="WHATSAPP">WhatsApp</SelectItem>
                                            <SelectItem value="SMS">SMS</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-2 md:col-span-2">
                                    <Label>Message (optional -- a sensible default is used if left blank)</Label>
                                    <Textarea aria-label="Message (optional -- a sensible default is used if left blank)" rows={3} value={nodeConfig.body || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, body: e.target.value })} />
                                </div>
                            </div>
                        )}

                        {selectedNode.data?.type === 'apply_case_macro' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Macro ID</Label>
                                <Input aria-label="Macro ID" placeholder="Copy from Settings > Service Desk > Macros" value={nodeConfig.macroId || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, macroId: e.target.value })} />
                            </div>
                        )}

                        {selectedNode.data?.type === 'add_case_to_queue' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Queue ID</Label>
                                <Input aria-label="Queue ID" placeholder="Copy from Settings > Service Desk > Queues" value={nodeConfig.queueId || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, queueId: e.target.value })} />
                            </div>
                        )}

                        {(selectedNode.data?.type === 'pause_case_sla' || selectedNode.data?.type === 'resume_case_sla' || selectedNode.data?.type === 'close_case' || selectedNode.data?.type === 'reopen_case') && (
                            <Alert variant="info" className="text-[13px]">
                                <Info className="size-4" />
                                <AlertDescription>Acts on the triggering case directly -- no configuration needed.</AlertDescription>
                            </Alert>
                        )}

                        {(selectedNode.data?.type === 'share_opportunity' || selectedNode.data?.type === 'stop_share_opportunity') && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <Alert variant="info" className="text-[13px] md:col-span-2">
                                    <Info className="size-4" />
                                    <AlertDescription>
                                        {selectedNode.data?.type === 'share_opportunity'
                                            ? "Grants the selected users/teams access to this opportunity, in addition to anyone already shared with it -- doesn't remove existing shares."
                                            : "Removes just the selected users/teams from this opportunity's sharing. Leave both empty to clear all sharing on this record."}
                                    </AlertDescription>
                                </Alert>
                                <div className="space-y-2">
                                    <Label>Users</Label>
                                    <DropdownMenu>
                                        <DropdownMenuTrigger asChild>
                                            <Button variant="outline" className="w-full justify-between">
                                                {(nodeConfig.sharedUserIds ?? []).length === 0 ? "Select users" : `${(nodeConfig.sharedUserIds ?? []).length} selected`}
                                            </Button>
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="start" className="max-h-64 w-72 overflow-y-auto">
                                            {users.map((option) => {
                                                const current: string[] = nodeConfig.sharedUserIds ?? [];
                                                return (
                                                    <DropdownMenuCheckboxItem
                                                        key={option.id}
                                                        checked={current.includes(option.id)}
                                                        onCheckedChange={(checked) => setNodeConfig({
                                                            ...nodeConfig,
                                                            sharedUserIds: checked ? [...new Set([...current, option.id])] : current.filter((id) => id !== option.id),
                                                        })}
                                                    >
                                                        {option.name || option.email}
                                                    </DropdownMenuCheckboxItem>
                                                );
                                            })}
                                        </DropdownMenuContent>
                                    </DropdownMenu>
                                </div>
                                <div className="space-y-2">
                                    <Label>Teams</Label>
                                    <DropdownMenu>
                                        <DropdownMenuTrigger asChild>
                                            <Button variant="outline" className="w-full justify-between">
                                                {(nodeConfig.sharedTeamIds ?? []).length === 0 ? "Select teams" : `${(nodeConfig.sharedTeamIds ?? []).length} selected`}
                                            </Button>
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="start" className="max-h-64 w-72 overflow-y-auto">
                                            {teams.map((option) => {
                                                const current: string[] = nodeConfig.sharedTeamIds ?? [];
                                                return (
                                                    <DropdownMenuCheckboxItem
                                                        key={option.id}
                                                        checked={current.includes(option.id)}
                                                        onCheckedChange={(checked) => setNodeConfig({
                                                            ...nodeConfig,
                                                            sharedTeamIds: checked ? [...new Set([...current, option.id])] : current.filter((id) => id !== option.id),
                                                        })}
                                                    >
                                                        {option.name || option.id}
                                                    </DropdownMenuCheckboxItem>
                                                );
                                            })}
                                        </DropdownMenuContent>
                                    </DropdownMenu>
                                </div>
                            </div>
                        )}

                        {['add_to_list', 'remove_from_list'].includes(selectedNode.data?.type) && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Lead list</Label>
                                <Select value={nodeConfig.listId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, listId: value })}>
                                    <SelectTrigger aria-label="Lead list"><SelectValue placeholder="Select list" /></SelectTrigger>
                                    <SelectContent>{leadLists.filter((list) => list.type === 'STATIC').map((list) => <SelectItem key={list.id} value={list.id}>{list.name}</SelectItem>)}</SelectContent>
                                </Select>
                            </div>
                        )}

                        {['tag_lead', 'remove_tag', 'star_lead', 'increment_score', 'stop'].includes(selectedNode.data?.type) && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>{selectedNode.data?.type === 'increment_score' ? 'Score Change' : selectedNode.data?.type === 'stop' ? 'Reason' : 'Value'}</Label>
                                <Input aria-label={selectedNode.data?.type === 'increment_score' ? 'Score Change' : selectedNode.data?.type === 'stop' ? 'Reason' : 'Value'}
                                    type={selectedNode.data?.type === 'increment_score' ? 'number' : 'text'}
                                    value={selectedNode.data?.type === 'stop' ? nodeConfig.reason || '' : nodeConfig.value || ''}
                                    onChange={(e) => setNodeConfig(selectedNode.data?.type === 'stop' ? { ...nodeConfig, reason: e.target.value } : { ...nodeConfig, value: e.target.value })}
                                />
                            </div>
                        )}

                        {selectedNode.data?.type === 'clear_field' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Field to clear</Label>
                                <Select value={nodeConfig.field || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, field: value })}>
                                    <SelectTrigger aria-label="Field to clear"><SelectValue placeholder="Select field" /></SelectTrigger>
                                    <SelectContent>{fieldOptionsForNode.map((field) => <SelectItem key={field.key} value={field.key}>{field.label}</SelectItem>)}</SelectContent>
                                </Select>
                            </div>
                        )}

                        {selectedNode.data?.type === 'wait_for_engagement' && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                <p className="text-sm text-muted-foreground md:col-span-2">Waits until the record opens or clicks an email this automation sent through Unnatify email, then follows &ldquo;Engaged&rdquo;; otherwise follows &ldquo;No engagement&rdquo; when the time is up.</p>
                                <div className="space-y-2">
                                    <Label htmlFor="wait-engagement-events">Wait for</Label>
                                    <Select value={waitEvents.length === 2 ? 'BOTH' : waitEvents[0] ?? 'CLICKED'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, events: value === 'BOTH' ? ['OPENED', 'CLICKED'] : [value] })}>
                                        <SelectTrigger id="wait-engagement-events"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="CLICKED">A link click</SelectItem>
                                            <SelectItem value="OPENED">An open (estimate)</SelectItem>
                                            <SelectItem value="BOTH">An open or a click</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="wait-engagement-send">Email</Label>
                                    <Select value={nodeConfig.sendNodeId || '__any__'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, sendNodeId: value === '__any__' ? undefined : value })}>
                                        <SelectTrigger id="wait-engagement-send"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="__any__">Any email this automation sent</SelectItem>
                                            {nodes.filter((node) => node.data?.type === 'send_email').map((node) => <SelectItem key={node.id} value={node.id}>{String(node.data?.label || node.id)}</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                </div>
                                {waitEvents.includes('CLICKED') && (
                                    <div className="space-y-2">
                                        <Label htmlFor="wait-engagement-link">Link label (optional)</Label>
                                        <Input id="wait-engagement-link" maxLength={100} value={nodeConfig.linkLabel || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, linkLabel: e.target.value })} placeholder="Any link" />
                                    </div>
                                )}
                                <div className="space-y-2">
                                    <Label htmlFor="wait-engagement-timeout">Give up after</Label>
                                    <div className="flex gap-2">
                                        <Input id="wait-engagement-timeout" type="number" inputMode="numeric" min={1} className="max-w-28" value={nodeConfig.timeoutDuration ?? 3} onChange={(e) => setNodeConfig({ ...nodeConfig, timeoutDuration: Math.max(1, Number(e.target.value) || 1) })} />
                                        <Select value={nodeConfig.timeoutUnit || 'days'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, timeoutUnit: value })}>
                                            <SelectTrigger className="max-w-36" aria-label="Unit"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="minutes">Minutes</SelectItem>
                                                <SelectItem value="hours">Hours</SelectItem>
                                                <SelectItem value="days">Days</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                </div>
                                <div className="flex items-start justify-between gap-3 md:col-span-2">
                                    <div className="space-y-0.5">
                                        <Label htmlFor="wait-engagement-suspected">Include events that look automated</Label>
                                        <p className="text-xs text-muted-foreground">{SUSPECTED_AUTOMATED_NOTE}</p>
                                    </div>
                                    <Switch id="wait-engagement-suspected" checked={nodeConfig.includeSuspectedAutomated === true} onCheckedChange={(checked) => setNodeConfig({ ...nodeConfig, includeSuspectedAutomated: checked === true })} />
                                </div>
                                {waitEvents.includes('OPENED') && (
                                    <Alert variant="info" className="md:col-span-2">
                                        <Info className="size-4" />
                                        <AlertDescription>{OPEN_ESTIMATE_CAVEAT}</AlertDescription>
                                    </Alert>
                                )}
                            </div>
                        )}

                        {['send_email', 'notify_user', 'webhook'].includes(selectedNode.data?.type) && (
                            <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                                {selectedNode.data?.type === 'send_email' ? (
                                    <div className="space-y-2">
                                        <Label>Channel</Label>
                                        <Select value={nodeConfig.channel || 'EMAIL'} onValueChange={(value) => setNodeConfig({ ...nodeConfig, channel: value })}>
                                            <SelectTrigger aria-label="Channel"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="EMAIL">Email</SelectItem>
                                                <SelectItem value="WHATSAPP">WhatsApp</SelectItem>
                                                <SelectItem value="SMS">SMS</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                ) : null}
                                {selectedNode.data?.type === 'send_email' && (nodeConfig.channel || 'EMAIL') === 'EMAIL' ? (
                                    <div className="space-y-2">
                                        <Label htmlFor="send-step-content">Content</Label>
                                        <Select value={templateMode ? 'TEMPLATE' : 'TEXT'} onValueChange={(value) => setNodeConfig(value === 'TEMPLATE' ? { ...nodeConfig, contentMode: 'TEMPLATE' } : { ...nodeConfig, contentMode: 'TEXT', templateId: undefined, templateName: undefined, emailCategory: undefined })}>
                                            <SelectTrigger id="send-step-content"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="TEXT">Plain text written here</SelectItem>
                                                <SelectItem value="TEMPLATE">Approved email template</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                ) : null}
                                {templateMode ? (
                                    <div className="space-y-2 md:col-span-2">
                                        <Label htmlFor="send-step-template">Template version</Label>
                                        <Select
                                            value={nodeConfig.templateId || ''}
                                            onValueChange={(value) => {
                                                const chosen = emailTemplates.find((template) => template.id === value);
                                                setNodeConfig({ ...nodeConfig, contentMode: 'TEMPLATE', templateId: value, templateName: chosen ? `${chosen.name} (v${chosen.version})` : nodeConfig.templateName, emailCategory: chosen?.purpose ?? nodeConfig.emailCategory });
                                            }}
                                        >
                                            <SelectTrigger id="send-step-template"><SelectValue placeholder={emailTemplates.length ? "Choose an approved template" : "No approved email templates yet"} /></SelectTrigger>
                                            <SelectContent>
                                                {emailTemplates.map((template) => <SelectItem key={template.id} value={template.id}>{template.name} (v{template.version}) · {CATEGORY_LABELS[template.purpose] ?? template.purpose}</SelectItem>)}
                                                {nodeConfig.templateId && !emailTemplates.some((template) => template.id === nodeConfig.templateId) ? <SelectItem value={nodeConfig.templateId}>{nodeConfig.templateName || 'A template version that is no longer listed'}</SelectItem> : null}
                                            </SelectContent>
                                        </Select>
                                        <p className="text-xs text-muted-foreground">
                                            {nodeConfig.emailCategory ? `Category: ${CATEGORY_LABELS[nodeConfig.emailCategory] ?? nodeConfig.emailCategory} (from the template). ` : ''}
                                            The subject and content come from the approved version and are filled in for each record. Sent only through Unnatify email; a workspace still on its own email connector can&apos;t send template steps.
                                        </p>
                                    </div>
                                ) : null}
                                {selectedNode.data?.type === 'notify_user' ? (
                                    <div className="space-y-2">
                                        <Label>User</Label>
                                        <Select value={nodeConfig.userId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, userId: value })}>
                                            <SelectTrigger aria-label="User"><SelectValue placeholder="Select user" /></SelectTrigger>
                                            <SelectContent>{users.map((user) => <SelectItem key={user.id} value={user.id}>{user.name || user.email}</SelectItem>)}</SelectContent>
                                        </Select>
                                    </div>
                                ) : null}
                                {selectedNode.data?.type === 'webhook' ? (
                                    <>
                                        <p className="text-sm text-muted-foreground md:col-span-2">Sends the record&apos;s fields as JSON (phone in the format chosen below).</p>
                                        <PhoneFormatSelect value={nodeConfig.phoneFormat ?? 'DASHED'} onChange={phoneFormat => setNodeConfig({ ...nodeConfig, phoneFormat })} />
                                        <div className="space-y-1.5">
                                            <Label htmlFor="webhook-url">URL<span aria-hidden className="text-destructive"> *</span></Label>
                                            <Input
                                                id="webhook-url"
                                                type="url"
                                                inputMode="url"
                                                placeholder="https://"
                                                aria-required
                                                aria-invalid={webhookUrlError ? true : undefined}
                                                aria-describedby={webhookUrlError ? 'webhook-url-error' : undefined}
                                                value={nodeConfig.url || ''}
                                                onChange={(e) => setNodeConfig({ ...nodeConfig, url: e.target.value })}
                                            />
                                            {webhookUrlError ? <p id="webhook-url-error" className="text-xs text-destructive">{webhookUrlError}</p> : null}
                                        </div>
                                        <SelectField id="webhook-method" label="Method" value={String(nodeConfig.method || 'POST').toUpperCase()} onValueChange={(value) => setNodeConfig({ ...nodeConfig, method: value })}>
                                            <SelectItem value="GET">GET</SelectItem>
                                            <SelectItem value="POST">POST</SelectItem>
                                            <SelectItem value="PUT">PUT</SelectItem>
                                            <SelectItem value="PATCH">PATCH</SelectItem>
                                        </SelectField>
                                        <SelectField
                                            id="webhook-delivery-mode"
                                            className="md:col-span-2"
                                            label="When it runs"
                                            value={deliveryMode}
                                            onValueChange={(value) => setNodeConfig({ ...nodeConfig, deliveryMode: value })}
                                            help={WEBHOOK_DELIVERY_MODE_OPTIONS.find((option) => option.value === deliveryMode)?.help}
                                        >
                                            {WEBHOOK_DELIVERY_MODE_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                                        </SelectField>
                                        <WebhookStepSample url={String(nodeConfig.url || '')} method={String(nodeConfig.method || 'POST').toUpperCase()} phoneFormat={String(nodeConfig.phoneFormat ?? 'DASHED')} />
                                    </>
                                ) : (
                                    <>
                                        <div className="space-y-2">
                                            <Label>{selectedNode.data?.type === 'send_email' ? 'To' : 'Title'}</Label>
                                            <Input aria-label={selectedNode.data?.type === 'send_email' ? 'To' : 'Title'} placeholder={selectedNode.data?.type === 'send_email' && (currentValues || triggerScope === 'application' || triggerScope === 'portal') ? 'Leave empty to send to the lead' : undefined} value={selectedNode.data?.type === 'send_email' ? nodeConfig.to || '' : nodeConfig.title || ''} onChange={(e) => setNodeConfig(selectedNode.data?.type === 'send_email' ? { ...nodeConfig, to: e.target.value } : { ...nodeConfig, title: e.target.value })} />
                                        </div>
                                        {!templateMode && (
                                            <div className="space-y-2">
                                                <Label>Subject</Label>
                                                <Input aria-label="Subject" value={nodeConfig.subject || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, subject: e.target.value })} />
                                            </div>
                                        )}
                                    </>
                                )}
                                {selectedNode.data?.type !== 'webhook' && !templateMode && (
                                    <div className="space-y-2 md:col-span-2">
                                        <Label>Message</Label>
                                        <Textarea aria-label="Message" rows={3} value={nodeConfig.message || nodeConfig.body || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, message: e.target.value, body: e.target.value })} />
                                        <div className="mt-2"><PhoneTokenHelp context="automation" title="Details you can fill in" extraRows={messageTokens(triggerScope, applicationOwnFields.map((field) => ({ key: field.key.slice("application.customFields.".length), label: field.label.replace(/^Application: /, "") })), triggerType)} /></div>
                                    </div>
                                )}
                                {selectedNode.data?.type === 'send_email' && (
                                    <>
                                        <div className="space-y-2">
                                            <Label>Fallback channel (optional)</Label>
                                            <Select
                                                value={nodeConfig.fallbackChannel || 'NONE'}
                                                onValueChange={(value) => setNodeConfig({ ...nodeConfig, fallbackChannel: value === 'NONE' ? '' : value })}
                                            >
                                                <SelectTrigger aria-label="Fallback channel (optional)"><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="NONE">None</SelectItem>
                                                    <SelectItem value="EMAIL">Email</SelectItem>
                                                    <SelectItem value="WHATSAPP">WhatsApp</SelectItem>
                                                    <SelectItem value="SMS">SMS</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        </div>
                                        <div className="space-y-2">
                                            <Label>Throttle (max sends / minute, optional)</Label>
                                            <Input aria-label="Throttle (max sends / minute, optional)"
                                                type="number"
                                                min={1}
                                                value={nodeConfig.throttlePerMinute ?? ''}
                                                onChange={(e) => setNodeConfig({ ...nodeConfig, throttlePerMinute: e.target.value })}
                                            />
                                        </div>
                                        {nodeConfig.fallbackChannel && (
                                            <>
                                                <div className="space-y-2 md:col-span-2">
                                                    <Label>Fallback message</Label>
                                                    <Textarea aria-label="Fallback message" rows={2} value={nodeConfig.fallbackMessage || ''} onChange={(e) => setNodeConfig({ ...nodeConfig, fallbackMessage: e.target.value })} />
                                                </div>
                                                <div className="space-y-2">
                                                    <Label>Fallback condition</Label>
                                                    <Select
                                                        value={nodeConfig.fallbackCondition || 'BLOCKED_OR_FAILED'}
                                                        onValueChange={(value) => setNodeConfig({ ...nodeConfig, fallbackCondition: value })}
                                                    >
                                                        <SelectTrigger aria-label="Fallback condition"><SelectValue /></SelectTrigger>
                                                        <SelectContent>
                                                            <SelectItem value="BLOCKED_OR_FAILED">Immediately if blocked, or after send fails</SelectItem>
                                                            <SelectItem value="FAILED_ONLY">Only after send fails</SelectItem>
                                                        </SelectContent>
                                                    </Select>
                                                </div>
                                                <div className="space-y-2">
                                                    <Label>Fallback delay (minutes)</Label>
                                                    <Input aria-label="Fallback delay (minutes)"
                                                        type="number"
                                                        min={0}
                                                        value={nodeConfig.fallbackDelayMinutes ?? ''}
                                                        onChange={(e) => setNodeConfig({ ...nodeConfig, fallbackDelayMinutes: e.target.value })}
                                                    />
                                                </div>
                                            </>
                                        )}
                                    </>
                                )}
                            </div>
                        )}

                        {['calculate_commission', 'award_points', 'evaluate_badges', 'distribute_lead', 'distribute_opportunity'].includes(selectedNode.data?.type) && (
                            <Alert variant="info">
                                <Info className="size-4" />
                                <AlertDescription>
                                    {STEP_EXPLANATIONS[String(selectedNode.data?.type)] ?? "This step uses the matching module configuration when it runs. No extra fields are required on the node."}
                                </AlertDescription>
                            </Alert>
                        )}

                        {selectedNode.data?.type === 'call_with_voice_bot' && (
                            <div className="space-y-4 rounded-xl border bg-card p-4">
                                <div className="space-y-2">
                                    <Label htmlFor="step-voice-bot">Bot</Label>
                                    <Select value={nodeConfig.botId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, botId: value })}>
                                        <SelectTrigger id="step-voice-bot"><SelectValue placeholder={voiceBots.length ? "Choose a bot" : "No live bots yet"} /></SelectTrigger>
                                        <SelectContent>
                                            {voiceBots.map((bot) => <SelectItem key={bot.id} value={bot.id}>{bot.name}</SelectItem>)}
                                            {nodeConfig.botId && !voiceBots.some((bot) => bot.id === nodeConfig.botId) ? <SelectItem value={nodeConfig.botId}>A bot that isn&apos;t live</SelectItem> : null}
                                        </SelectContent>
                                    </Select>
                                    <p className="text-xs text-muted-foreground">Calls the lead&apos;s phone (for an opportunity, its lead&apos;s) within the bot&apos;s calling hours and daily limit, with the bot&apos;s own retries.</p>
                                </div>
                                <div className="flex items-start justify-between gap-3">
                                    <div className="space-y-0.5">
                                        <Label htmlFor="step-voice-bot-wait">Wait for the outcome</Label>
                                        <p className="text-xs text-muted-foreground">The next steps run once the call and its retries are over, and can branch on &ldquo;Voice Bot Call: Outcome&rdquo;. Off: they run straight away.</p>
                                    </div>
                                    <Switch id="step-voice-bot-wait" checked={nodeConfig.waitForOutcome === true} onCheckedChange={(checked) => setNodeConfig({ ...nodeConfig, waitForOutcome: checked })} />
                                </div>
                                {nodeConfig.waitForOutcome === true ? (
                                    <div className="space-y-2">
                                        <Label htmlFor="step-voice-bot-days">Carry on anyway after (days)</Label>
                                        <Input id="step-voice-bot-days" type="number" inputMode="numeric" min={1} max={14} className="max-w-32" value={nodeConfig.maxWaitDays ?? 3}
                                            onChange={(e) => setNodeConfig({ ...nodeConfig, maxWaitDays: Math.min(14, Math.max(1, Number(e.target.value) || 1)) })} />
                                        <p className="text-xs text-muted-foreground">If the call hasn&apos;t finished by then (waiting for calling hours or retries), the next steps run without an outcome.</p>
                                    </div>
                                ) : null}
                            </div>
                        )}

                        {selectedNode.data?.type === WHATSAPP_STEP && <WhatsAppStepSettings config={nodeConfig} onChange={setNodeConfig} triggerType={triggerType} />}

                        {selectedNode.data?.type === 'run_automation' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>Automation to run</Label>
                                <Select value={nodeConfig.targetAutomationId || ''} onValueChange={(value) => setNodeConfig({ ...nodeConfig, targetAutomationId: value })}>
                                    <SelectTrigger aria-label="Automation to run"><SelectValue placeholder="Select an automation" /></SelectTrigger>
                                    <SelectContent>
                                        {otherAutomations.filter((item) => item.id !== automationId).map((item) => (
                                            <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <Alert variant="info" className="text-[13px]">
                                    <Info className="size-4" />
                                    <AlertDescription>
                                        Runs the selected automation&apos;s own workflow for this record. A repeat visit back to an automation already running in this chain is silently skipped rather than looping forever.
                                    </AlertDescription>
                                </Alert>
                            </div>
                        )}

                        {selectedNode.data?.type === 'call_app_action' && (
                            <div className="space-y-2 rounded-xl border bg-card p-4">
                                <Label>App action</Label>
                                <PhoneFormatSelect value={nodeConfig.phoneFormat ?? "DASHED"} onChange={phoneFormat => setNodeConfig({ ...nodeConfig, phoneFormat })} />
                                <PhoneTokenHelp context="automation" />
                                <Select
                                    value={nodeConfig.appId && nodeConfig.actionKey ? `${nodeConfig.appId}|||${nodeConfig.actionKey}` : ''}
                                    onValueChange={(value) => {
                                        const [appId, actionKey] = value.split('|||');
                                        setNodeConfig({ ...nodeConfig, appId, actionKey, input: {} });
                                    }}
                                >
                                    <SelectTrigger aria-label="App action"><SelectValue placeholder="Select an app action" /></SelectTrigger>
                                    <SelectContent>
                                        {availableAppActions.map((action) => (
                                            <SelectItem key={action.id} value={`${action.appId}|||${action.key}`}>{action.appName} — {action.name}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                {(availableAppActions.find((a) => a.appId === nodeConfig.appId && a.key === nodeConfig.actionKey)?.inputSchema ?? []).map((field: any) => (
                                    <div key={field.key} className="space-y-2">
                                        <Label>{field.label}{field.required ? ' *' : ''}</Label>
                                        {field.type === 'select' ? (
                                            <Select
                                                value={nodeConfig.input?.[field.key] ?? ''}
                                                onValueChange={(value) => setNodeConfig({ ...nodeConfig, input: { ...nodeConfig.input, [field.key]: value } })}
                                            >
                                                <SelectTrigger aria-label={field.label || field.key}><SelectValue /></SelectTrigger>
                                                <SelectContent>
                                                    {(field.options ?? []).map((option: string) => <SelectItem key={option} value={option}>{option}</SelectItem>)}
                                                </SelectContent>
                                            </Select>
                                        ) : (
                                            <Input aria-label={field.label || field.key}
                                                type={field.type === 'number' ? 'number' : 'text'}
                                                value={nodeConfig.input?.[field.key] ?? ''}
                                                placeholder="Literal value, or {{lead.email}} to pull from the triggering record"
                                                onChange={(e) => setNodeConfig({ ...nodeConfig, input: { ...nodeConfig.input, [field.key]: e.target.value } })}
                                            />
                                        )}
                                    </div>
                                ))}
                                <Alert variant="info" className="text-[13px]">
                                    <Info className="size-4" />
                                    <AlertDescription>
                                        Calls the selected app&apos;s declared action with these inputs, gated by the app&apos;s &quot;automations&quot; write permission grant. The call, its result, and any error are logged to that app&apos;s runtime audit log.
                                    </AlertDescription>
                                </Alert>
                            </div>
                        )}
                    </div>
                ) : null}
            </StandardDialog>
        </>
    );
}
