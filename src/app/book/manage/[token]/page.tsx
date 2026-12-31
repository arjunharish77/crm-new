import type { Metadata } from "next";
import { ManageBooking } from "@/components/booking/public/manage-page";

// The link in a confirmation: one booking, to move or cancel it. Whoever has the link has the booking and nothing more.
export const metadata: Metadata = { title: { absolute: "Your booking" }, robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function Page({ params }: { params: Promise<{ token: string }> }) {
    return <ManageBooking token={(await params).token} />;
}
