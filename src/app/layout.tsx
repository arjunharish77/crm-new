import type { Metadata } from "next";
import "./globals.css";
import { appUrl } from "@/lib/app-url";
import { COLOR_THEME_STORAGE_KEY, DEFAULT_COLOR_THEME } from "@/lib/color-themes";
import { START_UP_SCRIPT } from "@/lib/start-up-script";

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
        <script dangerouslySetInnerHTML={{ __html: START_UP_SCRIPT }} />
      </head>
      <body className="font-sans antialiased">
        {/* Nothing of the CRM here: who is signed in, notifications and calls start in the layouts of the dashboard
            and the platform pages (AppProviders), and every other area has a small layout with only what it uses. */}
        {children}
      </body>
    </html>
  );
}
