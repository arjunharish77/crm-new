import { formatReportValue, type ReportValueType } from "@/lib/report-format";
import type { TargetUnit } from "@/lib/targets";

/** How a target's number is written: 12, ₹4,50,000, 3 h 20 min. */
export const TARGET_VALUE_TYPE: Record<TargetUnit, ReportValueType> = { count: "count", money: "money", minutes: "minutes", number: "decimal" };
export const formatTargetValue = (value: number | null | undefined, unit: TargetUnit): string => formatReportValue(value ?? null, TARGET_VALUE_TYPE[unit]);
