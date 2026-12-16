"use client";

import * as React from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

// UI audit 2026-12-16 (X-01 / CA-11): the shared `ui/select` for the Communications forms, in place of
// native <select>s with a hand-written class. Radix Select can't hold an empty-string value, so the
// "nothing chosen" choice (`emptyLabel`) travels as a private sentinel and comes back to the caller as "".
// Props a FormField clones onto its child (id, aria-*) land on the trigger, so labels still point at it.

export type OptionSelectOption = { value: string; label: React.ReactNode; disabled?: boolean };

const EMPTY = "__option_select_empty__";

export function OptionSelect({
  id,
  value,
  onValueChange,
  options,
  emptyLabel,
  placeholder,
  disabled,
  className,
  size,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  "aria-required": ariaRequired,
}: {
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
  options: readonly OptionSelectOption[];
  /** A first choice that means "none"; picking it calls onValueChange(""). */
  emptyLabel?: React.ReactNode;
  /** Shown when nothing is chosen and there is no emptyLabel. */
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  size?: "sm" | "default";
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  "aria-required"?: boolean;
}) {
  const hasEmpty = emptyLabel !== undefined && emptyLabel !== null;
  const current = value === "" ? (hasEmpty ? EMPTY : undefined) : value;
  return (
    <Select value={current ?? ""} onValueChange={(next) => onValueChange(next === EMPTY ? "" : next)} disabled={disabled}>
      <SelectTrigger
        id={id}
        size={size}
        className={cn("w-full", className)}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        aria-required={ariaRequired}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {hasEmpty ? <SelectItem value={EMPTY}>{emptyLabel}</SelectItem> : null}
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
