"use client";

import { useEffect, useRef } from "react";

/**
 * The value as it is on the screen now, for code that runs after a wait. A save that finishes after the
 * person chose something else must reload that choice, not the one it started from.
 */
export function useLatest<T>(value: T) {
    const latest = useRef(value);
    useEffect(() => { latest.current = value; });
    return latest;
}
