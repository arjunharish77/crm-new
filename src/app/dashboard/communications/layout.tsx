"use client";

import { usePathname } from "next/navigation";
import { CommunicationsNav } from "@/components/communications/section/communications-nav";
import { useCommunicationsAccess } from "@/hooks/use-communications-access";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { visibleCommunicationsSections } from "@/lib/communications-navigation";

// Communications P3 WP-3O (P3-Q17): Campaigns, Templates, Senders, Domains, Reports and Email setup. The
// links follow the same feature keys and rights as the main navigation; each page's API checks again
// and the page shows its own "no access" state, so nothing here blocks rendering.
export default function CommunicationsLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { access } = useCommunicationsAccess();
  const journeys = useModuleEnabled("JOURNEY_ORCHESTRATION");
  return (
    <div className="mx-auto min-w-0 max-w-[1680px]">
      <CommunicationsNav sections={visibleCommunicationsSections(access)} pathname={pathname} showJourneysLink={journeys && access.campaigns} />
      {children}
    </div>
  );
}
