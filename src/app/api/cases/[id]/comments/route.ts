import { requireInternalUser } from "@/lib/server/auth";
import { badRequest, forbidden, userMessage } from "@/lib/server/http";
import { assertCaseOpenable, CASE_NOT_FOUND_MESSAGE } from "@/lib/server/case-access";
import { addCommentToCase } from "@/lib/repositories/cases-postgres";
import { maskCaseForUser } from "@/lib/server/record-privacy";
import { route } from "@/lib/server/route";

export const POST = route(
  {
    guard: requireInternalUser, params: ["id"], body: "json", maxBytes: 1024 * 1024, once: "CASE_COMMENT", failed: "Failed to add comment",
    words: { unreadable: "Comment body is required" },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "";
      if (message === "CASE_NOT_FOUND") return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
      if (message === "CASE_COMMENT_BODY_REQUIRED") return badRequest("Comment body is required");
      if (message.startsWith("MODULE_DISABLED")) return forbidden("Service desk is not enabled for this workspace");
    },
  },
  async ({ user, params: { id }, body: sent }) => {
    const body = sent as { body?: string; isInternal?: boolean } | null;
    if (!body?.body) return badRequest("Comment body is required");
    await assertCaseOpenable(user, id);
    const comment = await addCommentToCase(user, id, { body: body.body, isInternal: body.isInternal });
    if (!comment) return userMessage(CASE_NOT_FOUND_MESSAGE, 404);
    return maskCaseForUser(user, comment);
  },
);
