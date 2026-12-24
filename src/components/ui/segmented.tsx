"use client"

import * as React from "react"

import { arrowTarget } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"

/**
 * The one segmented switch of the app (second UI review, K4): a small boxed control for a choice
 * between two to five views of the same thing (List / Calendar, Board / List, Design / Preview,
 * Light / Dark / System, table density). It is not a tab row: tabs are underlined text on a line
 * (`tabs.tsx`), this is a box as high as a button (32 px on a desktop, 40 px below 768 px) whose
 * current choice is filled.
 *
 * Use `Segmented` where you can. A place that keeps its own buttons (toggle buttons with
 * `aria-pressed`, say) takes the same look from `segmentedListClass` and `segmentedItemClass`.
 */
export const segmentedListClass = "inline-flex h-8 max-md:h-10 max-w-full shrink-0 items-stretch gap-0.5 rounded-md border border-border-strong bg-card p-0.5"

export function segmentedItemClass(selected: boolean, options?: { iconOnly?: boolean }) {
    return cn(
        "inline-flex min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[5px] text-sm font-medium transition-colors duration-150",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:shrink-0",
        options?.iconOnly ? "aspect-square px-0" : "px-2.5",
        // A see-through fill, so the current choice shows on a card and on the page background, light and dark.
        selected ? "bg-foreground/10 text-foreground" : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
    )
}

// Arrow keys for a row of radio buttons: moves the choice and the focus with it.
export function moveRadio(event: React.KeyboardEvent<HTMLButtonElement>, index: number, count: number, choose: (index: number) => void) {
    const target = arrowTarget(event.key, index, count)
    if (target === null) return
    event.preventDefault()
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[target]?.focus()
    choose(target)
}

export type SegmentedOption<T extends string = string> = {
    value: T
    label: React.ReactNode
    icon?: React.ReactNode
    /** For a choice shown as an icon only: its name for screen readers and the hover text. */
    ariaLabel?: string
    disabled?: boolean
}

export function Segmented<T extends string>({ options, value, onChange, label, className }: {
    options: readonly SegmentedOption<T>[]
    value: T
    onChange: (value: T) => void
    label: string
    className?: string
}) {
    const noneSelected = !options.some((item) => item.value === value)
    return (
        <div role="radiogroup" aria-label={label} className={cn(segmentedListClass, className)}>
            {options.map((option, index) => {
                const selected = option.value === value
                return (
                    <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={option.ariaLabel}
                        title={option.ariaLabel}
                        disabled={option.disabled}
                        tabIndex={selected || (noneSelected && index === 0) ? 0 : -1}
                        onClick={() => onChange(option.value)}
                        onKeyDown={(event) => moveRadio(event, index, options.length, (next) => onChange(options[next].value))}
                        className={segmentedItemClass(selected, { iconOnly: option.ariaLabel !== undefined && !option.label })}
                    >
                        {option.icon}
                        {option.label}
                    </button>
                )
            })}
        </div>
    )
}
