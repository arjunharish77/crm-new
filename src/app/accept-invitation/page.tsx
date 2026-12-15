"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Loader2, MailOpen } from "lucide-react";
import { motion } from "framer-motion";
import { PasswordRuleList, passwordMeetsRule, type PasswordRule } from "@/components/account/password-rule";
import { BrandLogo } from "@/components/brand/brand-logo";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fadeInUp } from "@/lib/motion";

// WP-10 (LEDGER Q6): the invitation email's link. The token is in the URL fragment (#token=…), which
// browsers never send to a server, and it is removed from the address bar as soon as it is read. It
// is posted in a request body to check the link and to set the first password. No session is
// created: the user then signs in normally (two-factor included).
export default function AcceptInvitationPage() {
    const router = useRouter();
    const [token, setToken] = useState<string | null>(null);
    const [linkState, setLinkState] = useState<"checking" | "valid" | "invalid">("checking");
    const [rule, setRule] = useState<PasswordRule | null>(null);
    const [newPassword, setNewPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [error, setError] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [done, setDone] = useState(false);

    useEffect(() => {
        const found = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("token") ?? "";
        window.history.replaceState(null, "", window.location.pathname);
        if (!/^[a-f0-9]{64}$/.test(found)) {
            setLinkState("invalid");
            return;
        }
        setToken(found);
        fetch("/api/auth/invitation/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: found }) })
            .then((response) => response.json())
            .then((data) => { setLinkState(data?.valid ? "valid" : "invalid"); setRule(data?.passwordRule ?? null); })
            .catch(() => setLinkState("valid"));
    }, []);

    const submit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (submitting || !token) return;
        setError("");
        if (!passwordMeetsRule(rule, newPassword)) {
            setError("The password doesn't meet the rule below it.");
            return;
        }
        if (newPassword !== confirmPassword) {
            setError("The passwords don't match.");
            return;
        }
        setSubmitting(true);
        try {
            // Plain fetch: an expired link answers 401, which apiFetch would treat as "signed out".
            const response = await fetch("/api/auth/invitation", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, newPassword }) });
            if (!response.ok) {
                const data = await response.json().catch(() => null);
                if (response.status === 401) setLinkState("invalid");
                throw new Error(data?.message || "The password couldn't be set.");
            }
            setToken(null);
            setDone(true);
        } catch (caught: any) {
            setError(caught?.message || "The password couldn't be set.");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="flex min-h-dvh w-full items-center justify-center bg-background px-4 py-6">
            <motion.div variants={fadeInUp} initial="initial" animate="animate" className="w-full max-w-[440px]">
                <BrandLogo className="mx-auto mb-6 h-9" />
                <Card className="overflow-hidden rounded-3xl shadow-[0_4px_20px_rgba(0,0,0,0.05)]">
                    <div className="px-5 pt-6 pb-4 text-center sm:px-8">
                        <div className="mx-auto mb-6 flex size-12 items-center justify-center rounded-xl bg-primary text-primary-foreground">
                            {done ? <CheckCircle2 className="size-5" /> : <MailOpen className="size-5" />}
                        </div>
                        <h1 className="mb-1 text-2xl font-semibold tracking-[-0.5px]">{done ? "You're all set" : "Set your password"}</h1>
                        <p className="text-sm text-muted-foreground">
                            {done ? "Sign in with your email and your new password." : "Choose a password to finish setting up your account."}
                        </p>
                    </div>
                    <CardContent className="p-5 sm:p-8">
                        {done ? (
                            <Button onClick={() => router.push("/login")} className="h-14 w-full rounded-2xl text-base font-bold">Go to sign in</Button>
                        ) : linkState === "checking" ? (
                            <p role="status" className="text-center text-sm text-muted-foreground">Checking your invitation…</p>
                        ) : linkState === "invalid" ? (
                            <div className="space-y-4">
                                <p role="alert" className="text-sm text-destructive">
                                    This invitation link has expired, was replaced by a newer one, or has already been used. Links work once, for 3 days. Ask your administrator to send a new invitation.
                                </p>
                                <Button variant="outline" className="w-full" onClick={() => router.push("/login")}>Go to sign in</Button>
                            </div>
                        ) : (
                            <form onSubmit={submit} className="space-y-6" noValidate>
                                <div className="space-y-2">
                                    <Label htmlFor="invite-new-password">New password</Label>
                                    <Input id="invite-new-password" required autoComplete="new-password" type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} disabled={submitting} autoFocus aria-describedby="invite-new-password-rule" />
                                    <PasswordRuleList id="invite-new-password-rule" rule={rule} password={newPassword} />
                                </div>
                                <div className="space-y-2">
                                    <Label htmlFor="invite-confirm-password">Confirm new password</Label>
                                    <Input id="invite-confirm-password" required autoComplete="new-password" type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} disabled={submitting} />
                                </div>
                                {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
                                <Button type="submit" disabled={submitting || !newPassword || !confirmPassword} className="h-14 w-full rounded-2xl text-base font-bold">
                                    {submitting ? <><Loader2 className="size-5 animate-spin" /> Saving…</> : "Set password"}
                                </Button>
                            </form>
                        )}
                    </CardContent>
                </Card>
            </motion.div>
        </div>
    );
}
