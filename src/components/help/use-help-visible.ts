"use client";

import { useEffect, useState } from "react";
import { fetchOrHanded } from "@/lib/handed-answers";
import { START_UP_PATHS } from "@/lib/start-up-paths";

// The Super Admin can hide the help centre everywhere. Until the answer is "show it", nothing shows it, so a
// hidden help centre never flashes up. Asked once per page load; tried again after a failure.
let known: boolean | null = null;
let waiting: Promise<boolean> | null = null;
const ask = () => (waiting ??= fetchOrHanded(START_UP_PATHS.help)
  .then(async (response) => { if (!response.ok) throw new Error(String(response.status)); return (known = (await response.json())?.visible === true); })
  .catch(() => { waiting = null; return false; }));

export function useHelpVisible(): boolean {
  const [visible, setVisible] = useState(known === true);
  useEffect(() => {
    let gone = false;
    void ask().then((answer) => { if (!gone) setVisible(answer); });
    return () => { gone = true; };
  }, []);
  return visible;
}
