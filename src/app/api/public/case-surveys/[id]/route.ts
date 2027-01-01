import { z } from "zod";
import { SURVEY_COMMENT_MAX, SURVEY_COMMENT_TOO_LONG, SURVEY_DAYS, surveyClosed } from "@/lib/case-survey";
import { getCaseSurveyForPublic, submitCaseSurveyResponse } from "@/lib/repositories/case-survey-postgres";
import { checkRateLimit, connectionFromRequest } from "@/lib/server/rate-limit";
import { route } from "@/lib/server/route";
import { UserError } from "@/lib/user-error";

// Public, unauthenticated CSAT/NPS response capture (gap checklist Module 11, item 15) --
// identified by the response row's own id, the same "the id itself is the unguessable token"
// convention the existing unsubscribe-link flow already uses. What may be sent: lib/case-survey.ts.

/** A minute, for one connection. */
const limited = (kind: "open" | "answer", limit: number) => async (request: Request) => {
  if (!(await checkRateLimit({ key: `case-survey-${kind}:${connectionFromRequest(request)}`, limit, windowSeconds: 60 })).allowed) throw new UserError("SLOW_DOWN", "That was a lot at once. Please wait a minute and try again.", 429);
};
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (id: string) => { if (!ID.test(id)) throw noSurvey(); return id; };

const noSurvey = () => new UserError("CASE_SURVEY_NOT_FOUND", "This survey link is no longer valid.", 404);
const closed = () => new UserError("CASE_SURVEY_ENDED", `This survey is closed. It could be answered for ${SURVEY_DAYS} days after it was sent.`, 410);
/** What the repository says, as a sentence for the person. */
const REFUSED: Record<string, () => UserError> = {
  CASE_SURVEY_NOT_FOUND: noSurvey, CASE_SURVEY_ENDED: closed,
  CASE_SURVEY_ALREADY_SUBMITTED: () => new UserError("CASE_SURVEY_ALREADY_SUBMITTED", "This survey was answered already. Thank you.", 409),
  CASE_SURVEY_SCORE_INVALID: () => new UserError("CASE_SURVEY_SCORE_INVALID", "Choose one to five stars."),
};

const answer = z.object({
  score: z.number("Choose one to five stars.").min(1, "Choose one to five stars.").max(5, "Choose one to five stars."),
  comment: z.string("Write the comment as text.").transform((text) => text.replaceAll("\u0000", "").trim()).pipe(z.string().max(SURVEY_COMMENT_MAX, SURVEY_COMMENT_TOO_LONG)).nullish(),
});

export const GET = route({ guard: limited("open", 120), params: ["id"], failed: "Failed to load survey" }, async ({ params }) => {
  const survey = await getCaseSurveyForPublic(idOf(params.id));
  if (!survey) throw noSurvey();
  if (surveyClosed(survey)) throw closed();
  return survey;
});

export const POST = route({ guard: limited("answer", 30), params: ["id"], body: answer, maxBytes: 16 * 1024, failed: "Failed to submit survey response" }, async ({ params, body }) => {
  const saved = await submitCaseSurveyResponse(idOf(params.id), { score: body.score, comment: body.comment ?? null }).catch((error) => { throw (error instanceof Error && REFUSED[error.message]?.()) || error; });
  return { score: saved.score, respondedAt: saved.respondedAt };
});
