"use client";

import { useEffect, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { PERMISSION_MODULES } from "@/lib/module-access";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import * as z from "zod";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { apiFetch } from "@/lib/api";
import { TEMPLATE_ASSIGN_HINT } from "@/lib/template-fields";
import { CAMPAIGN_RIGHTS } from "@/lib/communication-campaigns/state-machine";

interface Role {
    id: string;
    name: string;
    description?: string;
    permissionTemplateId?: string | null;
    permissions: {
        modules: Record<string, string>;
        recordAccess: string;
        isPartnerRole?: boolean;
        voiceBotBulkCalls?: boolean;
        emailCampaignsManage?: boolean;
        emailCampaignsApprove?: boolean;
    };
}

interface RoleDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    role: Role | null;
    onSuccess: () => void;
}

const NO_TEMPLATE_VALUE = "__none__";

const formSchema = z.object({
    name: z.string().min(2, "Name is required"),
    description: z.string().optional(),
    recordAccess: z.enum(["OWN", "TEAM", "ALL"]),
    // One level per module in lib/module-access.ts; "unset" means the role doesn't limit it.
    modules: z.record(z.string(), z.enum(["unset", "none", "read", "write", "full"])),
    permissionTemplateId: z.string().optional(),
    isPartnerRole: z.boolean(),
    // Voice bots: may start bot calls on many records at once (decision 18).
    voiceBotBulkCalls: z.boolean(),
    // Email campaigns (P3 owner decision P3-Q3): two separate rights; nobody approves their own campaign.
    emailCampaignsManage: z.boolean(),
    emailCampaignsApprove: z.boolean(),
});

type RoleFormValues = z.infer<typeof formSchema>;

// Every module the server enforces (decided 2026-10-03). New roles start with no access to the
// core sales modules, as before; the rest aren't limited until set.
const NEW_ROLE_NONE = ["leads", "opportunities", "activities", "admin", "integrations"];
type ModuleChoice = "unset" | "none" | "read" | "write" | "full";

function moduleChoicesFrom(saved: Record<string, string> | undefined, isNew: boolean): Record<string, ModuleChoice> {
    return Object.fromEntries(PERMISSION_MODULES.map((module) => {
        const value = saved?.[module.key];
        const choice = value === "none" || value === "read" || value === "write" || value === "full" ? value : isNew && NEW_ROLE_NONE.includes(module.key) ? "none" : "unset";
        return [module.key, choice];
    }));
}

const permissionLevels: { value: ModuleChoice; label: string; description: string }[] = [
    { value: "unset", label: "Not limited", description: "Not set for this role, so it isn't limited" },
    { value: "none", label: "No access", description: "Hidden, and its data can't be read or changed" },
    { value: "read", label: "View only", description: "Can see but not change" },
    { value: "write", label: "Create and edit", description: "Can add and change, not delete" },
    { value: "full", label: "Full", description: "Everything, including delete" },
];

// A module can word its levels itself (Voice bots: View bot calls / Use / Manage).
function levelsFor(module: (typeof PERMISSION_MODULES)[number]) {
    return permissionLevels.map((level) => ({ ...level, ...(module.levelLabels?.[level.value] ?? {}) }));
}

const recordAccessLevels = [
    { value: "OWN", label: "Own records only", description: "Can only see their own data" },
    { value: "TEAM", label: "Team records", description: "Can see team members' data" },
    { value: "ALL", label: "All records", description: "Can see all organization data. This doesn't make them an admin: set Admin & Settings to Full for that." },
];

export function RoleDialog({
    open,
    onOpenChange,
    role,
    onSuccess,
}: RoleDialogProps) {
    const [loading, setLoading] = useState(false);
    const [templates, setTemplates] = useState<any[]>([]);

    const { control, handleSubmit, reset, formState: { errors } } = useForm<RoleFormValues>({
        resolver: zodResolver(formSchema),
        defaultValues: {
            name: "",
            description: "",
            recordAccess: "OWN",
            modules: moduleChoicesFrom(undefined, true),
            permissionTemplateId: "",
            isPartnerRole: false,
            voiceBotBulkCalls: false,
            emailCampaignsManage: false,
            emailCampaignsApprove: false,
        },
    });

    useEffect(() => {
        if (open) {
            apiFetch("/permission-templates").then((data) => setTemplates(Array.isArray(data) ? data : [])).catch(() => setTemplates([]));
        }
        if (role) {
            reset({
                name: role.name,
                description: role.description || "",
                recordAccess: role.permissions.recordAccess as any,
                modules: moduleChoicesFrom(role.permissions.modules, false),
                permissionTemplateId: role.permissionTemplateId ?? "",
                isPartnerRole: !!role.permissions.isPartnerRole,
                voiceBotBulkCalls: role.permissions.voiceBotBulkCalls === true,
                emailCampaignsManage: role.permissions.emailCampaignsManage === true,
                emailCampaignsApprove: role.permissions.emailCampaignsApprove === true,
            });
        } else {
            reset({
                name: "",
                description: "",
                recordAccess: "OWN",
                modules: moduleChoicesFrom(undefined, true),
                permissionTemplateId: "",
                isPartnerRole: false,
                voiceBotBulkCalls: false,
                emailCampaignsManage: false,
                emailCampaignsApprove: false,
            });
        }
    }, [role, open, reset]);

    const handleClose = () => {
        onOpenChange(false);
    };

    async function onSubmit(values: RoleFormValues) {
        setLoading(true);
        try {
            const payload = {
                name: values.name,
                description: values.description || undefined,
                permissionTemplateId: values.permissionTemplateId || null,
                // Keep everything this dialog doesn't edit (field permissions, modules it doesn't
                // list); saving used to replace the whole permissions object.
                permissions: {
                    ...(role?.permissions ?? {}),
                    modules: {
                        ...Object.fromEntries(Object.entries(role?.permissions?.modules ?? {}).filter(([key]) => !PERMISSION_MODULES.some((module) => module.key === key))),
                        ...Object.fromEntries(Object.entries(values.modules).filter(([, level]) => level !== "unset")),
                    },
                    recordAccess: values.recordAccess,
                    isPartnerRole: values.isPartnerRole,
                    voiceBotBulkCalls: values.voiceBotBulkCalls,
                    emailCampaignsManage: values.emailCampaignsManage,
                    emailCampaignsApprove: values.emailCampaignsApprove,
                },
            };

            if (role) {
                await apiFetch(`/roles/${role.id}`, {
                    method: "PATCH",
                    body: JSON.stringify(payload),
                });
                toast.success("Role updated");
            } else {
                await apiFetch("/roles", {
                    method: "POST",
                    body: JSON.stringify(payload),
                });
                toast.success("Role created");
            }

            onSuccess();
        } catch (error: any) {
            toast.error(error.message || "Failed to save role");
        } finally {
            setLoading(false);
        }
    }

    return (
        <StandardDialog
            open={open}
            onClose={handleClose}
            title={role ? "Edit role" : "Create role"}
            subtitle="What people with this role can use, and which records they see."
            maxWidth="md"
            actions={
                <>
                    <Button variant="outline" onClick={handleClose} disabled={loading}>
                        Cancel
                    </Button>
                    <Button type="submit" form="role-form" disabled={loading}>
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                        {loading ? "Saving…" : role ? "Save changes" : "Create role"}
                    </Button>
                </>
            }
        >
            <form id="role-form" onSubmit={handleSubmit(onSubmit)} className="space-y-3">
                {/* The basics side by side, so the modules below fit without a long scroll. */}
                <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
                    <Controller
                        name="name"
                        control={control}
                        render={({ field }) => (
                            <div className="space-y-1">
                                <Label htmlFor="role-name">Role name</Label>
                                <Input id="role-name" placeholder="Sales Manager" {...field} />
                                {errors.name && <p className="text-xs text-destructive">{errors.name.message}</p>}
                            </div>
                        )}
                    />
                    <Controller
                        name="recordAccess"
                        control={control}
                        render={({ field }) => (
                            <div className="space-y-1">
                                <Label htmlFor="role-record-access">Records they see</Label>
                                <Select value={field.value} onValueChange={field.onChange}>
                                    <SelectTrigger id="role-record-access" className="w-full min-w-0">
                                        <SelectValue>{recordAccessLevels.find((level) => level.value === field.value)?.label}</SelectValue>
                                    </SelectTrigger>
                                    <SelectContent>
                                        {recordAccessLevels.map((level) => (
                                            <SelectItem key={level.value} value={level.value}>
                                                <div className="flex min-w-0 flex-col whitespace-normal break-words">
                                                    <span>{level.label}</span>
                                                    <span className="text-xs text-muted-foreground">{level.description}</span>
                                                </div>
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        )}
                    />
                    <Controller
                        name="description"
                        control={control}
                        render={({ field }) => (
                            <div className="space-y-1">
                                <Label htmlFor="role-description">Description (optional)</Label>
                                <Input id="role-description" placeholder="What this role is for" {...field} />
                            </div>
                        )}
                    />
                    <Controller
                        name="permissionTemplateId"
                        control={control}
                        render={({ field }) => (
                            <div className="space-y-1">
                                <Label htmlFor="role-template">Permission template</Label>
                                <Select
                                    value={field.value || NO_TEMPLATE_VALUE}
                                    onValueChange={(value) => field.onChange(value === NO_TEMPLATE_VALUE ? "" : value)}
                                >
                                    <SelectTrigger id="role-template" className="w-full min-w-0" aria-describedby="role-template-hint">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NO_TEMPLATE_VALUE}>No template</SelectItem>
                                        {templates.map((template) => (
                                            <SelectItem key={template.id} value={template.id}>{template.name}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <p id="role-template-hint" className="text-xs text-muted-foreground">{TEMPLATE_ASSIGN_HINT}</p>
                            </div>
                        )}
                    />
                </div>

                <div>
                    <h3 className="border-b pb-1 text-sm font-semibold">What they can use</h3>
                    <div className="grid items-start gap-x-6 sm:grid-cols-2">
                        {PERMISSION_MODULES.map((module) => (
                            <Controller
                                key={module.key}
                                name={`modules.${module.key}`}
                                control={control}
                                render={({ field }) => (
                                    <div className="flex min-w-0 items-center justify-between gap-3 border-b py-1.5">
                                        <div className="min-w-0">
                                            <Label htmlFor={`role-${module.key}`}>{module.label}</Label>
                                            <p className="text-xs text-muted-foreground">{module.description}</p>
                                        </div>
                                        <Select value={field.value as string} onValueChange={field.onChange}>
                                            <SelectTrigger id={`role-${module.key}`} className="min-h-8 w-36 shrink-0 whitespace-normal text-left leading-4 data-[size=default]:h-auto data-[size=default]:max-md:h-auto max-md:min-h-10 *:data-[slot=select-value]:line-clamp-2">
                                                <SelectValue>{levelsFor(module).find((level) => level.value === field.value)?.label}</SelectValue>
                                            </SelectTrigger>
                                            <SelectContent>
                                                {levelsFor(module).map((level) => (
                                                    <SelectItem key={level.value} value={level.value}>
                                                        <div className="flex min-w-0 flex-col whitespace-normal break-words">
                                                            <span>{level.label}</span>
                                                            <span className="text-xs text-muted-foreground">{level.description}</span>
                                                        </div>
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                    </div>
                                )}
                            />
                        ))}
                    </div>
                </div>

                <div>
                    <h3 className="border-b pb-1 text-sm font-semibold">Extra rights</h3>
                    <div className="grid items-start gap-x-6 sm:grid-cols-2">
                        <Controller
                            name="voiceBotBulkCalls"
                            control={control}
                            render={({ field }) => (
                                <div className="flex items-start justify-between gap-3 border-b py-1.5">
                                    <div className="min-w-0">
                                        <Label htmlFor="role-voice-bot-bulk">Voice bots: bulk calls</Label>
                                        <p className="text-xs text-muted-foreground">
                                            Can start bot calls for many records at once (selected rows, lists, views). Needs Use or Manage above.
                                        </p>
                                    </div>
                                    <Switch id="role-voice-bot-bulk" checked={field.value} onCheckedChange={field.onChange} />
                                </div>
                            )}
                        />
                        {(["manage", "approve"] as const).map((right) => (
                            <Controller
                                key={right}
                                name={CAMPAIGN_RIGHTS[right].key}
                                control={control}
                                render={({ field }) => (
                                    <div className="flex items-start justify-between gap-3 border-b py-1.5">
                                        <div className="min-w-0">
                                            <Label htmlFor={`role-email-campaigns-${right}`}>{CAMPAIGN_RIGHTS[right].label}</Label>
                                            <p className="text-xs text-muted-foreground">{CAMPAIGN_RIGHTS[right].description}</p>
                                        </div>
                                        <Switch id={`role-email-campaigns-${right}`} checked={field.value} onCheckedChange={field.onChange} />
                                    </div>
                                )}
                            />
                        ))}
                        <Controller
                            name="isPartnerRole"
                            control={control}
                            render={({ field }) => (
                                <div className="flex items-start justify-between gap-3 border-b py-1.5">
                                    <div className="min-w-0">
                                        <Label htmlFor="role-partner-role">External partner role</Label>
                                        <p className="text-xs text-muted-foreground">
                                            People with this role are channel partners: no admin screens, and only their own records.
                                        </p>
                                    </div>
                                    <Switch
                                        id="role-partner-role"
                                        checked={field.value}
                                        onCheckedChange={field.onChange}
                                    />
                                </div>
                            )}
                        />
                    </div>
                </div>
            </form>
        </StandardDialog>
    );
}
