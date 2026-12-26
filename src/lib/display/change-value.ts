import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount, formatMoney, formatPercent } from "@/lib/display/format";
import type { ChangeEntry, ChangeValueType, FieldChange } from "@/types/record-feed";

// How the Activity and History tabs print a value. Names, option
// labels and phone numbers arrive resolved from the server; dates and money use the workspace
// settings here.

export function formatDuration(seconds: unknown) {
  const total = Math.round(Number(seconds));
  if (seconds === null || seconds === undefined || !Number.isFinite(total)) return "Empty";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

export function formatChangeValue(type: ChangeValueType, value: unknown): string {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return "Empty";
  switch (type) {
    case "BOOLEAN": return value === true || value === "true" ? "Yes" : "No";
    case "LIST": return (Array.isArray(value) ? value : [value]).map(String).join(", ");
    case "MONEY": return formatMoney(value as number);
    case "PERCENT": return formatPercent(value as number, { fromPercent: true, digits: 2 });
    case "NUMBER": return formatCount(value as number);
    case "DURATION": return formatDuration(value);
    case "DATE": {
      // A date has no time zone: print its own day, never shift it.
      const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
      return match ? `${match[3]}/${match[2]}/${match[1]}` : String(value);
    }
    case "DATETIME": return formatWorkspaceDateTime(value as string);
    default: return String(value);
  }
}

export function describeChange(change: FieldChange) {
  const after = formatChangeValue(change.type, change.after);
  if (change.beforeUnknown) return `${change.label}: ${after}`;
  return `${change.label}: ${formatChangeValue(change.type, change.before)} → ${after}`;
}

export function summarizeEntry(entry: ChangeEntry, noun: string) {
  if (entry.action === "CREATE") return `${noun} created`;
  if (entry.action === "DELETE") return `${noun} deleted`;
  if (entry.action === "MERGE") return entry.reason ?? "Merged";
  if (entry.action === "UNMERGE") return "Merge undone";
  if (entry.action === "RESTORE") return `${noun} restored from the recycle bin`;
  if (entry.changes.length === 1) {
    const [change] = entry.changes;
    const after = formatChangeValue(change.type, change.after);
    return change.beforeUnknown ? `${change.label} set to ${after}` : `${change.label} changed: ${formatChangeValue(change.type, change.before)} → ${after}`;
  }
  return `${entry.changes.length} fields changed`;
}
