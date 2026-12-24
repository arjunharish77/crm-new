import { PAGE_WIDE } from "@/components/layout/page-width";

// Communications pages. Campaigns, templates, senders, domains, reports and setup are in the main menu,
// so they aren't repeated as tabs here (UI review 23 Dec 2026, N1 and N4). Each page's API checks access
// and the page shows its own "no access" state.
export default function CommunicationsLayout({ children }: { children: React.ReactNode }) {
  return <div className={PAGE_WIDE}>{children}</div>;
}
