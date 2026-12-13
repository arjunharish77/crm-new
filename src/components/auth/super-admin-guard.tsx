"use client";

import { useAuth } from "@/providers/auth-provider";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { PlatformAdminMfaSetup } from "@/components/auth/platform-admin-mfa-setup";
import { Loader2 } from "lucide-react";
import { loginPathFromHere } from "@/lib/safe-return-path";

export function SuperAdminGuard({ children }: { children: React.ReactNode }) {
    const { user, isLoading } = useAuth();
    const router = useRouter();

    useEffect(() => {
        if (!isLoading && user) {
            // Only redirect to dashboard if explicitly not a platform admin
            // This avoids redirecting if the property is still loading from /auth/me
            if (user.isPlatformAdmin === false && !user.platformAdminMfaPending) {
                router.push("/dashboard");
            }
        } else if (!isLoading && !user) {
            router.push(loginPathFromHere());
        }
    }, [user, isLoading, router]);

    if (isLoading) {
        return (
            <div className="flex min-h-screen items-center justify-center bg-background">
                <Loader2 className="size-8 animate-spin text-muted-foreground" />
            </div>
        );
    }

    if (user?.platformAdminMfaPending) return <PlatformAdminMfaSetup />;

    if (!user || !user.isPlatformAdmin) {
        return null; // Will redirect
    }

    return <>{children}</>;
}
