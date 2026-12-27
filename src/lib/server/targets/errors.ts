/** Something about a target that can't be saved, in the words the person sees. `part` says which part of the form. */
export class TargetError extends Error {
  constructor(message: string, public part: "name" | "definition" | "periods" | "numbers" | "rewards" | "file" | null = null, public status = 400) {
    super(message);
    this.name = "TargetError";
  }
}
