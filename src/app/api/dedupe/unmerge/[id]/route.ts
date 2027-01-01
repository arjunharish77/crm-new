import { requireTenantAdmin } from "@/lib/server/auth";
import { unmergeForTenant } from "@/lib/server/dedupe";
import { badRequest } from "@/lib/server/http";
import { route } from "@/lib/server/route";

const REFUSED: Record<string, string> = {
  MERGE_AUDIT_NOT_FOUND: "Merge record not found",
  ALREADY_UNMERGED: "This merge has already been undone",
  RECORD_NOT_FOUND: "The record that was merged in no longer exists, so this merge can't be undone.",
};

// `kept` in the answer names the fields somebody changed since the merge, which stay as they are.
export const POST = route(
  { guard: requireTenantAdmin, workspace: true, params: ["id"], failed: "The merge couldn't be undone", onError: (error) => { const words = error instanceof Error && REFUSED[error.message]; return words ? badRequest(words) : null; } },
  ({ user, params }) => unmergeForTenant(user, params.id),
);
