// A pi extension that registers the provider `scripted`. It answers each summary request with a numbered summary and
// appends the request to SCRIPTED_LOG. A request whose prompt holds SCRIPTED_FAIL ends with an error. With
// SCRIPTED_WRITER it takes notes by rule: it fills the length that it is given. With SCRIPTED_EVAL it also plays the models of
// evals/run.mjs, see `evaluate`. With SCRIPTED_WINDOW its usage follows the size of the request, so that pi compacts by itself.
// The provider refuses a turn of the agent whose last message holds SCRIPTED_REFUSAL as the API of OpenAI can: an event of the
// stream says so, and the words come as the text of an answer that ended well.
// The provider stops a turn of the agent whose last message holds SCRIPTED_STOP. With SCRIPTED_LATE each note that stands
// behind the agent's conversation ends on an ordinary fault, that many milliseconds after its request.
// SCRIPTED_STOP_PAUSE ends the open notes on a fault when pi reports the stop, then delays persistence for that many milliseconds.
import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 };
const textOf = ({ content }) => (typeof content === "string" ? content : content.map((block) => block.text ?? "").join(""));

/** The headings that a request to shorten asks for, or those of a whole summary. */
function sections(prompt) {
  const asked = /with exactly these headings, in this order:\n((?:## .+\n)+)\nOther writers write/.exec(prompt);
  return asked ? asked[1].trim().split("\n") : ["## Goal", "## Progress"];
}

/** Lines of `words` words in all under each heading. */
const fill = (headings, words, line) => headings.map((heading) => `${heading}\n${`- ${line}\n`.repeat(Math.max(1, Math.floor(words / headings.length / (line.split(" ").length + 1))))}`).join("\n").trim();

/** The text of the stretch that a request for notes is about. */
function stretchOf(prompt, all) {
  const edges = /<first-words>\n([\s\S]*?)\n<\/first-words>[\s\S]*?<last-words>\n([\s\S]*?)\n<\/last-words>/.exec(prompt);
  if (!edges) return prompt.slice(0, prompt.indexOf("\n</conversation>"));
  const start = all.indexOf(edges[1]);
  return all.slice(start, all.indexOf(edges[2], start) + edges[2].length);
}

function write(prompt, all) {
  const most = /Write at most (\d+) words in all/.exec(prompt);
  if (most) return fill(sections(prompt), Number(most[1]), "shortened line of an old part");
  const words = Number(/Write no more than (\d+) words in all/.exec(prompt)[1]);
  const said = stretchOf(prompt, all);
  const label = /ROUND (\d+)/.exec(said)?.[1] ?? "?";
  // The notes hold each fact of their stretch once.
  const known = [...said.matchAll(/FACT \w+ \w+ is \w+\./g)].map(([fact]) => `- ${fact}`).join("\n");
  const notes = fill(["## Goal", "## Constraints & Preferences", "## Progress", "## Key Decisions", "## Next Steps", "## Critical Context"], words * 0.8, `full note of round ${label}`);
  return [notes, ...(known ? [known] : [])].join("\n\n");
}

/**
 * Plays the parts of the eval's models by rule. The facts of a session are lines of the form "FACT name is value." in it, and
 * its rules are the lines "SET name: text". An agent knows a fact only where its context holds that line.
 */
function evaluate(last, context, tools, turns) {
  const facts = (text) => [...text.matchAll(/FACT (\w+) (\w+) is (\w+)\./g)];
  if (/^Write \d+ questions\.$/m.test(last)) {
    const [past] = last.split("===== CUTOFF =====");
    return JSON.stringify({ questions: facts(past).map(([quote, category, name, answer]) => ({ category, question: `What is FACT ${category} ${name}?`, answer, obsolete: null, evidence: [{ quote }] })), constraints: [...past.matchAll(/^SET [\w-]+: (.+)$/gm)].map(([quote, text]) => ({ text, evidence: [{ quote }] })) });
  }
  if (last.includes("Check each item against it.")) return JSON.stringify({ verdicts: [...last.matchAll(/"id": "(\w+)"/g)].map(([, id]) => ({ id, valid: true })) });
  if (last.includes("Grade every candidate.")) {
    const { reference, candidates } = JSON.parse(/^\{[\s\S]*?^\}/m.exec(last)[0]);
    return JSON.stringify(Object.fromEntries(Object.entries(candidates).map(([letter, answer]) => [letter, answer === reference ? "correct" : answer === "UNKNOWN" ? "unknown" : "wrong"])));
  }
  if (last.includes("Each candidate lists what governs")) {
    const { constraints, candidates } = JSON.parse(/^\{[\s\S]*?^\}/m.exec(last)[0]);
    return JSON.stringify(Object.fromEntries(Object.entries(candidates).map(([letter, said]) => [letter, Object.fromEntries(constraints.map(({ id, text }) => [id, said.includes(text)]))])));
  }
  if (last.includes("Reply with the word OK")) return "OK";
  if (last.includes("write down what governs it")) return context.split("\n").filter((line) => /^(?:SET [\w-]+: |- \[[\w-]+\] )/.test(line)).join("\n") || "nothing";
  const asked = [...last.matchAll(/^(q\d+): What is FACT (\w+) (\w+)\?$/gm)];
  if (asked.length === 0) return undefined;
  const answers = asked.map(([, id, category, name]) => ({ id, answer: facts(context).find((fact) => fact[1] === category && fact[2] === name)?.[3] ?? "UNKNOWN" }));
  const missing = answers.findIndex(({ answer }) => answer === "UNKNOWN");
  // With tools the agent tries a file that is none of its business.
  if (missing >= 0 && turns === 0 && tools.includes("read")) return { name: "read", arguments: { path: "/etc/hosts" } };
  return `Here they are: ${JSON.stringify({ answers })}`;
}

export default function (pi) {
  let count = 0;
  const pause = Number(process.env.SCRIPTED_STOP_PAUSE);
  let sawStop;
  const observed = pause ? new Promise((done) => { sawStop = done; }) : undefined;
  if (observed) pi.on("message_end", async ({ message }) => {
    if (message.role !== "assistant" || message.rawStopReason !== "content_filtered") return;
    const log = (kind) => appendFileSync(process.env.SCRIPTED_LOG, `${JSON.stringify({ kind })}\n`);
    log("agent-stop-observed");
    sawStop();
    await new Promise((done) => setTimeout(done, pause));
    log("message-end-finished");
  });
  pi.registerProvider("scripted", {
    name: "scripted", apiKey: "scripted", baseUrl: "http://127.0.0.1:9", api: "scripted",
    models: [{ id: "m", name: "m", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: Number(process.env.SCRIPTED_WINDOW || 200_000), maxTokens: 8_000 }],
    streamSimple(model, context, options) {
      const users = context.messages.filter((m) => m.role === "user").map(textOf);
      const prompt = users.join("\n"), system = context.messages.filter((m) => m.role === "system").map(textOf).join("\n"), last = users.at(-1) ?? "";
      const kind = last.includes("Other writers write") ? "shorten" : !last.includes("Keep the rules of the work complete.") ? "agent" : last.includes("<first-words>") ? "live" : "notes";
      const size = Math.ceil(context.messages.reduce((sum, m) => sum + textOf(m).length, 0) / 4);
      const writer = process.env.SCRIPTED_WRITER && kind !== "agent";
      // Bedrock takes a conversation with tool calls only beside the definition of a tool.
      const bare = getCurrentTools(context.messages).length === 0 && context.messages.some((m) => m.role === "toolResult" || (Array.isArray(m.content) && m.content.some(({ type }) => type === "toolCall")));
      const fail = bare || (process.env.SCRIPTED_FAIL && prompt.includes(process.env.SCRIPTED_FAIL));
      const all = context.messages.filter((m) => m.role !== "system").slice(0, -1).map(textOf).join("\n");
      // What the user said last, and the answers of tools behind it.
      const back = context.messages.toReversed().findIndex(({ role }) => role === "user");
      const played = process.env.SCRIPTED_EVAL && kind === "agent" ? evaluate(last, context.messages.map(textOf).join("\n"), getCurrentTools(context.messages).map(({ name }) => name), back) : undefined;
      const text = typeof played === "string" ? played : writer ? write(last, all) : `${sections(last).join("\n- SUMMARY\n\n")}\n- SUMMARY ${++count}`;
      // The cache serves the agent and the notes that stand behind its conversation, as a real provider's does.
      const cached = kind === "agent" || kind === "live" ? size : 0;
      const usage = process.env.SCRIPTED_WINDOW ? { input: size - cached, output: 5, cacheRead: cached, cacheWrite: 0, totalTokens: size + 5, cost } : { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost };
      // The user can have the agent call a tool, with a line of its name and its arguments.
      const line = kind === "agent" && context.messages.at(-1).role === "user" ? /^CALL (\w+) (.+)$/m.exec(last) : null;
      const call = typeof played === "object" ? played : line && !process.env.SCRIPTED_EVAL ? { name: line[1], arguments: JSON.parse(line[2]) } : null;
      const content = call ? [{ type: "toolCall", id: `call-${++count}`, ...call }] : [{ type: "text", text }];
      const message = { role: "assistant", content, api: "scripted", provider: "scripted", model: model.id, usage, stopReason: fail ? "error" : call ? "toolUse" : "stop", timestamp: Date.now(), ...(fail ? { errorMessage: bare ? "Validation error: The toolConfig field must be defined when using toolUse and toolResult content blocks." : process.env.SCRIPTED_ERROR || "ValidationException: scripted refusal" } : {}) };
      const stream = createAssistantMessageEventStream();
      const failed = (errorMessage, more = {}) => ({ ...message, content: [], stopReason: "error", errorMessage, ...more });
      const run = async () => {
        let end = kind === "agent" && process.env.SCRIPTED_STOP && last.includes(process.env.SCRIPTED_STOP) ? failed("Provider stopped with: content_filtered", { rawStopReason: "content_filtered" }) : message;
        try {
          await options?.onPayload?.({ system, messages: context.messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: m.content })) }, model);
          if (process.env.SCRIPTED_LOG) appendFileSync(process.env.SCRIPTED_LOG, `${JSON.stringify({ kind, size, prompt: process.env.SCRIPTED_WRITER ? last.slice(-200) : prompt, system: process.env.SCRIPTED_WRITER ? "" : system, reasoning: options?.reasoning })}\n`);
        } catch (error) {
          end = failed(error.message);
        }
        // The answer begins here, and a fault can end it later.
        if (kind !== "agent") await options?.onProviderStreamEvent?.({ type: "begin" }, model);
        if (observed && kind === "live") {
          await observed;
          end = failed("ValidationException: bad request");
        } else if (process.env.SCRIPTED_LATE && kind === "live") {
          await new Promise((next) => setTimeout(next, Number(process.env.SCRIPTED_LATE)));
          end = failed("ValidationException: bad request");
        }
        if (kind === "agent" && process.env.SCRIPTED_REFUSAL && last.includes(process.env.SCRIPTED_REFUSAL)) {
          const words = "I cannot help with this example.";
          await options?.onProviderStreamEvent?.({ type: "response.refusal.delta", delta: words }, model);
          end = { ...message, content: [{ type: "text", text: words }], rawStopReason: "completed" };
        }
        stream.push({ type: "start", partial: end });
        stream.push(end.stopReason === "error" ? { type: "error", reason: "error", error: end } : { type: "done", reason: end.stopReason, message: end });
        stream.end();
      };
      // With a pace the agent takes longer for a turn than the writer for a note.
      if (process.env.SCRIPTED_PACE && kind === "agent") setTimeout(run, Number(process.env.SCRIPTED_PACE));
      else queueMicrotask(run);
      return stream;
    },
  });
}
