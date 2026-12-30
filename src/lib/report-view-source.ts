type ViewCondition = { field?: unknown; operator?: unknown; value?: unknown };
type ViewTab = { module?: unknown; filters?: { logic?: unknown; conditions?: ViewCondition[] } | null };

const VIEW_MODULE: Record<string, string> = { lead: "LEADS", opportunity: "OPPORTUNITIES", application: "APPLICATIONS" };

/** What a saved report takes from the view it is about: the conditions of the view's tab for the same records. */
export function reportViewConditions(root: string, config: unknown): { logic: "AND" | "OR"; conditions: ViewCondition[] } {
  const tabs = (config as { tabs?: unknown } | null)?.tabs;
  const list: ViewTab[] = Array.isArray(tabs) ? tabs : [];
  const tab = list.find((item) => String(item?.module).toUpperCase() === (VIEW_MODULE[root] ?? "ACTIVITIES")) ?? list[0];
  const conditions = (Array.isArray(tab?.filters?.conditions) ? tab.filters.conditions : []).filter((condition) => condition?.field);
  return { logic: tab?.filters?.logic === "OR" ? "OR" : "AND", conditions };
}
