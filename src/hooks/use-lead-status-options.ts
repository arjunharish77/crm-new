"use client";

import { useMemo } from "react";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { leadStatusOptions } from "@/lib/lead-status-options";

// The workspace's lead statuses as picker options. Pass the saved config being edited as `inUse`
// so an archived status it still uses is offered as "Name (archived)".
export function useLeadStatusOptions(inUse?: unknown) {
  const { statuses } = useLeadStatuses();
  return useMemo(() => leadStatusOptions(statuses, inUse), [statuses, inUse]);
}
