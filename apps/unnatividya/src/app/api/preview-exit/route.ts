import { NextResponse } from "next/server";
import { draftMode } from "next/headers";
import { PREVIEW_COOKIE } from "@/lib/catalog-preview";

// Ends a CMS preview in this browser. Public on purpose: it only turns preview off, so it works
// even after the CMS session has expired.
export async function POST() {
  (await draftMode()).disable();
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(PREVIEW_COOKIE);
  return response;
}
