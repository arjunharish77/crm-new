"use client";

import { ShieldCheck } from "lucide-react";
import { TwoFactorSection } from "@/components/account/two-factor-section";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/providers/auth-provider";

// Shown on every platform-admin screen until the signed-in platform admin has two-factor on.
// The server already treats them as an ordinary user until then.
export function PlatformAdminMfaSetup() {
    const { login, logout } = useAuth();
    return (
        <main className="mx-auto flex min-h-screen w-full max-w-xl flex-col justify-center gap-6 px-4 py-10">
            <div className="space-y-2">
                <h1 className="flex items-center gap-2 text-xl font-semibold">
                    <ShieldCheck className="size-5" aria-hidden />
                    Turn on two-factor sign-in
                </h1>
                <p className="text-sm text-muted-foreground">
                    Platform administrators can open and change every workspace, so a password alone isn&apos;t enough.
                    Set up an authenticator app, then continue.
                </p>
            </div>
            <TwoFactorSection />
            <div className="flex flex-wrap gap-2">
                <Button onClick={() => void login()}>Continue</Button>
                <Button variant="outline" onClick={logout}>Sign out</Button>
            </div>
        </main>
    );
}
