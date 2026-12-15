import { requireTenantAdmin } from "@/lib/server/auth";
import { BRAND_IMAGE_MAX_BYTES } from "@/lib/tenant-branding";
import { BrandingError } from "@/lib/server/tenant-branding-rules";
import { brandingError, cappedBrandingBody, limitBrandingChanges, privateBrandingResponse } from "@/lib/server/tenant-branding-http";
import { readWorkspaceBranding, saveWorkspaceBranding } from "@/lib/server/tenant-branding-write";

export async function GET(request: Request) {
  try { return privateBrandingResponse(await readWorkspaceBranding(await requireTenantAdmin(request))); }
  catch (error) { return brandingError(error); }
}

export async function PATCH(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) throw new BrandingError("FORBIDDEN", "A workspace is required.", 403);
    await limitBrandingChanges(user.tenantId);
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.startsWith("multipart/form-data;")) throw new BrandingError("FORM_REQUIRED", "Use the branding upload form.");
    const bytes = await cappedBrandingBody(request, 2 * BRAND_IMAGE_MAX_BYTES + 16_384);
    let form: FormData;
    try { form = await new Response(new Uint8Array(bytes), { headers: { "Content-Type": contentType } }).formData(); }
    catch { throw new BrandingError("FORM_INVALID", "The upload could not be read. Try again."); }
    const allowed = new Set(["displayName", "revision", "removeLogo", "removeMark", "logo", "mark"]);
    for (const key of form.keys()) if (!allowed.has(key) || form.getAll(key).length !== 1) throw new BrandingError("FORM_INVALID", "The upload contains unexpected fields.");
    const image = async (key: string) => {
      const value = form.get(key);
      if (value === null) return undefined;
      if (typeof value === "string" || !value.size || value.size > BRAND_IMAGE_MAX_BYTES) throw new BrandingError("IMAGE_SIZE", "Each image must be a PNG, JPEG or WebP up to 2 MB.");
      return Buffer.from(await value.arrayBuffer());
    };
    const revision = form.get("revision");
    if (typeof revision !== "string" || !/^\d+$/.test(revision)) throw new BrandingError("REVISION_REQUIRED", "Reload the branding page before saving.");
    const displayName = form.get("displayName");
    if (typeof displayName !== "string") throw new BrandingError("NAME_REQUIRED", "Enter the workspace display name.");
    return privateBrandingResponse(await saveWorkspaceBranding(user, { displayName, revision: Number(revision), removeLogo: form.get("removeLogo") === "true", removeMark: form.get("removeMark") === "true", logo: await image("logo"), mark: await image("mark") }));
  } catch (error) { return brandingError(error); }
}
