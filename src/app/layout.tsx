import type { Metadata } from "next";
import "./globals.css";
import { appUrl } from "@/lib/app-url";
import { COLOR_THEME_STORAGE_KEY, DEFAULT_COLOR_THEME } from "@/lib/color-themes";
import { AppProviders } from "../providers/app-providers";

export const metadata: Metadata = {
  // Absolute URLs for the share image (opengraph-image.png) and icons.
  metadataBase: appUrl(),
  title: "Unnatify",
  description: "Secure, multi-tenant CRM SaaS",
};

// Applied before hydration so the chosen color theme never flashes to the
// "forest" default on load, mirroring how next-themes avoids a dark-mode flash.
const NO_FLASH_SCRIPT = `try {
  var t = window.localStorage.getItem(${JSON.stringify(COLOR_THEME_STORAGE_KEY)}) || ${JSON.stringify(DEFAULT_COLOR_THEME)};
  document.documentElement.setAttribute('data-color-theme', t);
} catch (e) {}`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: NO_FLASH_SCRIPT }} />
      </head>
      <body className="font-sans antialiased">
        {/* Reduced-motion support now wraps only the areas that animate (MotionPreferences in
            the dashboard, login and reset-password layouts), so public pages don't load the
            animation library (round-2 plan P4). */}
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
