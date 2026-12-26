import { designOf, type ReportDesign } from "@/lib/designed-report";
import { reportDesignSchema } from "@/lib/server/designed-reports/schema";
import { AccessDeniedError } from "@/lib/server/module-access-error";

export const DESIGN_BROKEN = "This report uses something that is no longer in this workspace. Ask your AI app to change it, or make a new one.";

export function readDesign(config: unknown): ReportDesign | null {
  const design = designOf(config);
  if (!design) return null;
  const parsed = reportDesignSchema.safeParse(design);
  if (!parsed.success) throw new AccessDeniedError(DESIGN_BROKEN, "REPORT_DESIGN_INVALID");
  return parsed.data as ReportDesign;
}
