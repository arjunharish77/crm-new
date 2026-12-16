"use client";

import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// UI audit 2026-12-16 (X-02): one loading style for the Communications and Settings › Messaging pages.
// Lists use the shared TableSkeleton; forms and detail panels use these Skeleton blocks. The page header
// stays visible above it, and screen readers hear "Loading" once.
export function FormSkeleton({ rows = 3, className, label = "Loading" }: { rows?: number; className?: string; label?: string }) {
  return (
    <div role="status" className={cn("space-y-4 rounded-xl border bg-card p-4", className)} data-loading>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="space-y-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-10 w-full" />
        </div>
      ))}
    </div>
  );
}
