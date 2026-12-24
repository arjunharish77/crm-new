"use client";

import Link from "next/link";
import { PageHeader } from "@/components/layout/page-header";
import { AppearanceSection } from "@/components/account/personal-preferences";

// Settings › Appearance: the same mode and accent controls as My account › Preferences, kept
// inside Settings so its menu stays in place.
export default function SettingsAppearancePage() {
    return (
        <div className="min-w-0">
            <PageHeader title="Appearance" description="How the app looks for you, on this browser. It doesn't change what others see." />
            <AppearanceSection />
            <p className="mt-3 text-sm text-muted-foreground">
                Table rows, start page, pinned items and time zone are set in{" "}
                <Link href="/dashboard/account/preferences" className="text-primary hover:underline">My account › Preferences</Link>.
            </p>
        </div>
    );
}
