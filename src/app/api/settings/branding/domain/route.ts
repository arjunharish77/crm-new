import { workspaceBrandingHandler } from "@/lib/server/tenant-branding-actions";

export const POST = workspaceBrandingHandler("addDomain");
export const DELETE = workspaceBrandingHandler("removeDomain");
