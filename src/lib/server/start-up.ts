import type { HandedAnswers } from "@/lib/handed-answers";
import { START_UP_PATHS } from "@/lib/start-up-paths";
import { currentUserForStartUp, type CurrentUser } from "@/lib/server/auth";
import { unauthorized } from "@/lib/server/http";
import { answerParts, type PagePart } from "@/lib/server/page-parts";
import { GET as availability } from "@/app/api/agent-availability/me/route";
import { GET as aiRequests } from "@/app/api/ai-requests/count/route";
import { GET as branding } from "@/app/api/branding/route";
import { GET as communications } from "@/app/api/communications/entitlements/route";
import { GET as agentPanel } from "@/app/api/integrations/telephony/agent-panel/route";
import { GET as tickets } from "@/app/api/internal-tickets/summary/route";
import { GET as help } from "@/app/api/public/help/route";
import { GET as general } from "@/app/api/settings/general/route";
import { GET as personal } from "@/app/api/settings/personalization/route";

export type StartUp = { user: CurrentUser; answers: HandedAnswers };

// The menu is never held up for these: what isn't there in time, the browser asks for on its own.
const LONGEST_WAIT_MS = 1_000;

export const START_UP_PARTS: PagePart[] = [
  { path: START_UP_PATHS.communications, get: communications },
  { path: START_UP_PATHS.help, get: help },
  { path: START_UP_PATHS.availability, get: availability },
  { path: START_UP_PATHS.agentPanel, get: agentPanel },
  { path: START_UP_PATHS.branding, get: branding },
  { path: START_UP_PATHS.general, get: general },
  { path: START_UP_PATHS.personal, get: personal },
  { path: START_UP_PATHS.tickets, get: tickets },
  { path: START_UP_PATHS.aiRequests, get: aiRequests },
];

/** What /api/start-up answers. Nobody signed in: 401, as /auth/me says it. A password to replace first, or too many requests: only the person. */
export async function readStartUp(request: Request): Promise<StartUp | Response> {
  const known = await currentUserForStartUp(request);
  if (!known) return unauthorized();
  const { user, tooMany } = known;
  return { user, answers: user.passwordChangeRequired || tooMany ? {} : await answerParts(request, user, START_UP_PARTS, LONGEST_WAIT_MS) };
}
