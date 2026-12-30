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
  /** The summary is written while the agent works, and the end of a turn puts it in place. */
  ahead: boolean;
}

/** The switches of the config. The file says `true` or `false`, and the defaults below hold where it says nothing. */
const SWITCHES = ["resendStopped", "ahead"] as const;

export const DEFAULT_CONFIG: Config = { effort: "high", maxChars: 150_000, timeLimit: 240, resendStopped: false, ahead: false };
/** The shortest summary that still has room for its sections and its file lists. */
export const LEAST_CHARS = 4_000;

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
  number("maxChars", maxChars, LEAST_CHARS);
  number("timeLimit", timeLimit, 20);
  for (const name of SWITCHES) {
    const given = rest[name] ?? DEFAULT_CONFIG[name];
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
