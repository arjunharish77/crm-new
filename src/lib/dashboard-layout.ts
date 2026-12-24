export type GridItem = { i: string; x: number; y: number; w: number; h: number; minW?: number; minH?: number };
export type GridMove = "up" | "down" | "left" | "right" | "wider" | "narrower" | "taller" | "shorter";

const overlap = (a: GridItem, b: GridItem) => a.i !== b.i && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const sameColumns = (a: GridItem, b: GridItem) => a.i !== b.i && a.x < b.x + b.w && b.x < a.x + a.w;
const sameRows = (a: GridItem, b: GridItem) => a.i !== b.i && a.y < b.y + b.h && b.y < a.y + a.h;

// Every widget as high up as it goes, in reading order (what the grid itself does after a drag). `first`
// keeps its place when it shares one with another widget.
function settle(items: GridItem[], first: string): GridItem[] {
  const placed: GridItem[] = [];
  for (const item of [...items].sort((a, b) => a.y - b.y || (a.i === first ? -1 : b.i === first ? 1 : a.x - b.x))) {
    const next = { ...item };
    while (next.y > 0 && !placed.some((other) => overlap({ ...next, y: next.y - 1 }, other))) next.y -= 1;
    while (placed.some((other) => overlap(next, other))) next.y += 1;
    placed.push(next);
  }
  return items.map((item) => placed.find((other) => other.i === item.i)!);
}

/** The grid after one step for one widget, or null when that step isn't possible. */
export function moveWidget(items: GridItem[], id: string, move: GridMove, columns: number): GridItem[] | null {
  const current = items.find((item) => item.i === id);
  if (!current) return null;
  const next = { ...current };
  const others = items.filter((item) => item.i !== id).map((item) => ({ ...item }));
  if (move === "up") {
    const above = others.filter((item) => sameColumns(current, item) && item.y < current.y).sort((a, b) => b.y - a.y)[0];
    if (!above) return null;
    next.y = above.y;
  } else if (move === "down") {
    const below = others.filter((item) => sameColumns(current, item) && item.y > current.y).sort((a, b) => a.y - b.y)[0];
    if (!below) return null;
    next.y = below.y + 1;
  } else if (move === "left" || move === "right") {
    const left = move === "left";
    const beside = others.filter((item) => sameRows(current, item) && (left ? item.x + item.w <= current.x : item.x >= current.x + current.w)).sort((a, b) => (left ? b.x - a.x : a.x - b.x))[0];
    const touching = beside && (left ? beside.x + beside.w === current.x : beside.x === current.x + current.w);
    if (touching) { // Next to another widget: the two change places.
      if (left) { next.x = beside.x; beside.x = next.x + next.w; } else { beside.x = current.x; next.x = beside.x + beside.w; }
    } else if (left ? current.x === 0 : current.x + current.w >= columns) return null;
    else next.x += left ? -1 : 1;
  } else if (move === "wider") {
    if (current.w >= columns) return null;
    next.w += 1;
    if (next.x + next.w > columns) next.x -= 1;
  } else if (move === "narrower") {
    if (current.w <= (current.minW ?? 1)) return null;
    next.w -= 1;
  } else if (move === "taller") next.h += 1;
  else {
    if (current.h <= (current.minH ?? 1)) return null;
    next.h -= 1;
  }
  const settled = settle(items.map((item) => (item.i === id ? next : others.find((other) => other.i === item.i)!)), id);
  return settled.some((item, index) => item.x !== items[index].x || item.y !== items[index].y || item.w !== items[index].w || item.h !== items[index].h) ? settled : null;
}
