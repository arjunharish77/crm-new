// Boxes with nothing in them aren't shown (UI review 23 Dec 2026, P11); the section says so in one line.
export function emptyBoxesText(empty: string[]): string | null {
    if (!empty.length) return null;
    const list = empty.length === 1 ? empty[0] : `${empty.slice(0, -1).join(", ")} or ${empty[empty.length - 1]}`;
    return `No ${list}.`;
}
