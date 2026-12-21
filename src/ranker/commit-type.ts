const CONVENTIONAL = /^(\w+)(?:\([^)]*\))?!?:\s/;

/** Conventional Commit type of a message ("fix", "refactor", ...), lowercased, or undefined. */
export function conventionalType(message: string): string | undefined {
  const m = CONVENTIONAL.exec(message.trimStart());
  return m ? m[1]!.toLowerCase() : undefined;
}

/** Types whose commits are not supposed to change behaviour: where unintended regressions live. */
export const UNINTENDED_PRONE = new Set(["refactor", "perf", "chore", "deps", "build"]);

/** Types that announce a behaviour change. */
export const CHANGE_TYPES = new Set(["fix", "feat", "revert"]);
