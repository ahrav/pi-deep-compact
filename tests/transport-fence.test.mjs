// The fence in front of pi's own adapters. No login, no model and no socket: the transports are mocks.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { streamSimple as bedrock } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { streamSimple as codex } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { fence } from "../extensions/deep-compact/fence.ts";
import { sender } from "../extensions/deep-compact/stops.ts";
import { MODEL } from "./support.mjs";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "deep-compact-transport-"));
const context = { messages: [{ role: "user", content: [{ type: "text", text: "A synthetic note" }], timestamp: 1 }] };
const model = (provider, api) => ({ ...MODEL, provider, api, reasoning: false, baseUrl: "http://127.0.0.1:9" });
const pause = (ms) => new Promise((next) => setTimeout(next, ms));

/** A request beside the agent, and the agent's own behind it. SEEN gets a line for each. As in `ahead.ts`, a request that does not begin in time is ended. */
function beside(stream, model, options, beginMs) {
  const gate = fence(beginMs);
  const abort = new AbortController();
  const seen = [];
  const done = sender({ stream, beside: gate, stay: true })(model, context, { ...options, signal: abort.signal, disableContinuation: true }).catch((error) => error);
  const agent = gate.shut().then((begun) => {
    if (!begun) abort.abort();
    seen.push("agent");
  });
  return { seen, agent, end: async () => { abort.abort(); gate.open(); await done; } };
}

const KEY = `mock.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "mock" } }))}.mock`;
const throughCodex = (t, fetched, beginMs) => {
  const saved = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = saved; });
  globalThis.WebSocket = class { constructor() { assert.fail("a request beside the agent opens no WebSocket"); } };
  t.mock.method(globalThis, "fetch", fetched);
  return beside(codex, model("openai-codex", "openai-codex-responses"), { apiKey: KEY, cacheRetention: "none", transport: "auto" }, beginMs);
};

test("the agent waits for a slow connection of the Codex adapter, whose body leaves first", { timeout: 8_000 }, async (t) => {
  const run = throughCodex(t, async () => {
    await pause(60);
    run.seen.push("sent");
    return new Response(`data: ${JSON.stringify({ type: "response.created", response: { id: "r" } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  await run.agent;
  assert.deepEqual(run.seen, ["sent", "agent"]);
  await run.end();
});

test("a connection of the Codex adapter that does not come in time is ended, and nothing leaves on it later", { timeout: 8_000 }, async (t) => {
  let ended = false;
  const run = throughCodex(t, (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => { ended = true; reject(signal.reason); }, { once: true })), 40);
  await run.agent;
  await pause(60);
  assert.deepEqual([run.seen, ended], [["agent"], true]);
  await run.end();
});

/** The AWS client sends a request again whose connection broke ahead of an answer. */
const throughBedrock = (t, handled, beginMs) => {
  const former = process.env.AWS_MAX_ATTEMPTS;
  t.after(() => { former === undefined ? delete process.env.AWS_MAX_ATTEMPTS : (process.env.AWS_MAX_ATTEMPTS = former); });
  process.env.AWS_MAX_ATTEMPTS = "2";
  t.mock.method(NodeHttpHandler.prototype, "handle", handled);
  return beside(bedrock, model("amazon-bedrock", "bedrock-converse-stream"), { env: { AWS_BEDROCK_FORCE_HTTP1: "1", AWS_BEDROCK_SKIP_AUTH: "1", AWS_REGION: "us-east-1", NO_PROXY: "*" } }, beginMs);
};
const reset = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

test("the agent waits for each send of the AWS client", { timeout: 8_000 }, async (t) => {
  const run = throughBedrock(t, async () => {
    run.seen.push("sent");
    await pause(30);
    throw reset();
  });
  await run.agent;
  assert.deepEqual(run.seen.slice(0, 3), ["sent", "sent", "agent"]);
  await run.end();
  await pause(400);
  assert.deepEqual(run.seen, ["sent", "sent", "agent"]);
});

test("the AWS client sends nothing again behind the agent's request", { timeout: 8_000 }, async (t) => {
  let breaks;
  const broken = new Promise((resolve) => { breaks = resolve; });
  const run = throughBedrock(t, async () => {
    run.seen.push("sent");
    await broken;
    throw reset();
  }, 60);
  await run.agent;
  assert.deepEqual(run.seen, ["sent", "agent"]);
  breaks();
  await pause(500);
  assert.deepEqual(run.seen, ["sent", "agent"]);
  await run.end();
});
