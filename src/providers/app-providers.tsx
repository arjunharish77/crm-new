"use client";

import type { ReactNode } from "react";
import { useSelectedLayoutSegment } from "next/navigation";
import ThemeRegistry from "@/components/providers/ThemeRegistry";
import { DialogsProvider } from "@/components/common/dialogs-provider";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ActiveCallProvider } from "./active-call-provider";
import { AuthProvider } from "./auth-provider";
import { ColorThemeProvider } from "./color-theme-provider";
import { FirstCallGate } from "./first-call-gate";
import { GeneralSettingsProvider } from "./general-settings-provider";
import { InboundCallPopupGate } from "./inbound-call-popup-gate";
import { NotificationProvider } from "./notification-provider";

// A workspace's own portal pages are for its applicants and clients: nothing of the CRM (who is signed in, calls,
// notifications, colours) starts there.
const PORTAL_SEGMENTS = new Set(["portal-site", "portal-preview"]);

export function AppProviders({ children }: { children: ReactNode }) {
  const segment = useSelectedLayoutSegment();
  if (segment && PORTAL_SEGMENTS.has(segment)) return children;
  // An agency's own page: its people are no users of the CRM either, but it uses the CRM's windows and messages.
  if (segment === "agency") return <ThemeRegistry><TooltipProvider><DialogsProvider>{children}</DialogsProvider><Toaster /></TooltipProvider></ThemeRegistry>;
  return (
    <ThemeRegistry>
      <TooltipProvider>
        <ColorThemeProvider>
          <AuthProvider>
            <GeneralSettingsProvider>
              <NotificationProvider>
                {/* Above everything that opens a window, the call providers included: a window asks
                    "Discard your unsaved changes?" through it (use-editor-dismiss-guard). */}
                <DialogsProvider>
                  <ActiveCallProvider>
                    <InboundCallPopupGate>
                      {children}
                      <FirstCallGate />
                      <Toaster />
                    </InboundCallPopupGate>
                  </ActiveCallProvider>
                </DialogsProvider>
              </NotificationProvider>
            </GeneralSettingsProvider>
          </AuthProvider>
        </ColorThemeProvider>
      </TooltipProvider>
    </ThemeRegistry>
  );
}
