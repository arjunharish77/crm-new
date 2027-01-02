import { requireCurrentUser } from "@/lib/server/auth";
import { answerParts } from "@/lib/server/page-parts";
import { recordPageParts } from "@/lib/server/record-page";
import { route } from "@/lib/server/route";

// Everything the opportunity's page shows when it opens, in one answer: each part as its own address answers it
// (record-page.ts). The activity feed stays on its own, it comes in pages.
export const GET = route(
  { guard: requireCurrentUser, params: ["id"], failed: "The opportunity couldn't be opened" },
  ({ request, user, params }) => answerParts(request, user, recordPageParts("OPPORTUNITY", params.id, new URL(request.url).searchParams.get("setup") === "1")),
);
