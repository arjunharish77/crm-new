"use client";

import { ReactNode, useEffect, useState } from "react";
import { Controller, useForm, type Resolver } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, UserPlus } from "lucide-react";
import { toast } from "sonner";
import * as z from "zod";
import { PasswordRuleList, usePasswordRuleResolver, useWorkspacePasswordRule } from "@/components/account/password-rule";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { PhoneInput } from "@/components/common/phone-input";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { TEMPLATE_ASSIGN_HINT } from "@/lib/template-fields";
import { Role, User } from "@/types/user";
import { isValidUserPhone, USER_PHONE_ERROR } from "@/lib/user-phone";

interface InviteUserDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSuccess: () => void;
}

interface PermissionTemplate {
    id: string;
    name: string;
}

interface Team {
    id: string;
    name: string;
}

const NONE_VALUE = "__none__";

const formSchema = z.object({
    name: z.string().min(2, "Name is required"),
    email: z.string().email("Valid email is required"),
    phone: z.string().refine(isValidUserPhone, USER_PHONE_ERROR),
    roleId: z.string().min(1, "Role is required"),
    permissionTemplateId: z.string().optional(),
    teamId: z.string().optional(),
    managerId: z.string().optional(),
    // WP-10 (LEDGER Q6): an admin either sets a temporary password (the user must replace it at
    // first sign-in) or has an invitation emailed (the user sets their own through a one-time link).
    onboarding: z.enum(["password", "invite"]),
    password: z.string(),
}).superRefine((values, context) => {
    if (values.onboarding === "password" && !values.password) context.addIssue({ code: "custom", path: ["password"], message: "Enter a temporary password" });
});

type InviteUserFormValues = z.infer<typeof formSchema>;

interface FieldProps {
    label: string;
    htmlFor?: string;
    error?: string;
    /** One line of help under the field. */
    hint?: string;
    children: ReactNode;
}

function Field({ label, htmlFor, error, hint, children }: FieldProps) {
    return (
        <div className="space-y-2">
            <Label htmlFor={htmlFor}>{label}</Label>
            {children}
            {hint ? <p id={htmlFor ? `${htmlFor}-hint` : undefined} className="text-xs text-muted-foreground">{hint}</p> : null}
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
    );
}

export function InviteUserDialog({
    open,
    onOpenChange,
    onSuccess,
}: InviteUserDialogProps) {
    const [loading, setLoading] = useState(false);
    const [roles, setRoles] = useState<Role[]>([]);
    const [permissionTemplates, setPermissionTemplates] = useState<PermissionTemplate[]>([]);
    const [teams, setTeams] = useState<Team[]>([]);
    const [managers, setManagers] = useState<User[]>([]);
    // The workspace's password rule, listed under the field and checked as you type (Section 8 #8).
    const passwordRule = useWorkspacePasswordRule(open);
    const [baseResolver] = useState(() => zodResolver(formSchema) as Resolver<InviteUserFormValues>);
    const passwordResolver = usePasswordRuleResolver(baseResolver, passwordRule);
    // The password rule only applies when the admin types a temporary password.
    const [resolver] = useState<Resolver<InviteUserFormValues>>(() => {
        const choose: Resolver<InviteUserFormValues> = (values, context, options) =>
            values.onboarding === "invite" ? baseResolver(values, context, options) : passwordResolver(values, context, options);
        return choose;
    });
    // Whether an invitation would be emailed now (PLATFORM_INVITATION_EMAIL on the server).
    const [invitationEmail, setInvitationEmail] = useState<"ON" | "OFF" | null>(null);

    const {
        control,
        handleSubmit,
        reset,
        watch,
        formState: { errors },
    } = useForm<InviteUserFormValues>({
        resolver,
        defaultValues: {
            name: "",
            email: "",
            phone: "",
            roleId: "",
            permissionTemplateId: "",
            teamId: "",
            managerId: "",
            onboarding: "password",
            password: "",
        },
    });
    const onboarding = watch("onboarding");

    useEffect(() => {
        if (open) {
            const loadData = async () => {
                try {
                    const [rolesData, usersData, teamsData, templateData] = await Promise.all([
                        apiFetch("/roles"),
                        apiFetch("/users"),
                        apiFetch("/teams"),
                        apiFetch("/permission-templates"),
                    ]);
                    apiFetch<{ invitationEmail: "ON" | "OFF" }>("/users/access-status")
                        .then((status) => setInvitationEmail(status?.invitationEmail ?? null))
                        .catch(() => setInvitationEmail(null));
                    setRoles(Array.isArray(rolesData) ? rolesData : []);
                    setPermissionTemplates(Array.isArray(templateData) ? templateData : []);
                    setTeams(Array.isArray(teamsData) ? teamsData : []);
                    setManagers(Array.isArray(usersData) ? usersData : []);
                } catch (error) {
                    toast.error("Failed to load form data");
                }
            };
            loadData();
        }
    }, [open]);

    const handleClose = () => {
        onOpenChange(false);
        reset();
    };

    async function onSubmit(values: InviteUserFormValues) {
        setLoading(true);
        try {
            const { onboarding: mode, password, ...fields } = values;
            const result = await apiFetch<{ invitation?: { delivery: string | null } }>("/users", {
                method: "POST",
                body: JSON.stringify(mode === "invite"
                    ? { ...fields, status: "ACTIVE", sendInvitation: true }
                    : { ...fields, password, status: "ACTIVE" }),
            });

            if (mode === "invite") {
                const delivery = result?.invitation?.delivery;
                if (delivery === "SENT" || delivery === "QUEUED") toast.success("User added. The invitation email is on its way.");
                else if (delivery === "FAILED") toast.error("User added, but the invitation email couldn't be sent. Use Resend invitation to try again.");
                else toast.success("User added. Invitation emails aren't switched on yet, so nothing was sent; resend it once they are.");
            } else {
                toast.success("User added. They'll be asked to choose their own password when they first sign in.");
            }
            handleClose();
            onSuccess();
        } catch (error: any) {
            toast.error(error.message || "Failed to invite user");
        } finally {
            setLoading(false);
        }
    }

    return (
        <StandardDialog
            open={open}
            onClose={handleClose}
            title="Invite user"
            subtitle="Add a new team member to your organization."
            icon={<UserPlus className="h-5 w-5" />}
            actions={
                <>
                    <Button variant="outline" onClick={handleClose}>
                        Cancel
                    </Button>
                    <Button type="submit" form="invite-user-form" disabled={loading}>
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                        {loading ? "Inviting…" : "Invite user"}
                    </Button>
                </>
            }
        >
            <form id="invite-user-form" onSubmit={handleSubmit(onSubmit)} className="space-y-4">
                <Controller
                    name="name"
                    control={control}
                    render={({ field }) => (
                        <Field htmlFor="invite-full-name" label="Full name" error={errors.name?.message}>
                            <Input id="invite-full-name" {...field} placeholder="e.g. Demo Counsellor 1" />
                        </Field>
                    )}
                />

                <Controller
                    name="email"
                    control={control}
                    render={({ field }) => (
                        <Field htmlFor="invite-email" label="Email" error={errors.email?.message}>
                            <Input id="invite-email" {...field} type="email" placeholder="demo.counsellor1@example.com" />
                        </Field>
                    )}
                />

                <Controller
                    name="phone"
                    control={control}
                    render={({ field }) => (
                        <Field htmlFor="invite-phone" label="Agent phone (optional)" error={errors.phone?.message}>
                            <PhoneInput id="invite-phone" value={field.value} onChange={field.onChange} onBlur={field.onBlur} aria-invalid={!!errors.phone} />
                            <p className="text-xs text-muted-foreground">Plivo rings this number for the user’s calls. A number without a country code uses the workspace’s default country.</p>
                        </Field>
                    )}
                />

                <Controller
                    name="onboarding"
                    control={control}
                    render={({ field }) => (
                        <div className="space-y-2">
                            <Label id="invite-onboarding-label">How they get their password</Label>
                            <RadioGroup value={field.value} onValueChange={field.onChange} aria-labelledby="invite-onboarding-label">
                                <label className="flex items-start gap-2 text-sm">
                                    <RadioGroupItem value="password" id="invite-onboarding-password" className="mt-0.5" />
                                    <span>Set a temporary password<span className="block text-xs text-muted-foreground">They choose their own when they first sign in.</span></span>
                                </label>
                                <label className="flex items-start gap-2 text-sm">
                                    <RadioGroupItem value="invite" id="invite-onboarding-email" className="mt-0.5" />
                                    <span>Email an invitation<span className="block text-xs text-muted-foreground">A link to set their password, valid for 3 days and usable once.</span></span>
                                </label>
                            </RadioGroup>
                            {field.value === "invite" && invitationEmail === "OFF" ? (
                                <p className="text-xs text-muted-foreground">Invitation emails aren&apos;t switched on yet. The user is added with an invitation that isn&apos;t sent; resend it once emails are on, or use Generate password reset link to share a link yourself.</p>
                            ) : null}
                        </div>
                    )}
                />

                {onboarding === "password" ? (
                    <Controller
                        name="password"
                        control={control}
                        render={({ field }) => (
                            <Field htmlFor="invite-temporary-password" label="Temporary password" error={errors.password?.message}>
                                <Input id="invite-temporary-password" {...field} type="password" autoComplete="new-password" aria-invalid={!!errors.password} aria-describedby="invite-temporary-password-rule" />
                                <PasswordRuleList rule={passwordRule} password={watch("password")} id="invite-temporary-password-rule" />
                            </Field>
                        )}
                    />
                ) : null}

                <Controller
                    name="roleId"
                    control={control}
                    render={({ field }) => (
                        <Field htmlFor="invite-role" label="Role" error={errors.roleId?.message}>
                            <Select value={field.value} onValueChange={field.onChange}>
                                <SelectTrigger id="invite-role" className="w-full">
                                    <SelectValue placeholder="Select role" />
                                </SelectTrigger>
                                <SelectContent>
                                    {roles.map((role) => (
                                        <SelectItem key={role.id} value={role.id}>
                                            {role.name}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </Field>
                    )}
                />

                <Controller
                    name="permissionTemplateId"
                    control={control}
                    render={({ field }) => (
                        <Field htmlFor="invite-permission-template-override" label="Permission template override" hint={TEMPLATE_ASSIGN_HINT}>
                            <Select
                                value={field.value || NONE_VALUE}
                                onValueChange={(value) => field.onChange(value === NONE_VALUE ? "" : value)}
                            >
                                <SelectTrigger id="invite-permission-template-override" className="w-full" aria-describedby="invite-permission-template-override-hint">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value={NONE_VALUE}>Use role template</SelectItem>
                                    {permissionTemplates.map((template) => (
                                        <SelectItem key={template.id} value={template.id}>
                                            {template.name}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </Field>
                    )}
                />

                <div className="grid min-w-0 gap-4 sm:grid-cols-2">
                    <Controller
                        name="teamId"
                        control={control}
                        render={({ field }) => (
                            <Field htmlFor="invite-team" label="Team">
                                <Select
                                    value={field.value || NONE_VALUE}
                                    onValueChange={(value) => field.onChange(value === NONE_VALUE ? "" : value)}
                                >
                                    <SelectTrigger id="invite-team" className="w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE_VALUE}>None</SelectItem>
                                        {teams.map((team) => (
                                            <SelectItem key={team.id} value={team.id}>
                                                {team.name}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </Field>
                        )}
                    />
                    <Controller
                        name="managerId"
                        control={control}
                        render={({ field }) => (
                            <Field htmlFor="invite-manager" label="Manager">
                                <Select
                                    value={field.value || NONE_VALUE}
                                    onValueChange={(value) => field.onChange(value === NONE_VALUE ? "" : value)}
                                >
                                    <SelectTrigger id="invite-manager" className="w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE_VALUE}>None</SelectItem>
                                        {managers.map((manager) => (
                                            <SelectItem key={manager.id} value={manager.id}>
                                                {manager.name}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </Field>
                        )}
                    />
                </div>
            </form>
        </StandardDialog>
    );
}
