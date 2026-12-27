import { NextResponse } from "next/server";
import { isHelpCentreVisible } from "@/lib/server/platform-settings";

// Whether the sign-in page and the CRM's header may show the help centre (Super Admin › Platform settings).
export const dynamic = "force-dynamic";
export const GET = async () => NextResponse.json({ visible: await isHelpCentreVisible() }, { headers: { "Cache-Control": "no-store" } });
