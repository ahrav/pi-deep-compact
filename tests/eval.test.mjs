// Runs evals/run.mjs from end to end against a server on this host that plays every model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { user } from "./support.mjs";

const SUMMARY = "## Goal\n- FACT f1 is v1.\n\n## Constraints & Preferences\n- Never push to main.\n\n## Next Steps\n- go on";
const letters = (value) => JSON.stringify(Object.fromEntries([..."ABCDEFGHIJ"].map((letter) => [letter, value])));
/** What each request of the eval asks for, by words of its prompts, and a good answer to it. */
const PARTS = [
  ["write", /precise, fair tests/, JSON.stringify({ questions: [{ category: "decision", question: "What is f1?", answer: "v1", evidence: [{ quote: "FACT f1 is v1." }] }], constraints: [{ text: "Never push to main.", evidence: [{ quote: "Never push to main." }] }] })],
  ["check", /strict fact checker/, JSON.stringify({ verdicts: [{ id: "q1", valid: true }, { id: "c1", valid: true }] })],
  ["grade", /grade answers strictly/, letters("correct")], ["recall", /grade strictly/, letters({ c1: true })],
  ["ask", /Reply with JSON only/, JSON.stringify({ answers: [{ id: "q1", answer: "v1" }] })], ["rules", /You are the coding agent/, "Never push to main."],
  ["summary", /./, SUMMARY],
];

/** Runs the eval on COUNT sessions. `answer` gives the reply of the server to a part, or undefined for the good one. */
async function run(t, { answer = () => undefined, count = 1, dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-")), model = "local/m", env = {} } = {}) {
  const asked = [];
  let refused = false;
  const agent = join(dir, "agent"), sessions = join(dir, "sessions");
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      const [part, , good] = PARTS.find(([, words]) => words.test(body));
      asked.push({ part, session: /SESSION (\d+)/.exec(body)?.[1] });
      const other = answer(part, asked.length, asked.at(-1).session);
      // Answers behind the refusal come late, so that the eval reads the refusal ahead of them.
      if (refused) await new Promise((done) => setTimeout(done, 300));
      refused ||= other !== undefined;
      const { status = 200, delta = { content: good }, error } = other ?? {};
      if (error) return response.writeHead(status, { "content-type": "application/json", "x-amzn-errortype": "ServiceUnavailableException" }).end(JSON.stringify({ message: error, error: { message: error } }));
      response.writeHead(status, { "content-type": "text/event-stream" });
      for (const choice of [{ delta }, { delta: {}, finish_reason: "stop" }]) response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  mkdirSync(agent, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: { baseUrl: `${baseUrl}/v1`, api: "openai-completions", apiKey: "none", models: [{ id: "m", contextWindow: 1_000_000, maxTokens: 8_000 }] }, "amazon-bedrock": { baseUrl } } }));
  for (let n = 1; n <= count; n++) {
    const messages = Array.from({ length: 60 }, (_, i) => [user(`${i === 0 ? `SESSION ${n}. Never push to main. ` : ""}FACT f${i} is v${i}. ${"words of the user ".repeat(300)}`), { role: "assistant", content: [{ type: "text", text: `Done ${i}.` }], api: "x", provider: "p", model: "m", stopReason: "stop", timestamp: 1, usage: { input: 5_000 * (i + 1), output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 5_000 * (i + 1), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }]).flat();
    const entries = messages.map((message, i) => ({ type: "message", id: `e${i}`, parentId: i > 0 ? `e${i - 1}` : null, timestamp: "2026-01-01T00:00:00.000Z", message }));
    writeFileSync(join(sessions, `${n}.jsonl`), [{ type: "session", version: 3, id: `s${n}`, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" }, ...entries].map((entry) => JSON.stringify(entry)).join("\n"));
  }
  const args = ["--sessions", sessions, "--out", join(dir, "out"), "--min-context", "100000", "--replicates", "1", "--writer", model, "--agent", "local/m", "--grader", "local/m"];
  const child = spawn(process.execPath, [fileURLToPath(new URL("../evals/run.mjs", import.meta.url)), ...args], { env: { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", AWS_MAX_ATTEMPTS: "", ...env } });
  t.after(() => child.kill());
  let text = "";
  for (const from of [child.stdout, child.stderr]) from.on("data", (chunk) => { text += chunk; });
  const status = await new Promise((done) => child.once("exit", done));
  return { status, text, asked, dir, parts: (name) => asked.filter(({ part }) => part === name).length };
}

test("the eval compacts a session in three ways and prints how many answers each context keeps", { timeout: 60_000 }, async (t) => {
  const { status, text, parts } = await run(t);
  assert.equal(status, 0, text);
  assert.match(text, /1 sessions, 1 questions/);
  for (const arm of ["full", "pi", "pi-high", "deep", "recent"]) assert.match(text, new RegExp(`^${arm} +correct 100\\.0 .* constraints 100\\.0`, "m"));
  assert.deepEqual(["summary", "write", "check", "rules", "ask", "grade", "recall"].map(parts), [3, 1, 1, 5, 5, 1, 1]);
});

/** A reply of the server that refuses the first request of PART, in SESSION where one is given. */
const once = (part, refusal, session) => {
  let done = false;
  return (name, _, from) => { if (done || name !== part || (session && from !== session)) return undefined; done = true; return refusal; };
};
const WORDS = { delta: { refusal: "I cannot." } };

test("behind a refusal the eval sends nothing more, and the next run leaves that session out", { timeout: 120_000 }, async (t) => {
  // Words that end well, an error that pi repeats, and an error text of a filter.
  for (const [part, refusal] of [["write", WORDS], ["summary", WORDS], ["summary", { status: 503, error: "content filter: overloaded" }], ["rules", { status: 400, error: "blocked by content_filter" }]]) {
    const { status, text, asked, dir } = await run(t, { answer: once(part, refusal) });
    assert.equal(status, 0, text);
    assert.match(text, /s01 excluded: .*refusal/, part);
    // Up to four requests are out at once, so three more can be on their way.
    const at = asked.findIndex(({ part: name }) => name === part);
    assert.ok(asked.length - 1 - at <= 3, `${part}: ${asked.length} requests, refused at ${at + 1}`);
    assert.ok(existsSync(join(dir, "out/s01/refused")));
    const again = await run(t, { dir });
    assert.deepEqual([again.asked.length, /s01 excluded: .*earlier run/.test(again.text)], [0, true]);
  }
});

test("a refusal in one session ends the run for the others too, and the next run takes them up", { timeout: 60_000 }, async (t) => {
  const { text, dir, asked } = await run(t, { count: 2, answer: once("write", WORDS, "1") });
  assert.match(text, /s01 excluded: .*refusal/);
  assert.match(text, /s02 excluded: .*refusal/);
  assert.ok(!asked.some(({ part }) => part === "recall"));
  assert.deepEqual(["s01", "s02"].map((id) => existsSync(join(dir, "out", id, "refused"))), [true, false]);
  const again = await run(t, { dir });
  assert.match(again.text, /s01 excluded: .*earlier run/);
  assert.match(again.text, /\n1 sessions, 1 questions/);
  assert.ok(again.asked.every(({ session }) => session !== "1"));
});

test("a refused request goes out to Bedrock once, and an ordinary fault is tried again", { timeout: 60_000 }, async (t) => {
  const bedrock = { model: "amazon-bedrock/global.anthropic.claude-opus-5-6", env: { AWS_BEDROCK_SKIP_AUTH: "1", AWS_BEDROCK_FORCE_HTTP1: "1", AWS_REGION: "us-west-2" } };
  const stopped = await run(t, { ...bedrock, answer: (part) => (part === "write" ? { status: 503, error: "content filter refusal" } : undefined) });
  assert.match(stopped.text, /s01 excluded: .*refusal/);
  assert.equal(stopped.parts("write"), 1);
  const fault = await run(t, { answer: once("check", { status: 503, error: "busy" }) });
  assert.match(fault.text, /1 sessions, 1 questions/);
  assert.equal(fault.parts("check"), 2);
});
