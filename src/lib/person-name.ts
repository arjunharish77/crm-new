export const NO_NAME = "No name";

type Named = { id?: unknown; name?: string | null; email?: string | null };

/**
 * A person's name beside a record, in a report or in a file. Somebody whose name is empty reads "No name",
 * never their email address (27 Dec 2026). `missing` is the word when there is no such person.
 * Lists to pick a person from may show the email as well: two people without a name must be told apart there.
 */
export function personName<T>(person: Named | null | undefined, missing: T): string | T {
  return person?.name?.trim() || (person?.id || person?.email ? NO_NAME : missing);
}
