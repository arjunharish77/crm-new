import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { MessagingSettingError, listCommunicationTemplatesForTenant, upsertCommunicationTemplateForTenant } from "@/lib/server/communications";
import { createTemplate, listTemplateCatalogue } from "@/lib/server/communication-template-catalogue";
import { createTemplateSchema, listFilterSchema } from "@/lib/communication-templates/content";
import { parseTemplateBody, parseTemplateInput, templateErrorResponse, templateJson } from "@/lib/server/communication-template-http";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

// GET without `view` and PUT are the existing plain-text template endpoints (settings → messaging),
// unchanged. GET ?view=catalogue and POST are the P3 WP-3B catalogue (editor types, design JSON,
// variables on stable field ids, purpose, folders). Tenant Admins only.
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  if (searchParams.get("view") === "catalogue") {
    try {
      const user = await requireTenantAdmin(request);
      const filter = Object.fromEntries([...searchParams.entries()].filter(([key]) => key !== "view"));
      return templateJson(await listTemplateCatalogue(user, parseTemplateInput(filter, listFilterSchema)));
    } catch (error) {
      return templateErrorResponse(error, "Failed to load templates");
    }
  }
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json(await listCommunicationTemplatesForTenant(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch communication templates", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return templateJson(await createTemplate(user, await parseTemplateBody(request, createTemplateSchema)), 201);
  } catch (error) {
    return templateErrorResponse(error, "Failed to create the template");
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    if (!body?.channel || !body?.name || !body?.body) return badRequest("channel, name, and body are required");
    return NextResponse.json(await upsertCommunicationTemplateForTenant(user, body));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof MessagingSettingError) return userMessage(error.message);
    if (error instanceof Error && error.message === "TEMPLATE_DESIGNED_IN_BUILDER") {
      return NextResponse.json({ error: "This template is designed in Communications › Templates. Edit it there.", errorCode: "TEMPLATE_DESIGNED_IN_BUILDER" }, { status: 409 });
    }
    return serverError("Failed to save communication template", error);
  }
}
