"use client";

import { MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

// UI audit 2026-12-16 (SE-07, MR-07): the less common row actions in one menu instead of a row of outline
// buttons, so rows don't wrap on narrow screens. Destructive actions (Archive) come last, after a
// separator, styled destructive.

export type RowAction = { key: string; label: string; onSelect: () => void; destructive?: boolean; disabled?: boolean };

export function RowActionsMenu({ label, actions, disabled }: { label: string; actions: RowAction[]; disabled?: boolean }) {
  const normal = actions.filter((action) => !action.destructive);
  const destructive = actions.filter((action) => action.destructive);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={label} disabled={disabled}>
          <MoreHorizontal className="size-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {normal.map((action) => (
          <DropdownMenuItem key={action.key} disabled={action.disabled} onSelect={action.onSelect}>{action.label}</DropdownMenuItem>
        ))}
        {normal.length && destructive.length ? <DropdownMenuSeparator /> : null}
        {destructive.map((action) => (
          <DropdownMenuItem key={action.key} variant="destructive" disabled={action.disabled} onSelect={action.onSelect}>{action.label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
