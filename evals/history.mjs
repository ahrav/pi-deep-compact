// Reads a pi session as one list of messages, whatever compactions it had, and cuts it into stretches of about equal size.
import { readFileSync } from "node:fs";
import { convertToLlm, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";

/** Characters for each token, as measured on coding sessions. Pi's own estimate is 4, which counts too few. */
export const CHARS_PER_TOKEN = 2.5;
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export const flat = (text) => text.replace(/\s+/g, " ").trim().toLowerCase();
export const textOf = (content) => (typeof content === "string" ? content : content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : "")).join(""));

/** Full text of messages with their numbers: no truncation and no thinking. */
export function render(messages, first = 1) {
  return messages.map((message, i) => {
    const n = first + i;
    return convertToLlm([message]).flatMap((m) => {
      if (m.role === "user") return [`[#${n} User]: ${textOf(m.content)}`];
      if (m.role === "toolResult") return [`[#${n} Tool result]: ${textOf(m.content)}`];
      if (m.role !== "assistant") return [];
      const calls = m.content.filter((b) => b.type === "toolCall").map((b) => `${b.name}(${JSON.stringify(b.arguments)})`);
      const said = textOf(m.content.filter((b) => b.type === "text"));
      return [...(said ? [`[#${n} Assistant]: ${said}`] : []), ...(calls.length ? [`[#${n} Assistant tool calls]: ${calls.join("; ")}`] : [])];
    }).join("\n\n");
  }).filter(Boolean).join("\n\n");
}
/** The JSON in a model's answer, which can have words around it. */
export function jsonIn(said) {
  try {
    return JSON.parse(said.slice(said.search(/[[{]/), Math.max(said.lastIndexOf("}"), said.lastIndexOf("]")) + 1));
  } catch (error) {
    throw new Error(`the answer holds no JSON that reads (${error.message}): ${said.slice(0, 200)}`);
  }
}
export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} does not read: ${error.message}`);
  }
}

const sizes = new WeakMap();
export function tokensOf(messages) {
  let chars = 0;
  for (const message of messages) {
    if (!sizes.has(message)) sizes.set(message, render([message]).length);
    chars += sizes.get(message);
  }
  return Math.round(chars / CHARS_PER_TOKEN);
}

/**
 * The messages of the session's last branch, up to MOST tokens and the ones behind that. Images become a word, and thinking
 * goes, since the model that reads the replay can be another one. Usage goes too: it counts a context that the replay lacks.
 */
export function loadHistory(file, most) {
  const entries = readFileSync(file, "utf8").split("\n").flatMap((line) => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } }).filter((e) => e.type !== "session" && e.id);
  const byId = new Map(entries.map((e) => [e.id, e])), path = [];
  for (let e = entries.at(-1); e; e = byId.get(e.parentId)) path.push(e);
  const called = new Set(), messages = [];
  for (const entry of path.reverse()) {
    if (entry.type !== "message" && entry.type !== "custom_message") continue;
    for (const message of sessionEntryToContextMessages(entry)) {
      if (!["user", "assistant", "toolResult", "custom", "bashExecution"].includes(message.role)) continue;
      if (message.role === "toolResult" && !called.has(message.toolCallId)) continue;
      const clean = { ...message };
      if (Array.isArray(message.content)) clean.content = message.content.filter((b) => b.type !== "thinking" && !(b.type === "text" && !b.text)).map((b) => (b.type === "image" ? { type: "text", text: "[image]" } : b));
      if (message.role === "assistant") {
        if (["error", "aborted"].includes(message.stopReason) || clean.content.length === 0) continue;
        clean.usage = NO_USAGE;
        for (const block of clean.content) if (block.type === "toolCall") called.add(block.id);
      }
      messages.push(clean);
    }
  }
  let total = 0, end = 0;
  while (end < messages.length && (total += tokensOf([messages[end]])) <= most) end++;
  while (end > 0 && messages[end]?.role === "toolResult") end--;
  return { history: messages.slice(0, end), future: messages.slice(end) };
}

/** Cuts messages into COUNT stretches of about equal size. A tool result stays with its call. */
export function split(messages, count) {
  const total = tokensOf(messages), parts = [];
  let part = [], seen = 0;
  for (const [i, message] of messages.entries()) {
    part.push(message);
    seen += tokensOf([message]);
    if (parts.length < count - 1 && messages[i + 1] && messages[i + 1].role !== "toolResult" && seen >= (total * (parts.length + 1)) / count) { parts.push(part); part = []; }
  }
  return part.length > 0 ? [...parts, part] : parts;
}
