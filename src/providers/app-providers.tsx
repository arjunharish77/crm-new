"use client";

import type { ReactNode } from "react";
import ThemeRegistry from "@/components/providers/ThemeRegistry";
import { DialogsProvider } from "@/components/common/dialogs-provider";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PageSpeedReporter } from "@/components/measure/page-speed";
import { ActiveCallProvider } from "./active-call-provider";
import { AuthProvider } from "./auth-provider";
import { ColorThemeProvider } from "./color-theme-provider";
import { FirstCallGate } from "./first-call-gate";
import { GeneralSettingsProvider } from "./general-settings-provider";
import { InboundCallPopupGate } from "./inbound-call-popup-gate";
import { NotificationProvider } from "./notification-provider";

// What the pages of the CRM itself have around them (the layouts of the dashboard and the platform pages). Pages for
// people who aren't signed in never load this: each has a small layout of its own.
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <ThemeRegistry>
      <TooltipProvider>
        <ColorThemeProvider>
          <PageSpeedReporter />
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
