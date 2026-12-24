import { BRAND_IMAGE_MAX_BYTES } from "@/lib/tenant-branding";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { requirePlatformAdmin, requireTenantAdmin } from "@/lib/server/auth";
import { recordPlatformAuditBestEffort } from "@/lib/server/platform-audit";
import { BrandingError } from "./tenant-branding-rules";
import { brandingError, brandingJson, cappedBrandingBody, limitBrandingChanges, privateBrandingResponse } from "./tenant-branding-http";
import { readWorkspaceBranding, removeWorkspaceDomain, saveWorkspaceBranding, setWorkspaceDomain, verifyWorkspaceDomain, type BrandingActor } from "./tenant-branding-write";

// The branding requests, for a workspace admin (their own workspace) and for a Super Admin (the
// workspace in the address, UI-20). The write layer checks the saved rights again in both cases.

type Branding = Awaited<ReturnType<typeof readWorkspaceBranding>>;

async function readForm(request: Request) {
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
    return { displayName, revision: Number(revision), removeLogo: form.get("removeLogo") === "true", removeMark: form.get("removeMark") === "true", logo: await image("logo"), mark: await image("mark") };
}

async function hostnameOf(request: Request) {
  const body = await brandingJson(request);
  if (!body || typeof body.hostname !== "string") throw new BrandingError("DOMAIN_REQUIRED", "Enter a subdomain.");
  return body.hostname as string;
}

const ACTIONS = {
  save: async (user: BrandingActor, request: Request) => saveWorkspaceBranding(user, await readForm(request)),
  addDomain: async (user: BrandingActor, request: Request) => setWorkspaceDomain(user, await hostnameOf(request)),
  removeDomain: async (user: BrandingActor, request: Request) => removeWorkspaceDomain(user, await hostnameOf(request)),
  verifyDomain: async (user: BrandingActor) => verifyWorkspaceDomain(user),
};
export type BrandingAction = keyof typeof ACTIONS;

export function workspaceBrandingHandler(action: "read" | BrandingAction) {
  return async (request: Request): Promise<Response> => {
    try {
      const user = await requireTenantAdmin(request);
      if (action === "read") return privateBrandingResponse(await readWorkspaceBranding(user));
      if (!user.tenantId) throw new BrandingError("FORBIDDEN", "A workspace is required.", 403);
      await limitBrandingChanges(user.tenantId);
      return privateBrandingResponse(await ACTIONS[action](user, request));
    } catch (error) { return brandingError(error); }
  };
}

export function platformBrandingHandler(action: "read" | BrandingAction) {
  return async (request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> => {
    try {
      const admin = await requirePlatformAdmin(request);
      const { id } = await context.params;
      const actor: BrandingActor = { id: admin.id, tenantId: id, isPlatformAdmin: true, forPlatform: true, isImpersonating: !!(admin as { isImpersonating?: boolean }).isImpersonating };
      return await runWithTenantContext({ tenantId: id, userId: admin.id, roleId: null }, async () => {
        const before = await readWorkspaceBranding(actor);
        if (action === "read") return privateBrandingResponse(before);
        await limitBrandingChanges(id);
        const after = await ACTIONS[action](actor, request);
        // The workspace's own audit log has the change already (tenant-branding-write.ts); this is the platform's copy.
        const summary = (value: Branding) => ({ displayName: value.displayName, hasLogo: !!value.logoUrl, hasIcon: !!value.markUrl, domain: value.domain?.hostname ?? null, domainState: value.domain?.state ?? null });
        await recordPlatformAuditBestEffort({
          actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "TENANT_BRANDING_CHANGED", target: { type: "TENANT", id, tenantId: id },
          before: summary(before), after: summary(after), channel: "HTTP",
        });
        return privateBrandingResponse(after);
      });
    } catch (error) { return brandingError(error); }
  };
}
