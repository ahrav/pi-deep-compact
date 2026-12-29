import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-ai";

const EFFORTS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

export interface Config {
  /** Model that writes the summary. The session's model writes it when this is absent. */
  model?: { provider: string; id: string };
  effort: ThinkingLevel;
  /** Characters of the whole summary. */
  maxChars: number;
  /** Seconds that one compaction may take. */
  timeLimit: number;
  /** A request that a content filter or a cyber policy alone stopped may go out again. */
  resendStopped: boolean;
  /** Rules, decisions and open items stand in a ledger whose lines no later summary rewrites. */
  ledger: boolean;
  /** Old notes give way to shorter versions that were written with them, in the place of a request that shortens. */
  aging: boolean;
  /** Notes are written while the agent works, from the session's cache, and the summary goes in at the end of a turn. */
  ahead: boolean;
  /** The agent gets a tool that opens the notes and messages that a summary leaves out. */
  lookup: boolean;
}

/** The switches of the config. Each is off unless the file says `true`. */
const SWITCHES = ["resendStopped", "ledger", "aging", "ahead", "lookup"] as const;

export const DEFAULT_CONFIG: Config = { effort: "high", maxChars: 150_000, timeLimit: 240, resendStopped: false, ledger: false, aging: false, ahead: false, lookup: false };

/** Parses the text of deep-compact.json. Throws an error that names the wrong field. */
export function parseConfig(text: string): Config {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a JSON object");
  const { model, effort, maxChars, timeLimit, ...rest } = value as Record<string, unknown>;
  const unknown = Object.keys(rest).find((name) => !SWITCHES.some((known) => known === name));
  if (unknown !== undefined) throw new Error(`unknown field "${unknown}"`);
  const config: Config = { ...DEFAULT_CONFIG };
  if (effort !== undefined) {
    const level = EFFORTS.find((known) => known === effort);
    if (!level) throw new Error(`"effort" must be one of ${EFFORTS.join(", ")}`);
    config.effort = level;
  }
  const number = (name: "maxChars" | "timeLimit", given: unknown, least: number) => {
    if (given === undefined) return;
    if (typeof given !== "number" || !Number.isInteger(given) || given < least) throw new Error(`"${name}" must be a whole number of at least ${least}`);
    config[name] = given;
  };
  number("maxChars", maxChars, 4_000);
  number("timeLimit", timeLimit, 20);
  for (const name of SWITCHES) {
    const given = rest[name] ?? false;
    if (typeof given !== "boolean" || rest[name] === null) throw new Error(`"${name}" must be true or false`);
    config[name] = given;
  }
  if (model !== undefined) {
    // A model id can hold slashes, so the provider ends at the first one.
    const match = typeof model === "string" ? /^([^/]+)\/(.+)$/.exec(model) : null;
    if (!match?.[1] || !match[2]) throw new Error(`"model" must be "provider/model-id"`);
    config.model = { provider: match[1], id: match[2] };
  }
  return config;
}

export function readConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_CONFIG;
    throw error;
  }
  return parseConfig(text);
}

/** True where the file lets a stopped request go out again. A file that does not read says no. */
export function resends(path: string): boolean {
  try {
    return readConfig(path).resendStopped;
  } catch {
    return false;
  }
}
