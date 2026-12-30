import { apiFetch } from "@/lib/api";
import { rememberApplicationNames, rememberOwnFields, type OwnReportField } from "@/lib/report-fields";

/** The records and fields this person can use in a report, by the report engine's own keys. The workspace's own fields come with their names. */
export async function loadReportCatalog(): Promise<Record<string, string[]>> {
    const { objects = {}, ownFields = [], applicationNames = {} } = await apiFetch<{ objects?: Record<string, string[]>; ownFields?: OwnReportField[]; applicationNames?: Record<string, string[]> }>("/reports/query");
    rememberOwnFields(ownFields);
    rememberApplicationNames(applicationNames);
    return ownFields.length ? { ...objects, customField: ownFields.map((field) => field.id) } : objects;
}
