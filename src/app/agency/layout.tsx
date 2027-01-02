import { DialogsProvider } from "@/components/common/dialogs-provider";
import ThemeRegistry from "@/components/providers/ThemeRegistry";
import { Toaster } from "@/components/ui/sonner";

// An agency's own page: its people are no users of the CRM, but it uses the CRM's windows and messages.
export default function Layout({ children }: { children: React.ReactNode }) {
  return <ThemeRegistry><DialogsProvider>{children}</DialogsProvider><Toaster /></ThemeRegistry>;
}
