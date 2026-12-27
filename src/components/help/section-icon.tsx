import { AudioLines, BarChart3, BriefcaseBusiness, Compass, LifeBuoy, LayoutDashboard, MessageCircle, PlugZap, SlidersHorizontal, Trophy, WandSparkles, type LucideIcon } from "lucide-react";
import type { HelpSectionSlug } from "@/lib/help/sections";

const ICONS: Record<HelpSectionSlug, LucideIcon> = {
  start: Compass, "my-work": LayoutDashboard, sales: BriefcaseBusiness, calls: AudioLines, messages: MessageCircle, service: LifeBuoy,
  marketing: WandSparkles, reports: BarChart3, rewards: Trophy, settings: SlidersHorizontal, connect: PlugZap,
};
export function HelpSectionIcon({ section, className }: { section: HelpSectionSlug; className?: string }) {
  const Icon = ICONS[section];
  return <Icon aria-hidden className={className} />;
}
