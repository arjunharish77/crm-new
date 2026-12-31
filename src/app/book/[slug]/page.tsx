import type { Metadata } from "next";
import { BookingPage } from "@/components/booking/public/booking-page";

// A page where a student books a phone call or an online meeting (docs/crm/FIRST_CONTACT_PLAN.md). Open to everybody, so
// until it has loaded it says nothing about the workspace.
export const metadata: Metadata = { title: { absolute: "Book a time" }, robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
    return <BookingPage slug={(await params).slug} />;
}
