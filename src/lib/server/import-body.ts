import { NextResponse } from "next/server";
import { userMessage } from "@/lib/server/http";
import { readAtMost } from "@/lib/server/read-at-most";

// The most one import may send, a little above the import window's own limit (MAX_REQUEST_BYTES in
// components/imports/import-mapping.ts), which counts only the rows. Every row is kept with the job, so
// without a limit here a caller could store a file as big as the web server lets through.
export const MAX_IMPORT_BODY_BYTES = 10 * 1024 * 1024;

/** The body of an import request, or the answer to give when it is too big or can't be read. */
export async function readImportBody(request: Request): Promise<{ body: any; refused?: undefined } | { body?: undefined; refused: NextResponse }> {
  const text = await readAtMost(request, MAX_IMPORT_BODY_BYTES);
  if (text === null) return { refused: userMessage("This file is too big for one import. Split it into smaller files and import them one by one.", 413) };
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* said below */ }
  if (!body?.module || !Array.isArray(body?.rows)) return { refused: userMessage("Choose what to import and a file with at least one row.") };
  return { body };
}
