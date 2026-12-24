"use client";

import { PreferencesPanel } from "@/components/account/personal-preferences";

// My account › Preferences. The panel draws the page header too, because Reset sits in it.
export default function AccountPreferencesPage() {
    return (
        <div className="min-w-0">
            <PreferencesPanel />
        </div>
    );
}
