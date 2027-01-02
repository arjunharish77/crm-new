"use client";

import { useEffect, useRef, useState, type ComponentProps } from "react";
import Link from "next/link";

// A link in a row, a list or a long menu. A plain Link fetches its page as soon as it is on the screen, so a list of
// fifty leads asked the server for fifty pages that nobody opened (January 2027 audit, FE-05). This one waits until the
// pointer rests on it or the keyboard reaches it; for everything else it is the same link. The main menu keeps Link.
const REST_MS = 80;

export function HoverLink({ onMouseEnter, onMouseLeave, onFocus, onBlur, ...props }: Omit<ComponentProps<typeof Link>, "prefetch">) {
  const address = typeof props.href === "string" ? props.href : JSON.stringify(props.href);
  const [wanted, setWanted] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const forget = () => clearTimeout(timer.current);
  const want = () => { forget(); timer.current = setTimeout(() => setWanted(address), REST_MS); };
  useEffect(() => forget, []);

  return (
    <Link
      {...props}
      // `false` is never, `null` is Next's own way: the page's code and what it can show at once.
      prefetch={wanted === address ? null : false}
      onMouseEnter={(event) => { onMouseEnter?.(event); want(); }}
      onMouseLeave={(event) => { onMouseLeave?.(event); forget(); }}
      onFocus={(event) => { onFocus?.(event); want(); }}
      onBlur={(event) => { onBlur?.(event); forget(); }}
    />
  );
}
