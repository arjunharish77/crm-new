"use client";

import Link from "next/link";
import { StaffBookings } from "@/components/booking/staff-bookings";
import { ModuleGate } from "@/components/common/module-gate";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";

// Phone calls and online meetings that students booked (docs/crm/FIRST_CONTACT_PLAN.md, "Booking pages").
export default function BookingsPage() {
    return (
        <ModuleGate moduleKey="TELEPHONY" name="Telephony">
            <div className="min-w-0">
                <PageHeader title="Bookings" description="Phone calls and online meetings that students booked." backHref="/dashboard/call-center" backLabel="Call center" primaryAction={<Button asChild variant="outline"><Link href="/dashboard/account/booking">My booking page</Link></Button>} />
                <StaffBookings />
            </div>
        </ModuleGate>
    );
}
