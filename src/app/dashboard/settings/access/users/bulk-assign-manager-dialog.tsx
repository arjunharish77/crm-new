"use client";

import { useEffect, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, Users } from "lucide-react";
import { toast } from "sonner";
import * as z from "zod";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { runForEachWithErrors, showBulkResult } from "@/lib/bulk-selection";

interface User {
    id: string;
    name: string;
    email: string;
    avatar?: string;
}

interface BulkAssignManagerDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    userIds: string[];
    isAllSelected: boolean;
    totalCount: number;
    onSuccess: () => void;
    /** Some of the people were changed and some refused: the list is read again, the selection kept. */
    onPartial?: () => void;
}

const formSchema = z.object({
    managerId: z.string().min(1, "Please select a manager"),
});

type BulkAssignManagerFormValues = z.infer<typeof formSchema>;

export function BulkAssignManagerDialog({
    open,
    onOpenChange,
    userIds,
    isAllSelected,
    totalCount,
    onSuccess,
    onPartial,
}: BulkAssignManagerDialogProps) {
    const [loading, setLoading] = useState(false);
    const [managers, setManagers] = useState<User[]>([]);
    const [searching, setSearching] = useState(false);

    const {
        control,
        handleSubmit,
        reset,
        formState: { errors },
    } = useForm<BulkAssignManagerFormValues>({
        resolver: zodResolver(formSchema),
        defaultValues: {
            managerId: "",
        },
    });

    useEffect(() => {
        if (open) {
            setSearching(true);
            apiFetch("/users")
                .then((data: unknown) => {
                    setManagers(Array.isArray(data) ? data as User[] : []);
                })
                .catch(() => toast.error("Failed to load users"))
                .finally(() => setSearching(false));

            reset();
        }
    }, [open, reset]);

    const handleClose = () => {
        onOpenChange(false);
    };

    async function onSubmit(values: BulkAssignManagerFormValues) {
        setLoading(true);
        try {
            // UI/UX plan B15: this called POST /users/bulk/assign-manager, which never existed,
            // so it always failed. It now uses the same per-user update as the edit dialog (same
            // admin check and audit log). The list page loads every user, so the selection holds
            // every id even when "all" is selected. Nobody is made their own manager.
            const targets = userIds.filter((id) => id !== values.managerId);
            const nameOf = (id: string) => {
                const match = managers.find((manager) => manager.id === id);
                return match?.name || match?.email || id;
            };
            const { succeeded, failures } = await runForEachWithErrors(targets, (id) =>
                apiFetch(`/users/${id}`, { method: "PATCH", body: JSON.stringify({ managerId: values.managerId }) }),
            );
            showBulkResult({
                done: "updated",
                succeeded,
                noun: ["user", "users"],
                failures: failures.map((failure) => ({ label: nameOf(failure.id), reason: failure.reason })),
                skipped: { count: userIds.length - targets.length, why: "can't be their own manager" },
            });
            // Something was refused: the window stays for another try, so the selection must stay too.
            if (failures.length === 0) { handleClose(); onSuccess(); }
            else onPartial?.();
        } catch (error: any) {
            toast.error(error?.message || "Failed to assign manager. Your selection has been kept; try again.");
        } finally {
            setLoading(false);
        }
    }

    const count = isAllSelected ? totalCount : userIds.length;

    return (
        <StandardDialog
            open={open}
            onClose={handleClose}
            title="Assign manager"
            subtitle={`Assign a manager to ${count} selected user${count !== 1 ? "s" : ""}.`}
            icon={<Users className="h-5 w-5" />}
            actions={
                <>
                    <Button variant="outline" onClick={handleClose}>
                        Cancel
                    </Button>
                    <Button type="submit" form="bulk-assign-manager-form" disabled={loading}>
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                        {loading ? "Assigning…" : "Assign Manager"}
                    </Button>
                </>
            }
        >
            <form id="bulk-assign-manager-form" onSubmit={handleSubmit(onSubmit)} className="space-y-2">
                <Controller
                    name="managerId"
                    control={control}
                    render={({ field }) => (
                        <div className="space-y-2">
                            <Label>Select manager</Label>
                            <Select value={field.value} onValueChange={field.onChange} disabled={searching}>
                                <SelectTrigger aria-label="Select manager">
                                    <SelectValue placeholder={searching ? "Loading users…" : "Select a manager"} />
                                </SelectTrigger>
                                <SelectContent>
                                    {managers.map((manager) => (
                                        <SelectItem key={manager.id} value={manager.id}>
                                            <span className="flex items-center gap-2">
                                                <Avatar className="h-6 w-6">
                                                    <AvatarImage src={manager.avatar} alt={manager.name} />
                                                    <AvatarFallback className="text-xs">
                                                        {manager.name?.charAt(0) || "?"}
                                                    </AvatarFallback>
                                                </Avatar>
                                                <span className="flex min-w-0 flex-col">
                                                    <span className="truncate text-sm font-medium">{manager.name}</span>
                                                    <span className="truncate text-xs text-muted-foreground">{manager.email}</span>
                                                </span>
                                            </span>
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {errors.managerId ? (
                                <p className="text-xs text-destructive">{errors.managerId.message}</p>
                            ) : null}
                        </div>
                    )}
                />
            </form>
        </StandardDialog>
    );
}
