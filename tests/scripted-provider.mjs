// A pi extension that registers the provider `scripted`. It answers each summary request with a numbered summary and
// appends the request to SCRIPTED_LOG. A request whose prompt holds SCRIPTED_FAIL ends with an error.
import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } };

/** The headings that a request to shorten asks for, or those of a whole summary. */
function sections(prompt) {
  const asked = /with exactly these headings, in this order:\n((?:## .+\n)+)\nOther writers write/.exec(prompt);
  return asked ? asked[1].trim().split("\n") : ["## Goal", "## Progress"];
}

export default function (pi) {
  let count = 0;
  pi.registerProvider("scripted", {
    name: "scripted", apiKey: "scripted", baseUrl: "http://127.0.0.1:9", api: "scripted",
    models: [{ id: "m", name: "m", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 8_000 }],
    streamSimple(model, context, options) {
      const prompt = context.messages.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : m.content.map((b) => b.text ?? "").join(""))).join("\n");
      appendFileSync(process.env.SCRIPTED_LOG, `${JSON.stringify({ prompt, reasoning: options?.reasoning })}\n`);
      const fail = process.env.SCRIPTED_FAIL && prompt.includes(process.env.SCRIPTED_FAIL);
      const message = { role: "assistant", content: [{ type: "text", text: `${sections(prompt).join("\n- SUMMARY\n\n")}\n- SUMMARY ${++count}` }], api: "scripted", provider: "scripted", model: model.id, usage, stopReason: fail ? "error" : "stop", timestamp: Date.now(), ...(fail ? { errorMessage: process.env.SCRIPTED_ERROR || "ValidationException: scripted refusal" } : {}) };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push(fail ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message }); stream.end(); });
      return stream;
    },
  });
}
