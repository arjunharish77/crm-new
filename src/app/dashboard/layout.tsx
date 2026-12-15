import DashboardLayout from "@/components/layout/dashboard-layout";
import { MotionPreferences } from "@/components/common/motion-preferences";
import { WorkspaceBrandingProvider } from "@/components/brand/tenant-brand";

// No page transition (UI/UX plan §3.4): the old full-page fade and slide on every route slowed
// navigation for heavy users and remounted the page content on each pathname change.
export default function Layout({ children }: { children: React.ReactNode }) {
  return <MotionPreferences><WorkspaceBrandingProvider><DashboardLayout>{children}</DashboardLayout></WorkspaceBrandingProvider></MotionPreferences>;
}
