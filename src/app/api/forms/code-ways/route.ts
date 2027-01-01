import { NextResponse } from "next/server";
import { formCodeWaysForTenant } from "@/lib/repositories/forms-postgres";
import { requireCurrentUser } from "@/lib/server/auth";
import { formRouteError } from "@/lib/server/form-route-errors";

// The ways this workspace can send a visitor's code (email, SMS, WhatsApp), for the settings of a form.
export async function GET(request: Request) {
  try {
    return NextResponse.json(await formCodeWaysForTenant(await requireCurrentUser(request)));
  } catch (error) {
    return formRouteError(error, "Failed to load the ways to send a code");
  }
}
