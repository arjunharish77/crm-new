// The one question after a solved case, as its page and its route both know it (ATK-14, audit of January 2027).

/** The link in the message works this long. An answer that was given stays. */
export const SURVEY_DAYS = 30;
export const SURVEY_COMMENT_MAX = 2000;
export const SURVEY_COMMENT_TOO_LONG = "A comment can have at most 2,000 characters. Please make it shorter.";

export const surveyClosed = (survey: { sentAt: string | Date | null; respondedAt: string | Date | null }, now = Date.now()) =>
  !survey.respondedAt && !!survey.sentAt && new Date(survey.sentAt).getTime() < now - SURVEY_DAYS * 86_400_000;
