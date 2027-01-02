import { recordPagePaths, recordPageSetupPaths, type RecordPageType } from "@/lib/record-page-paths";
import type { PagePart } from "@/lib/server/page-parts";
import { GET as activityTypes } from "@/app/api/activity-types/route";
import { GET as applications } from "@/app/api/applications/route";
import { GET as callScript } from "@/app/api/call-scripts/for-record/route";
import { GET as cases } from "@/app/api/cases/route";
import { GET as emailComposer } from "@/app/api/communications/compose/email/route";
import { GET as customFields } from "@/app/api/custom-fields/route";
import { GET as pushAttempts } from "@/app/api/external-integrations/attempts/route";
import { GET as firstCalls } from "@/app/api/first-calls/of-lead/[leadId]/route";
import { GET as availableForms } from "@/app/api/forms/available/route";
import { GET as tickets } from "@/app/api/internal-tickets/route";
import { GET as leadStatuses } from "@/app/api/lead-statuses/route";
import { GET as lead } from "@/app/api/leads/[id]/route";
import { GET as leadFlags } from "@/app/api/leads/[id]/contact-flags/route";
import { GET as recommendations } from "@/app/api/next-best-action/recommendations/route";
import { GET as opportunities } from "@/app/api/opportunities/route";
import { GET as opportunity } from "@/app/api/opportunities/[id]/route";
import { GET as opportunityFlags } from "@/app/api/opportunities/[id]/contact-flags/route";
import { GET as stageHistory } from "@/app/api/opportunities/[id]/history/route";
import { GET as recordLayout } from "@/app/api/settings/record-layout/route";
import { GET as tasks } from "@/app/api/tasks/route";

// Which route answers each part of a record's page (FE-01, audit of January 2027). Nothing is decided here about who
// may see what: every part is its own route's GET (page-parts.ts).

export function recordPageParts(type: RecordPageType, id: string, withSetup: boolean): PagePart[] {
  const paths = recordPagePaths(type, id);
  const given = { params: Promise.resolve({ id }) };
  const isLead = type === "LEAD";
  const parts: PagePart[] = [
    { path: paths.record, get: (request) => (isLead ? lead(request, given) : opportunity(request, given)) },
    { path: paths.tasks, get: tasks },
    { path: paths.flags, get: (request) => (isLead ? leadFlags(request, given) : opportunityFlags(request, given)) },
    { path: paths.email, get: emailComposer },
    { path: paths.cases, get: cases },
    { path: paths.applications, get: applications },
    { path: paths.script, get: callScript },
    { path: paths.recommendations, get: recommendations },
    { path: paths.pushes, get: pushAttempts },
    { path: paths.tickets, get: tickets },
  ];
  if (paths.opportunities) parts.push({ path: paths.opportunities, get: opportunities });
  if (paths.firstCalls) parts.push({ path: paths.firstCalls, get: (request) => firstCalls(request, { params: Promise.resolve({ leadId: id }) }) });
  if (paths.history) parts.push({ path: paths.history, get: (request) => stageHistory(request, given) });
  if (!withSetup) return parts;
  const setup = recordPageSetupPaths(type);
  return [
    ...parts,
    { path: setup.layout, get: recordLayout },
    { path: setup.fields, get: customFields },
    { path: setup.activityTypes, get: activityTypes },
    { path: setup.statuses, get: leadStatuses },
    { path: setup.forms, get: availableForms },
  ];
}
