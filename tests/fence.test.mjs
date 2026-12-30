import assert from "node:assert/strict";
import { test } from "node:test";
import { fence } from "../extensions/deep-compact/fence.ts";
import { sender } from "../extensions/deep-compact/stops.ts";
import { assistant, MODEL } from "./support.mjs";

const { signal } = new AbortController();
const pause = (ms) => new Promise((next) => setTimeout(next, ms));

test("a shut fence holds each request until it opens, and an abort ends the wait", async () => {
  const gate = fence();
  await gate.pass(signal);
  await gate.shut();
  const seen = [];
  const cancel = new AbortController();
  const held = gate.pass(signal).then(() => seen.push("went"));
  const ended = assert.rejects(gate.pass(cancel.signal), /cancelled/);
  cancel.abort(new Error("cancelled"));
  await ended;
  await pause(5);
  assert.deepEqual(seen, []);
  gate.open();
  await held;
  assert.deepEqual(seen, ["went"]);
  await gate.shut();
  await assert.rejects(gate.pass(cancel.signal), /cancelled/);
});

test("the fence shuts once the counted requests have left, and at once where it is shut already", async () => {
  const gate = fence();
  const leave = gate.enter();
  let shut = false;
  const shutting = gate.shut().then(() => { shut = true; });
  await pause(10);
  assert.equal(shut, false);
  leave();
  await shutting;
  gate.enter();
  const before = Date.now();
  await gate.shut();
  assert.ok(Date.now() - before < 1_000);
});

test("a counted request that does not leave holds the agent for a few seconds at most, and an abort of the agent for none", async () => {
  const gate = fence();
  gate.enter();
  const before = Date.now();
  const cancel = new AbortController();
  cancel.abort();
  await gate.shut(cancel.signal);
  assert.ok(Date.now() - before < 1_000);
  gate.open();
  await gate.shut();
  assert.ok(Date.now() - before < 5_000);
});

test("the clock stands still while a request waits at the fence", async () => {
  const gate = fence();
  await gate.shut();
  const [clock, wall] = [gate.now(), Date.now()];
  const waits = [gate.pass(signal), gate.pass(signal)];
  await pause(120);
  assert.ok(gate.now() - clock < 60);
  gate.open();
  await Promise.all(waits);
  assert.ok(Date.now() - wall >= 119 && gate.now() - clock < 60);
  await pause(60);
  assert.ok(gate.now() - clock >= 55);
});

const context = { messages: [] };
/** An adapter that looks up its login for LOGIN_MS ahead of the payload. SEEN gets a line as the request leaves. */
const LOGIN_MS = 30;
const DONE = "## Goal\n- done";
const adapter = (seen, answers = [DONE]) => async (model, _context, options) => {
  await pause(LOGIN_MS);
  await options.onPayload?.({}, model);
  seen.push("sent");
  const answer = answers.shift();
  return { result: async () => (typeof answer === "string" ? assistant(answer) : { ...assistant(""), ...answer }) };
};

test("the agent waits for a request from its call on until it leaves", async () => {
  const gate = fence();
  const seen = [];
  const request = sender({ stream: adapter(seen), beside: gate })(MODEL, context, {});
  await gate.shut();
  seen.push("agent");
  await request;
  assert.deepEqual(seen, ["sent", "agent"]);
});

test("a later try waits at its payload where the agent's request left meanwhile", async () => {
  const gate = fence();
  const seen = [];
  const answers = [{ stopReason: "error", errorMessage: "429 rate limit" }, DONE];
  const request = sender({ stream: adapter(seen, answers), beside: gate, baseDelayMs: 1 })(MODEL, context, {});
  while (seen.length === 0) await pause(1);
  // The second try looks up its login now.
  await pause(LOGIN_MS / 2);
  await gate.shut();
  await pause(LOGIN_MS * 2);
  assert.deepEqual(seen, ["sent"]);
  gate.open();
  await request;
  assert.deepEqual(seen, ["sent", "sent"]);
});

test("a request waits ahead of its call too, since an adapter need not hand over its payload", async () => {
  const gate = fence();
  const seen = [];
  await gate.shut();
  const request = sender({ stream: async () => { seen.push("sent"); return { result: async () => assistant(DONE) }; }, beside: gate })(MODEL, context, {});
  await pause(20);
  assert.deepEqual(seen, []);
  gate.open();
  await request;
  assert.deepEqual(seen, ["sent"]);
});
