import { platformBrandingHandler } from "@/lib/server/tenant-branding-actions";

export const GET = platformBrandingHandler("read");
export const PATCH = platformBrandingHandler("save");
