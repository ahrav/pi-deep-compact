// Shared builders for messages and a scripted model that records each request it gets.
import { after, before } from "node:test";
import { serializeConversation, convertToLlm } from "@earendil-works/pi-coding-agent";

// The time limit of a compaction and AbortSignal.timeout leave their timers unreferenced. In pi a terminal or a socket holds
// the process open. Here one timer does, else Node 22 ends the process and cancels each test that waits for such a limit.
let awake;
before(() => { awake = setInterval(() => {}, 1_000); });
after(() => clearInterval(awake));

// The extension reads this setting when it loads, so a test file imports this module ahead of it.
delete process.env.PI_STOPS_STAY;

export const usage = (n = 1) => ({ input: n, output: n, cacheRead: 0, cacheWrite: 0, totalTokens: 2 * n, cost: { input: n, output: n, cacheRead: 0, cacheWrite: 0, total: 2 * n } });
export const user = (text) => ({ role: "user", content: text, timestamp: 1 });
export const assistant = (text, calls = []) => ({
  role: "assistant", api: "x", provider: "x", model: "x", usage: usage(), stopReason: "stop", timestamp: 1,
  content: [...(text ? [{ type: "text", text }] : []), ...calls.map((id) => ({ type: "toolCall", id, name: "bash", arguments: { command: id } }))],
});
export const result = (text, id = "c") => ({ role: "toolResult", toolCallId: id, toolName: "bash", isError: false, timestamp: 1, content: [{ type: "text", text }] });
export const serialize = (messages) => serializeConversation(convertToLlm(messages));
export const files = (read = [], edited = []) => ({ read: new Set(read), written: new Set(), edited: new Set(edited) });
export const preparation = (messages, more = {}) => ({
  firstKeptEntryId: "kept", messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 123,
  previousSummary: undefined, fileOps: files(), settings: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 }, ...more,
});
export const MODEL = { id: "m", name: "m", provider: "p", api: "x", reasoning: true, input: ["text"], contextWindow: 1_000_000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

/** The text that a request asks about: its user messages, behind the texts to shorten where the system prompt holds them. */
export function promptOf({ messages }) {
  const words = (role) => messages.filter((m) => m.role === role).map((m) => (typeof m.content === "string" ? m.content : m.content.map((b) => b.text).join(""))).join("");
  const texts = words("system").split(/(?=<checkpoint>)/)[1];
  return [...(texts ? [texts] : []), words("user")].join("\n\n");
}

/** What pi's Bedrock adapter would send for a request. Nothing leaves the machine: the payload hook ends the request. */
export async function bedrockPayload(context, options = {}, model = {}) {
  const { streamSimple } = await import("@earendil-works/pi-ai/api/bedrock-converse-stream");
  let payload;
  const opus = { ...MODEL, id: "global.anthropic.claude-opus-5-6", name: "Claude Opus 5.6", api: "bedrock-converse-stream", provider: "amazon-bedrock", baseUrl: "http://127.0.0.1:9", maxTokens: 128_000, ...model };
  await streamSimple(opus, context, { ...options, onPayload: (sent) => { payload = sent; throw new Error("not sent"); } }).result();
  return payload;
}

/** A stream function that answers request n with `answers[n]` or `answers(n, prompt, signal)`: a string or a partial assistant message. */
export function scriptedStream(answers) {
  const requests = [];
  const stream = async (model, context, options) => {
    const index = requests.length;
    const prompt = promptOf(context);
    requests.push({ model, context, options, prompt });
    const answer = typeof answers === "function" ? await answers(index, prompt, options.signal) : answers[index];
    const base = { role: "assistant", content: [{ type: "text", text: typeof answer === "string" ? answer : "" }], api: "x", provider: "p", model: "m", usage: usage(index + 1), stopReason: "stop", timestamp: 1 };
    return { result: async () => (typeof answer === "string" ? base : { ...base, ...answer }) };
  };
  return { stream, requests };
}
