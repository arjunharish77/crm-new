"use client";

import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { Monitor, Moon, Sun } from "lucide-react";
import { segmentedItemClass, segmentedListClass } from "@/components/ui/segmented";

const OPTIONS = [
    { value: "light", label: "Light", icon: Sun },
    { value: "dark", label: "Dark", icon: Moon },
    { value: "system", label: "System", icon: Monitor },
] as const;

export function ModeToggle() {
    const { theme, setTheme } = useTheme();
    const [mounted, setMounted] = useState(false);

    useEffect(() => setMounted(true), []);

    return (
        <div role="group" aria-label="Light or dark" className={segmentedListClass}>
            {OPTIONS.map((option) => {
                const isActive = mounted && theme === option.value;
                return (
                    <button
                        key={option.value}
                        type="button"
                        aria-pressed={isActive}
                        onClick={() => setTheme(option.value)}
                        className={segmentedItemClass(isActive)}
                    >
                        <option.icon aria-hidden />
                        {option.label}
                    </button>
                );
            })}
        </div>
    );
}
