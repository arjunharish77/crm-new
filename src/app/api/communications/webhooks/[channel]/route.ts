import { NextResponse } from "next/server";

// This address used one server-wide secret (also accepted as ?secret=) and took the workspace
// from ?tenantId=, so anyone holding it could write events into any workspace. Each connector
// now has its own webhook URL (Settings > Integrations > Email, SMS & WhatsApp).
export async function POST() {
  return NextResponse.json(
    { message: "This webhook address is no longer used. Copy the connector's delivery webhook URL from Settings > Integrations > Email, SMS & WhatsApp." },
    { status: 410 },
  );
}
