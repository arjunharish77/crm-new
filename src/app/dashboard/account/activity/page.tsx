"use client";

import { PageHeader } from "@/components/layout/page-header";
import { MyActivityTab } from "@/components/settings/my-activity-tab";

export default function AccountActivityPage() {
    return (
        <div className="min-w-0">
            <PageHeader title="My activity" description="Records you created, changed, exported or deleted." />
            <MyActivityTab />
        </div>
    );
}
