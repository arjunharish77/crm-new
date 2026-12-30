import { formatWorkspaceDate } from "@/lib/date-format";

// The words the AI apps screens use (docs/crm/modules/mcp.md). Client-safe, and shared with the CSV file,
// so the page and the file say the same.

export type McpAccessWord = "OFF" | "READ" | "CHANGE";
export const MCP_ACCESS_OPTIONS: ReadonlyArray<{ value: McpAccessWord; label: string }> = [
  { value: "OFF", label: "Off" },
  { value: "READ", label: "Read only" },
  { value: "CHANGE", label: "Read and change" },
];

type Tone = "neutral" | "info" | "success" | "warning" | "danger";
export const MCP_OUTCOME_WORDS: Record<string, { label: string; tone: Tone }> = {
  OK: { label: "Done", tone: "success" },
  REFUSED: { label: "Not allowed", tone: "warning" },
  LIMIT: { label: "Limit reached", tone: "warning" },
  NOT_FOUND: { label: "Not found", tone: "neutral" },
  INVALID: { label: "Not understood", tone: "neutral" },
  ERROR: { label: "Failed", tone: "danger" },
};
export const MCP_LEVEL_WORDS: Record<string, string> = { READ: "Read", EVERYDAY: "Everyday change", SENSITIVE: "Sensitive change" };

export const outcomeWords = (value: string) => MCP_OUTCOME_WORDS[value] ?? { label: "Other", tone: "neutral" as Tone };
export const levelWords = (value: string) => MCP_LEVEL_WORDS[value] ?? "Other";

const RECORD_WORDS: Record<string, [one: string, many: string]> = {
  LEAD: ["lead", "leads"], OPPORTUNITY: ["opportunity", "opportunities"], ACTIVITY: ["activity", "activities"],
  TASK: ["task", "tasks"], CASE: ["case", "cases"], APPLICATION: ["application", "applications"], CALL: ["call", "calls"], PORTAL: ["portal", "portals"],
};

/** "3 leads", "1 task", "12 records" (a search finds several kinds), or "" for none. */
export function recordCountWords(type: string | null, count: number) {
  if (count <= 0) return "";
  const [one, many] = RECORD_WORDS[type ?? ""] ?? ["record", "records"];
  return `${count.toLocaleString("en-IN")} ${count === 1 ? one : many}`;
}

export function recordWord(type: string | null) {
  const word = (RECORD_WORDS[type ?? ""] ?? ["record"])[0];
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** "createdFrom" -> "Created from", "leadId" -> "Lead". */
export function askedName(name: string) {
  const words = name.replace(/Ids?$/, "").replace(/[_.]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase() || name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}/;

/** What the log kept of one input. Typed text was never stored, so all it can say is that there was some. */
export function askedValue(value: unknown): string {
  if (Array.isArray(value)) return [...new Set(value.map(askedValue))].join(", ") || "none";
  if (value === null || value === undefined) return "empty";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return value.toLocaleString("en-IN");
  const text = String(value);
  if (text === "(typed text)") return "typed text (not kept)";
  if (text === "(value)") return "a value (not kept)";
  if (UUID.test(text)) return "one chosen";
  if (DATE.test(text)) return formatWorkspaceDate(text);
  return text.replace(/_/g, " ").toLowerCase();
}

/** Decision 4 and "Known limits" in the design: what an admin accepts before anything can be opened. */
export const MCP_NOTICE: readonly string[] = [
  "What people read or write through an AI app, such as names, notes and messages, is sent to the company behind that app. The CRM can't take it back.",
  "Phone numbers and email addresses stay hidden unless you turn them on in Settings.",
  "You see here which records were used and when. You can't see what people type to the AI or what it answers.",
  "Each person sees through an AI app only what they can already see in the CRM.",
];
