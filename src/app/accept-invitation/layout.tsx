import ThemeRegistry from "@/components/providers/ThemeRegistry";

export default function Layout({ children }: { children: React.ReactNode }) {
  return <ThemeRegistry>{children}</ThemeRegistry>;
}
