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
}

export const DEFAULT_CONFIG: Config = { effort: "medium", maxChars: 60_000, timeLimit: 180 };

/** Parses the text of deep-compact.json. Throws an error that names the wrong field. */
export function parseConfig(text: string): Config {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a JSON object");
  const { model, effort, maxChars, timeLimit, ...rest } = value as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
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
