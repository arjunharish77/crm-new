import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { getPaymentSettings, savePaymentSettings } from "@/lib/server/portals/payments/catalog";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await getPaymentSettings(user));
  } catch (error) {
    return portalErrorResponse(error, "The payment settings couldn't be loaded. Try again.");
  }
}
export async function PUT(request: Request) {
  try {
    const user = await requireInternalUser(request);
    await savePaymentSettings(user, await jsonBody(request));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The payment settings couldn't be saved. Try again.");
  }
}
