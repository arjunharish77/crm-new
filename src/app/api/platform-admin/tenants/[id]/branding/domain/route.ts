import { platformBrandingHandler } from "@/lib/server/tenant-branding-actions";

export const POST = platformBrandingHandler("addDomain");
export const DELETE = platformBrandingHandler("removeDomain");
