import { NextResponse } from "next/server";
import { publicRoute } from "@/lib/server/booking/http";
import { calendarForVisitor } from "@/lib/server/booking/visitor";

/** The booking as a calendar file, for Google, Apple and Outlook alike. */
export const GET = (request: Request, { params }: { params: Promise<{ token: string }> }) =>
  publicRoute(request, async () => new NextResponse(await calendarForVisitor((await params).token), { headers: { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'attachment; filename="booking.ics"' } }));
