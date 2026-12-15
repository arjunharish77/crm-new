import { NextResponse } from "next/server";
import { getPublicForm } from "@/lib/server/crm";
import { serverError } from "@/lib/server/http";
import { withPublicFormContext } from "@/lib/server/public-form-context";
import { findBrandingForPublicForm, publicBranding } from "@/lib/server/tenant-branding-read";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ identifier: string }> }
) {
  try {
    const { identifier } = await params;
    const form = await withPublicFormContext(identifier, () => getPublicForm(identifier));
    if (!form) return NextResponse.json({ message: "Form not found" }, { status: 404 });
    const branding = await findBrandingForPublicForm(identifier);
    return NextResponse.json({ ...form, branding: branding ? publicBranding(branding) : null }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return serverError("Failed to load public form", error);
  }
}
