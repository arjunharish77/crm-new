"use client";

import { HoverLink } from "@/components/common/hover-link";
import { ChevronRight, Mail, MessageCircle, MessageSquareText } from "lucide-react";
import { StandardDialog } from "@/components/common/standard-dialog";
import { CAMPAIGN_CHANNEL_LABELS } from "@/lib/campaign-directory";
import { newCampaignOptions, type CampaignAreaAccess, type NewCampaignChannel } from "@/lib/navigation-access";

const CHANNEL_DETAILS: Record<NewCampaignChannel, { icon: typeof Mail; description: string }> = {
  EMAIL: { icon: Mail, description: "A designed email with a template, a sender address and an audience." },
  WHATSAPP: { icon: MessageCircle, description: "An approved WhatsApp template to people who agreed to hear from you." },
  SMS: { icon: MessageSquareText, description: "A short text message." },
};

// "New campaign" asks for the channel first (owner decision Q3, 23 Dec 2026), then opens that channel's flow.
export function NewCampaignChoices({ access, onChoose }: { access: CampaignAreaAccess; onChoose?: () => void }) {
  return (
    <ul className="space-y-2">
      {newCampaignOptions(access).map(({ channel, href }) => {
        const { icon: Icon, description } = CHANNEL_DETAILS[channel];
        return (
          <li key={channel}>
            <HoverLink href={href} onClick={onChoose} className="flex items-center gap-3 rounded-lg border p-3 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{CAMPAIGN_CHANNEL_LABELS[channel]}</span>
                <span className="block text-sm text-muted-foreground">{description}</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </HoverLink>
          </li>
        );
      })}
    </ul>
  );
}

export function NewCampaignDialog({ open, onClose, access }: { open: boolean; onClose: () => void; access: CampaignAreaAccess }) {
  return (
    <StandardDialog open={open} onClose={onClose} title="New campaign" subtitle="Which channel is it for?" maxWidth="xs">
      <NewCampaignChoices access={access} onChoose={onClose} />
    </StandardDialog>
  );
}
