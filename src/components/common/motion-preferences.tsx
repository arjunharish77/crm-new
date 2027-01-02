"use client";

import { MotionConfig } from "framer-motion";

// `reducedMotion="user"` makes every `motion.*` component inside respect the OS-level
// prefers-reduced-motion setting (opacity still animates; transforms and layout motion become
// instant). It wraps only the signed-in app: sign-in and public pages don't download the
// animation library, and fade in with the CSS classes of globals.css.
export function MotionPreferences({ children }: { children: React.ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
