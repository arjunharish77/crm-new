import { NextResponse } from "next/server";
import type { z } from "zod";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { TEMPLATE_ERROR_MESSAGES, TemplateCatalogueError } from "@/lib/server/communication-template-catalogue";

// Communications P3 WP-3B: one error mapping and strict body parsing for the template catalogue
// routes. The body carries the stable code (`errorCode`), a plain message the screens show as they
// are (code USER_MESSAGE, src/lib/api.ts) and, for validation failures, the list of issues (codes and
// locations only; never a stack, SQL or another workspace's data).

const NO_STORE = { "Cache-Control": "no-store" };

export function templateErrorResponse(error: unknown, fallback: string) {
  if (error instanceof TemplateCatalogueError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: TEMPLATE_ERROR_MESSAGES[error.code], ...(error.issues.length ? { issues: error.issues.slice(0, 100) } : {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError(fallback, error);
}

export function templateJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** Parses the JSON body with a strict schema. Unknown fields, wrong types and bad JSON are 400. */
export async function parseTemplateBody<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new TemplateCatalogueError("INVALID_INPUT", [{ code: "INVALID_JSON", location: "" }]);
  }
  return parseTemplateInput(raw, schema);
}

export function parseTemplateInput<S extends z.ZodType>(raw: unknown, schema: S): z.infer<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new TemplateCatalogueError(
      "INVALID_INPUT",
      result.error.issues.slice(0, 50).map((issue) => ({ code: issue.code === "custom" ? issue.message : `INVALID_${String(issue.code).toUpperCase()}`, location: issue.path.map(String).join(".") })),
    );
  }
  return result.data;
}

/** Route ids are opaque text ids; anything else is a 404 without touching the database. */
export function routeId(value: string, notFound: "TEMPLATE_NOT_FOUND" | "FOLDER_NOT_FOUND" | "SYSTEM_TEMPLATE_NOT_FOUND" = "TEMPLATE_NOT_FOUND"): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new TemplateCatalogueError(notFound);
  return value;
}
