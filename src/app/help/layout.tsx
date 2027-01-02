import type { Metadata } from "next";
import { HelpShell } from "@/components/help/help-shell";
import ThemeRegistry from "@/components/providers/ThemeRegistry";
import { helpMenu } from "@/lib/help/content";

// Help centre (owner, 27 Dec 2026): open to everyone without signing in, ready-made while the CRM is built.
// The pages say "the CRM", never the product's name: workspaces show them on their own address.
export const dynamic = "force-static";

export const metadata: Metadata = {
  title: { default: "Help centre", template: "%s | Help centre" },
  description: "How to use the CRM: every screen, step by step, with pictures.",
  openGraph: { title: "Help centre", description: "How to use the CRM: every screen, step by step, with pictures.", type: "website" },
};

export default function HelpLayout({ children }: { children: React.ReactNode }) {
  return <ThemeRegistry><HelpShell menu={helpMenu()}>{children}</HelpShell></ThemeRegistry>;
}
