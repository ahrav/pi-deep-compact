// The ways to compact that the eval compares. Each arm is a real pi session with its own agent directory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("..", import.meta.url));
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
    "v0.3": { extensions: () => [before(out)], config: {}, about: `version 0.3, commit ${BEFORE}` },
    now: deep({}, { about: "this version with its defaults" }),
    medium: deep({ effort: "medium" }, { about: "the defaults with effort medium" }),
    ...(cheap && { cheap: deep({ model: cheap }, { about: `the defaults with ${cheap} as the writer` }) }),
    ledger: deep({ ledger: true }, { about: "the ledger" }),
    "aging-60k": deep({ ledger: true, aging: true, maxChars: 60_000 }, { about: "ledger and aging in 60,000 characters" }),
    "aging-90k": deep({ ledger: true, aging: true, maxChars: 90_000 }, { about: "ledger and aging in 90,000 characters" }),
    "lookup-50k": deep({ ledger: true, aging: true, lookup: true, maxChars: 50_000 }, { about: "ledger, aging and lookup in 50,000 characters" }),
    ahead: deep({ ahead: true }, { turns: true, about: "the defaults with notes ahead of time" }),
    ...(tuck && { "pi-tuck": { extensions: [resolve(tuck)], about: "pi-tuck, no model" } }),
    ...(eidnara && { eidnara: { extensions: [resolve(eidnara)], turns: true, apart: true, about: "eidnara's folding" } }),
  };
}

/** Version 0.3 out of git, beside this repository's packages. */
function before(out) {
  const dir = join(resolve(out), "v0.3");
  if (!existsSync(join(dir, "extensions"))) {
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["-C", REPO, "archive", BEFORE, "extensions", "package.json"], { maxBuffer: 1e8 }) });
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
  }
  return join(dir, "extensions/deep-compact/index.ts");
}

/** What each change has to improve, and what it has to keep within three points. */
export const CHECKS = [
  { arm: "now", base: "v0.3", better: ["context", "dollars"], keep: ["correct"] },
  { arm: "medium", base: "now", better: ["wait", "dollars"], keep: ["correct"] },
  { arm: "cheap", base: "now", better: ["wait", "dollars"], keep: ["correct"] },
  { arm: "ledger", base: "now", better: ["rules", "open"], keep: ["correct"] },
  { arm: "aging-90k", base: "ledger", better: ["laterDollars"], keep: ["reasons"] },
  { arm: "aging-60k", base: "ledger", better: ["laterDollars"], keep: ["reasons"] },
  { arm: "lookup-50k", base: "now", better: ["context"], keep: ["correctWithTools"] },
  { arm: "ahead", base: "now", better: ["wait", "inputDollars"], keep: ["correct"] },
];
