import ThemeRegistry from "@/components/providers/ThemeRegistry";
import { Toaster } from "@/components/ui/sonner";
import { AuthProvider } from "@/providers/auth-provider";

// The page has to know who is signed in, and needs nothing else of the CRM.
export default function Layout({ children }: { children: React.ReactNode }) {
  return <ThemeRegistry><AuthProvider>{children}</AuthProvider><Toaster /></ThemeRegistry>;
}
