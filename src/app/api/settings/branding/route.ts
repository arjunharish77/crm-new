import { workspaceBrandingHandler } from "@/lib/server/tenant-branding-actions";

export const GET = workspaceBrandingHandler("read");
export const PATCH = workspaceBrandingHandler("save");
