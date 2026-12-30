import type { NodeStyle, StyleValues } from "@/lib/portals/style";

// A block's look on three screens. The laptop's look counts everywhere; a tablet changes some of it, and a phone
// changes some of that. These functions say what counts on a screen and where it comes from.

export type Screen = "base" | "tablet" | "phone";
export const SCREENS: Array<{ key: Screen; label: string; width: number }> = [{ key: "base", label: "Laptop", width: 1280 }, { key: "tablet", label: "Tablet", width: 768 }, { key: "phone", label: "Phone", width: 390 }];
const ORDER: Screen[] = ["base", "tablet", "phone"];
export type StyleKey = keyof StyleValues;
export type Side = "top" | "right" | "bottom" | "left";

export type Counting<T> = { value: T | undefined; /** The screen it was set on; null: nowhere. */ from: Screen | null; own: boolean };
export function lookOf<K extends StyleKey>(style: NodeStyle | undefined, screen: Screen, key: K): Counting<StyleValues[K]> {
    for (let at = ORDER.indexOf(screen); at >= 0; at -= 1) {
        const value = style?.[ORDER[at]]?.[key];
        if (value !== undefined) return { value, from: ORDER[at], own: ORDER[at] === screen };
    }
    return { value: undefined, from: null, own: false };
}
/** The four sides count one by one: a phone can change only the space at the top. */
export function sideOf(style: NodeStyle | undefined, screen: Screen, key: "padding" | "margin", side: Side): Counting<number> {
    for (let at = ORDER.indexOf(screen); at >= 0; at -= 1) {
        const value = style?.[ORDER[at]]?.[key]?.[side];
        if (value !== undefined) return { value, from: ORDER[at], own: ORDER[at] === screen };
    }
    return { value: undefined, from: null, own: false };
}

const without = <T extends object>(value: T): T | undefined => Object.values(value).some((part) => part !== undefined) ? Object.fromEntries(Object.entries(value).filter(([, part]) => part !== undefined)) as T : undefined;
const tidy = (style: NodeStyle): NodeStyle | undefined => without(style);

export function setLook<K extends StyleKey>(style: NodeStyle | undefined, screen: Screen, key: K, value: StyleValues[K] | undefined): NodeStyle | undefined {
    return tidy({ ...style, [screen]: without({ ...style?.[screen], [key]: value }) });
}
export function setSide(style: NodeStyle | undefined, screen: Screen, key: "padding" | "margin", sides: Side[], value: number | undefined): NodeStyle | undefined {
    const box = without({ ...style?.[screen]?.[key], ...Object.fromEntries(sides.map((side) => [side, value])) });
    return setLook(style, screen, key, box as StyleValues[typeof key]);
}
export function setWhole<K extends "hover" | "animation" | "dark">(style: NodeStyle | undefined, key: K, value: NodeStyle[K] | undefined): NodeStyle | undefined {
    return tidy({ ...style, [key]: value && typeof value === "object" ? without(value) : value });
}
/** Everything set on this screen goes; it follows the larger one again. */
export const clearScreen = (style: NodeStyle | undefined, screen: Screen): NodeStyle | undefined => tidy({ ...style, [screen]: undefined });
export const screensWithOwnLook = (style: NodeStyle | undefined): Screen[] => ORDER.filter((screen) => Object.keys(style?.[screen] ?? {}).length > 0);
export const isHiddenOn = (style: NodeStyle | undefined, screen: Screen) => !!lookOf(style, screen, "hidden").value;

/** The groups of the look panel that make sense for a kind of block. */
export type LookGroup = "spacing" | "size" | "arrange" | "cell" | "background" | "border" | "words" | "picture";
const HOLDS = new Set(["section", "columns", "grid", "row", "box", "panel", "popup"]);
export function lookGroups(type: string): LookGroup[] {
    const groups: LookGroup[] = ["spacing", "size"];
    if (HOLDS.has(type)) groups.push("arrange");
    if (type !== "section" && type !== "panel" && type !== "popup") groups.push("cell");
    if (type === "image") groups.push("picture");
    if (type !== "spacer" && type !== "divider" && type !== "image") groups.push("words");
    groups.push("background", "border");
    return groups;
}
