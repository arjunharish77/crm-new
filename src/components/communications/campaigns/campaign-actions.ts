import { targetStatusFor, type CampaignStatus, type CampaignUserAction } from "@/lib/communication-campaigns/state-machine";
import { CAMPAIGN_STATUS_TEXT, RUN_KIND_TEXT, RUN_STATUS_TEXT, type CampaignVersionView, type CampaignView, type RunView } from "@/components/communications/campaigns/types";

// Communications P3 WP-3O: which campaign actions to offer (the same pure table the server guards with,
// WP-3A state-machine.ts, plus the person's rights), and the status timeline built from the campaign,
// its frozen versions and its runs. Pure, for the detail page and tests.
// UI audit 2026-12-16 (CA-08): no content fingerprint in the timeline.

export type CampaignActionOption = {
  action: CampaignUserAction;
  label: string;
  /** Reject and cancel ask for a reason (reject: required). */
  reason: "required" | "optional" | "none";
  destructive?: boolean;
  confirm?: string;
  /** CA-18 (21 Dec 2026): shown but not usable, with the reason (approve/reject on your own campaign). */
  disabledReason?: string;
};

const LABELS: Record<CampaignUserAction, Omit<CampaignActionOption, "action">> = {
  submit: { label: "Submit", reason: "none" },
  approve: { label: "Approve", reason: "optional", confirm: "Approve this version? Nobody can approve a campaign they created or submitted." },
  reject: { label: "Reject", reason: "required", destructive: true },
  withdraw: { label: "Withdraw from review", reason: "optional" },
  reopen: { label: "Reopen as draft", reason: "optional", confirm: "Reopen this campaign as a draft? Its approval is dropped and it must be submitted again." },
  schedule: { label: "Schedule", reason: "none", confirm: "Schedule this campaign at the approved time?" },
  launch: { label: "Send now", reason: "none", confirm: "Send the approved version now? Every send check runs first (approval, reputation, credits)." },
  pause: { label: "Pause", reason: "optional", confirm: "Pause the campaign? Queued emails no one has started sending are held; nothing already accepted is recalled." },
  resume: { label: "Resume", reason: "none", confirm: "Resume the campaign? The approval is checked again first." },
  cancel: { label: "Cancel campaign", reason: "optional", destructive: true },
};

const ORDER: CampaignUserAction[] = ["approve", "reject", "launch", "schedule", "resume", "pause", "withdraw", "reopen", "cancel"];

/**
 * `currentUserId` + the campaign's owners (creator, submitter, current version's author): the server
 * refuses approve/reject from them (SELF_APPROVAL_FORBIDDEN), so those buttons are disabled with the reason.
 */
export function campaignActionsFor(campaign: Pick<CampaignView, "status" | "scheduledAt" | "recurrence"> & Partial<Pick<CampaignView, "createdBy" | "submittedBy">>, rights: { manage: boolean; approve: boolean }, options: { pausedFrom?: CampaignStatus | null; currentUserId?: string | null; versionAuthor?: string | null } = {}): CampaignActionOption[] {
  const owners = [campaign.createdBy, campaign.submittedBy, options.versionAuthor].filter((id): id is string => !!id);
  const own = !!options.currentUserId && owners.includes(options.currentUserId);
  const state = { status: campaign.status as CampaignStatus, pausedFrom: options.pausedFrom ?? null };
  return ORDER.filter((action) => {
    const right = action === "approve" || action === "reject" ? rights.approve : rights.manage;
    if (!right) return false;
    if (action === "schedule" && !campaign.scheduledAt && !campaign.recurrence) return false;
    // A draft is submitted from the composer (it saves first); cancel a draft from here.
    return targetStatusFor(action, state) !== null;
  }).map((action) => ({
    action,
    ...LABELS[action],
    ...(own && (action === "approve" || action === "reject") ? { disabledReason: "You created or submitted this campaign, so another approver has to decide." } : {}),
  }));
}

export type TimelineEvent = { at: string; title: string; detail?: string; tone?: "success" | "warning" | "danger" | "info" | "neutral" };

export function campaignTimeline(campaign: CampaignView, versions: CampaignVersionView[], runs: RunView[]): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  if (campaign.createdAt) events.push({ at: campaign.createdAt, title: "Draft created" });
  for (const version of versions) {
    if (version.createdAt) events.push({ at: version.createdAt, title: `Version ${version.versionNumber} frozen`, tone: "info" });
  }
  if (campaign.submittedAt) events.push({ at: campaign.submittedAt, title: "Submitted" });
  if (campaign.approvedAt) {
    const basis = campaign.approvalBasis === "NO_POLICY" ? "no approval rule applied" : campaign.approvalBasis === "POLICY" ? "by an approval rule" : campaign.approvalBasis === "REQUESTED" ? "after a requested review" : null;
    events.push({ at: campaign.approvedAt, title: "Approved", detail: basis ?? undefined, tone: "success" });
  }
  for (const run of runs) {
    const kind = RUN_KIND_TEXT[run.kind] ?? run.kind;
    if (run.startedAt) events.push({ at: run.startedAt, title: `${kind} started` });
    if (run.finishedAt) {
      const status = RUN_STATUS_TEXT[run.status] ?? { label: run.status, tone: "neutral" as const };
      events.push({ at: run.finishedAt, title: `${kind}: ${status.label.toLowerCase()}`, tone: status.tone === "accent" ? "info" : status.tone });
    } else if (!run.startedAt && run.createdAt && (run.status === "SKIPPED" || run.status === "CANCELLED" || run.status === "HELD")) {
      events.push({ at: run.createdAt, title: `${kind}: ${(RUN_STATUS_TEXT[run.status]?.label ?? run.status).toLowerCase()}`, tone: "warning" });
    }
  }
  if (campaign.updatedAt) {
    const status = CAMPAIGN_STATUS_TEXT[campaign.status];
    events.push({ at: campaign.updatedAt, title: `Now: ${status?.label ?? campaign.status}`, detail: campaign.statusReason ?? undefined, tone: status?.tone === "accent" ? "info" : status?.tone });
  }
  return events.sort((a, b) => a.at.localeCompare(b.at));
}
