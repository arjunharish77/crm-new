"use client";

import { CircleHelp } from "lucide-react";
import { usePathname } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useWorkspaceBranding } from "@/components/brand/workspace-brand";
import { useHelpVisible } from "@/components/help/use-help-visible";

// The help centre's own page, on the pages about the screen the person is on, with their workspace's logo. It
// needs no sign-in, so the address says which workspace it is.
export function useHelpAddress() {
  const pathname = usePathname();
  const branding = useWorkspaceBranding();
  const params = new URLSearchParams({ from: pathname ?? "/dashboard" });
  if (branding?.publicKey) params.set("workspace", branding.publicKey);
  return `/help?${params}`;
}

// Opens help beside the screen. On a phone the header has no room for it: Help is in the account menu there
// (and everywhere). Nothing shows while the Super Admin hides the help centre.
export function HelpLink({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  if (!useHelpVisible()) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" className="max-md:hidden" aria-label="Help" aria-expanded={open} onClick={onToggle}><CircleHelp className="size-5" /></Button>
      </TooltipTrigger>
      <TooltipContent>Help</TooltipContent>
    </Tooltip>
  );
}
