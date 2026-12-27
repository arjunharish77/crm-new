import { NextResponse } from "next/server";
import { apiReference } from "@/lib/server/api-reference";

// Public on purpose: it describes the API, the same for every workspace, and holds nothing of any of them.
export function GET() {
  return NextResponse.json(apiReference(), { headers: { "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" } });
}
