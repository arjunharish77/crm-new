import ThemeRegistry from "@/components/providers/ThemeRegistry";
import { Toaster } from "@/components/ui/sonner";

export default function Layout({ children }: { children: React.ReactNode }) {
  return <ThemeRegistry>{children}<Toaster /></ThemeRegistry>;
}
