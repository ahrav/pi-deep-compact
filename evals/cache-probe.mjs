// Says whether a provider serves a request for notes from the agent's cache.
//   node evals/cache-probe.mjs [--model P/M] [--tokens 20000] [--effort medium] [--dry-run]
// The first call stands for a turn of the agent. The second one repeats it and asks for notes behind it, as the setting
// `ahead` does. It calls a real model twice. With --dry-run it calls none and prints what it would send.
import { parseArgs } from "node:util";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { extendsPayload } from "../extensions/deep-compact/ahead.ts";

const { values: args } = parseArgs({ options: { model: { type: "string", default: "amazon-bedrock/global.anthropic.claude-opus-5-6" }, tokens: { type: "string", default: "20000" }, effort: { type: "string", default: "medium" }, "dry-run": { type: "boolean", default: false } } });
const at = args.model.indexOf("/");
const runtime = await ModelRuntime.create();
const model = runtime.getModel(args.model.slice(0, at), args.model.slice(at + 1));
if (!model) { console.error(`no model ${args.model}`); process.exit(2); }

// A text of its own for each run, so that no earlier run has left it in the cache.
const run = `probe ${Date.now()}`;
const filler = Array.from({ length: Math.ceil((Number(args.tokens) * 4) / 60) }, (_, i) => `${run}: line ${i} of a file that the agent has read before now.`).join("\n");
const tools = [{ name: "bash", description: "Runs a shell command.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }];
const now = Date.now();
const turn = [
  { role: "system", content: "You are a coding agent. Answer in one short sentence.", toolsAdded: tools, timestamp: now },
  { role: "user", content: [{ type: "text", text: `${filler}\n\nSay that you have read this.` }], timestamp: now },
];
let agent;
async function call(name, messages, onPayload) {
  const answer = await runtime.streamSimple(model, { messages }, { reasoning: args.effort, sessionId: `deep-compact-${now}`, disableContinuation: true, onPayload: (payload) => { onPayload(payload); if (args["dry-run"]) throw new Error("dry run"); } }).result();
  if (args["dry-run"]) return { answer };
  if (answer.stopReason !== "stop") { console.error(`${name}: ${answer.stopReason} ${answer.errorMessage ?? ""}`); process.exit(1); }
  const { input, cacheRead, cacheWrite, output, cost } = answer.usage;
  console.log(`${name.padEnd(8)} fresh ${input}  written to the cache ${cacheWrite}  read from it ${cacheRead}  output ${output}  $${cost.total.toFixed(4)}`);
  return { answer, input, cacheRead, cacheWrite };
}
const first = await call("agent", turn, (payload) => { agent = payload; });
const said = args["dry-run"] ? { role: "assistant", content: [{ type: "text", text: "I have read this." }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: now, usage: first.answer.usage } : first.answer;
let extended = false;
const second = await call("notes", [...turn, said, { role: "user", content: [{ type: "text", text: "Write one line of notes on the text above. Call no tool." }], timestamp: now }], (payload) => { extended = extendsPayload(payload, agent); });
console.log(`The second payload ${extended ? "begins with all of" : "DIFFERS FROM"} the first one.`);
if (!args["dry-run"]) {
  const share = second.cacheRead / Math.max(1, second.cacheRead + second.cacheWrite + second.input);
  console.log(share > 0.8 ? `The cache served ${(share * 100).toFixed(0)}% of the request. \`ahead\` pays off here.` : `The cache served ${(share * 100).toFixed(0)}% of the request. Leave \`ahead\` off for this model.`);
  process.exit(share > 0.8 ? 0 : 1);
}
