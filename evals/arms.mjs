// The ways to compact that the eval compares. Each arm is a real pi session with its own agent directory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("..", import.meta.url));
/** The repository with the history. A copy of these files outside of it names it here, so that a run is not touched by later edits. */
const GIT = process.env.DEEP_COMPACT_GIT || REPO;
/** The last commit of version 0.3. */
const BEFORE = "c7321b9";
const NOW = join(REPO, "extensions/deep-compact/index.ts");

/**
 * All arms by name. `config` is the deep-compact.json of the arm. An arm with `turns` gets turns of the agent on the way to
 * each compaction, since it works beside the agent. One that is `apart` keeps a store outside of the agent directory, and
 * gets a new one here.
 */
export function armsOf({ cheap, "pi-tuck": tuck, eidnara, out }) {
  const deep = (config, more = {}) => ({ extensions: [NOW], config, ...more });
  return {
    full: { full: true, extensions: [], about: "the whole history, no compaction" },
    recent: { extensions: [join(REPO, "evals/recent.mjs")], about: "the kept messages with an empty summary" },
    pi: { extensions: [], about: "pi's own summary" },
    "v0.3": { extensions: () => [codeAt(out, BEFORE)], config: {}, about: `version 0.3, commit ${BEFORE}` },
    now: deep({}, { about: "this version with its defaults" }),
    medium: deep({ effort: "medium" }, { about: "the defaults with effort medium" }),
    ...(cheap && { cheap: deep({ model: cheap }, { about: `the defaults with ${cheap} as the writer` }) }),
    ahead: deep({ ahead: true }, { turns: true, about: "the defaults with notes ahead of time" }),
    ...(tuck && { "pi-tuck": { extensions: [resolve(tuck)], about: "pi-tuck, no model" } }),
    ...(eidnara && { eidnara: { extensions: [resolve(eidnara)], turns: true, apart: true, about: "eidnara's folding" } }),
  };
}

/**
 * The arm of a name like `@REF` or `@REF:ahead`: the extension as that commit has it, with the switches behind the colon on. So each
 * candidate is a commit, and one run compares any of them.
 */
export function commitArm(name, out) {
  const [, ref, switches] = /^@([\w./-]+?)(?::([\w+]+))?$/.exec(name) ?? [];
  if (!ref) return undefined;
  const commit = execFileSync("git", ["-C", GIT, "rev-parse", "--short", `${ref}^{commit}`], { encoding: "utf8" }).trim();
  const on = switches ? switches.split("+") : [];
  return { extensions: () => [codeAt(out, commit)], config: Object.fromEntries(on.map((each) => [each, true])), about: `commit ${commit}${on.length ? ` with ${on.join(", ")}` : ""}`, ...(on.includes("ahead") && { turns: true }) };
}

/** The extension as a commit has it, out of git and beside this repository's packages. */
function codeAt(out, commit) {
  const dir = join(resolve(out), "code", commit);
  if (!existsSync(join(dir, "node_modules"))) {
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["-C", GIT, "archive", commit, "extensions", "package.json"], { maxBuffer: 1e8 }) });
    symlinkSync(realpathSync(join(REPO, "node_modules")), join(dir, "node_modules"));
  }
  return join(dir, "extensions/deep-compact/index.ts");
}

/** What each change has to improve, and what it has to keep within three points. */
export const CHECKS = [
  { arm: "now", base: "v0.3", better: ["context", "dollars"], keep: ["correct"] },
  { arm: "medium", base: "now", better: ["wait", "dollars"], keep: ["correct"] },
  { arm: "cheap", base: "now", better: ["wait", "dollars"], keep: ["correct"] },
  { arm: "ahead", base: "now", better: ["wait", "inputDollars"], keep: ["correct"] },
];
