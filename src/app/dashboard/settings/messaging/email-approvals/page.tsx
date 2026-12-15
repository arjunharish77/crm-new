import Link from "next/link";
import { PageHeader } from "@/components/layout/page-header";
import { ApprovalPoliciesManager } from "@/components/communications/approvals/approval-policies";

// Settings › Messaging & AI › Email campaign approvals (Communications P3 WP-3H rules, UI by WP-3O). Off by
// default (P3-Q4). Workspace admins only (the Settings layout and the API both check). Decisions are made
// in My work › Approvals or on the campaign page; rejecting an email campaign needs a reason.
export default function EmailCampaignApprovalsPage() {
  return (
    <div className="min-w-0 space-y-4">
      <PageHeader
        title="Email campaign approvals"
        description="Rules that send some email campaigns for review before they can be scheduled or sent. Without a rule that's on, a submitted campaign is approved straight away; anyone can still ask for a review when submitting."
        actions={<Link href="/dashboard/approvals?type=CAMPAIGN" className="text-sm underline underline-offset-2">Waiting for approval</Link>}
      />
      <ApprovalPoliciesManager />
    </div>
  );
}
