type TypeChoice = { id: string; isActive?: boolean };

/**
 * The opportunity, activity or case types that can still be picked. A closed (inactive) type isn't offered
 * for anything new; `inUse` is the type a record or setting already has, which stays in its own list.
 */
export function pickableTypes<T extends TypeChoice>(types: readonly T[], inUse?: string | null): T[] {
  return types.filter((type) => type.isActive !== false || (!!inUse && type.id === inUse));
}
