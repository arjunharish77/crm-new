import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Docker's own rules for .dockerignore (moby/patternmatcher), because Docker isn't installed everywhere the tests
// run: a pattern counts from the folder of the build, `*` stays inside one folder, `**` crosses folders, a path is
// also matched through its parent folders, `!` takes a path back in, and the last pattern that matches decides.
type Rule = { pattern: string; takesBack: boolean; regexp: RegExp };

function toRegExp(pattern: string) {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") i++;
      out += i + 1 >= pattern.length ? ".*" : "(?:.*/)?";
    } else if (char === "*") out += "[^/]*";
    else if (char === "?") out += "[^/]";
    else out += char.replace(/[.+^${}()|[\]\\]/, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

export function parseDockerignore(text: string): Rule[] {
  return text.split("\n").filter((line) => !line.startsWith("#")).map((line) => line.trim()).filter(Boolean).map((line) => {
    const takesBack = line.startsWith("!");
    const pattern = (takesBack ? line.slice(1).trim() : line).replace(/^\.?\//, "").replace(/\/$/, "");
    return { pattern, takesBack, regexp: toRegExp(pattern) };
  });
}

function lastMatch(rules: Rule[], path: string) {
  const parts = path.split("/");
  const paths = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  let last = -1;
  rules.forEach((rule, index) => { if (paths.some((candidate) => rule.regexp.test(candidate))) last = index; });
  return last;
}

export function isIgnored(rules: Rule[], path: string) {
  const last = lastMatch(rules, path);
  return last >= 0 && !rules[last].takesBack;
}

/** Every file under `root` that `docker build` would be given. */
export function filesInContext(root: string, rules: Rule[], folder = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    const last = lastMatch(rules, path);
    const ignored = last >= 0 && !rules[last].takesBack;
    // An ignored folder can be skipped unless a later `!` might take something in it back.
    if (entry.isDirectory()) {
      if (!ignored || rules.slice(last + 1).some((rule) => rule.takesBack)) out.push(...filesInContext(root, rules, path));
    } else if (!ignored) out.push(path);
  }
  return out;
}

/** The paths a Dockerfile copies out of the checkout, directly or through the stage that got `COPY . .`. */
export function copiedPaths(dockerfile: string) {
  const out: string[] = [];
  for (const line of readFileSync(dockerfile, "utf8").split("\n")) {
    if (!/^COPY\s/.test(line)) continue;
    const words = line.trim().split(/\s+/).slice(1);
    for (const source of words.filter((word) => !word.startsWith("--")).slice(0, -1)) {
      const path = source.replace(/^\/(app|repo)\//, "").replace(/^\.\//, "");
      // Made during the build, not copied from the checkout.
      if (path !== "." && !/(^|\/)(node_modules|\.next)(\/|$)/.test(path)) out.push(path);
    }
  }
  return out;
}
