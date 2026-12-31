import { AGENCY_SHOW_LABELS } from "@/lib/capture/sources";
import { agencyRoute } from "@/lib/server/capture/agency-http";
import { agencyLeads, type AgencyFilter } from "@/lib/server/capture/agency-page";
import { listUploads, templateColumns } from "@/lib/server/capture/uploads";

type Params = { params: Promise<{ sourceId: string }> };
const FILTERS = new Set(["ALL", "NEW", "KNOWN", "REFUSED"]);
/** The page of an agency: who they are, their files and the leads they sent. */
export const GET = (request: Request, { params }: Params) => agencyRoute(request, params, async ({ source, contact }) => {
  const query = new URL(request.url).searchParams, filter = query.get("filter") ?? "ALL", before = query.get("before");
  const leads = await agencyLeads(source, { filter: (FILTERS.has(filter) ? filter : "ALL") as AgencyFilter, uploadId: query.get("uploadId"), before: before && /^\d{4}-\d\d-\d\dT[\d:.]+Z~[0-9a-f-]{36}$/.test(before) ? before : null });
  if (before) return { leads };
  return { workspace: source.workspace, name: source.name, isActive: source.isActive, person: { name: contact.name, email: contact.email }, shows: source.settings.shows.map((key) => ({ key, label: AGENCY_SHOW_LABELS[key] })), template: await templateColumns(source), uploads: await listUploads(source.tenantId, source.id), leads };
});
