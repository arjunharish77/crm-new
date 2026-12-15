"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, Loader2 } from "lucide-react";
import { motion } from "framer-motion";
import { PasswordRuleList, passwordMeetsRule, useWorkspacePasswordRule } from "@/components/account/password-rule";
import { BrandLogo } from "@/components/brand/brand-logo";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { fadeInUp } from "@/lib/motion";
import { useAuth } from "@/providers/auth-provider";

// WP-10 (owner decision 2): reached right after signing in with a temporary password an
// administrator set. The server refuses every other request until this succeeds; the user proves
// the temporary password again and chooses their own. Their other sessions end; this one stays.
export default function ChangePasswordPage() {
    const router = useRouter();
    const { user, isLoading, login, logout } = useAuth();
    const rule = useWorkspacePasswordRule(!!user);
    const [currentPassword, setCurrentPassword] = useState("");
    const [newPassword, setNewPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (isLoading) return;
        if (!user) router.replace("/login");
        else if (!user.passwordChangeRequired) router.replace("/dashboard");
    }, [isLoading, user, router]);

    const submit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (saving) return;
        setError("");
        if (!passwordMeetsRule(rule, newPassword)) {
            setError("The new password doesn't meet the rule below it.");
            return;
        }
        if (newPassword !== confirmPassword) {
            setError("The new passwords don't match.");
            return;
        }
        if (newPassword === currentPassword) {
            setError("Choose a password that is different from the temporary one.");
            return;
        }
        setSaving(true);
        try {
            await apiFetch("/auth/change-password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) });
            await login();
            router.replace("/dashboard");
        } catch (caught: any) {
            setError(caught?.message || "The password couldn't be changed.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="flex min-h-dvh w-full items-center justify-center bg-background px-4 py-6">
            <motion.div variants={fadeInUp} initial="initial" animate="animate" className="w-full max-w-[440px]">
                <BrandLogo className="mx-auto mb-6 h-9" />
                <Card className="overflow-hidden rounded-3xl shadow-[0_4px_20px_rgba(0,0,0,0.05)]">
                    <div className="px-5 pt-6 pb-4 text-center sm:px-8">
                        <div className="mx-auto mb-6 flex size-12 items-center justify-center rounded-xl bg-primary text-primary-foreground">
                            <KeyRound className="size-5" />
                        </div>
                        <h1 className="mb-1 text-2xl font-semibold tracking-[-0.5px]">Set your own password</h1>
                        <p className="text-sm text-muted-foreground">
                            Your administrator gave you a temporary password. Choose your own to continue.
                        </p>
                    </div>
                    <CardContent className="p-5 sm:p-8">
                        {isLoading || !user?.passwordChangeRequired ? (
                            <p role="status" className="text-center text-sm text-muted-foreground">Loading…</p>
                        ) : (
                            <form onSubmit={submit} className="space-y-6" noValidate>
                                <div className="space-y-2">
                                    <Label htmlFor="temporary-password">Temporary password</Label>
                                    <Input id="temporary-password" required autoComplete="current-password" type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} disabled={saving} autoFocus />
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="own-password">New password</Label>
                                    <Input id="own-password" required autoComplete="new-password" type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} disabled={saving} aria-describedby="own-password-rule" />
                                    <PasswordRuleList id="own-password-rule" rule={rule} password={newPassword} />
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="own-password-confirm">Confirm new password</Label>
                                    <Input id="own-password-confirm" required autoComplete="new-password" type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} disabled={saving} />
                                </div>
                                {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
                                <Button type="submit" disabled={saving || !currentPassword || !newPassword || !confirmPassword} className="h-14 w-full rounded-2xl text-base font-bold">
                                    {saving ? <><Loader2 className="size-5 animate-spin" /> Saving…</> : "Save and continue"}
                                </Button>
                                <Button type="button" variant="ghost" className="w-full" onClick={logout} disabled={saving}>Sign out</Button>
                            </form>
                        )}
                    </CardContent>
                </Card>
            </motion.div>
        </div>
    );
}
