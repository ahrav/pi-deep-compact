import assert from "node:assert/strict";
import { test } from "node:test";
import { fence } from "../extensions/deep-compact/fence.ts";
import { Barred, sender } from "../extensions/deep-compact/stops.ts";
import { assistant, MODEL } from "./support.mjs";

const { signal } = new AbortController();
const pause = (ms) => new Promise((next) => setTimeout(next, ms));

test("a shut fence holds each request until it opens, and an abort ends the wait", async () => {
  const gate = fence();
  (await gate.pass(signal))();
  assert.equal(await gate.shut(), true);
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
  await assert.rejects(gate.pass(cancel.signal), /cancelled/);
});

test("the agent waits until each counted request has begun, and one that comes meanwhile waits for the agent", async () => {
  const gate = fence();
  const [first, second] = [await gate.pass(signal), await gate.pass(signal)];
  const seen = [];
  const shutting = gate.shut().then((begun) => seen.push(["agent", begun]));
  void gate.pass(signal).then(() => seen.push("late"));
  first();
  first();
  await pause(5);
  assert.deepEqual(seen, []);
  second();
  await shutting;
  await pause(5);
  assert.deepEqual(seen, [["agent", true]]);
  gate.open();
  await pause(1);
  assert.deepEqual(seen, [["agent", true], "late"]);
});

test("those that waited are counted as the fence opens, so the agent's next request waits for them", async () => {
  const gate = fence();
  await gate.shut();
  const held = gate.pass(signal);
  gate.open();
  let shut = false;
  const shutting = gate.shut().then(() => { shut = true; });
  await pause(5);
  assert.equal(shut, false);
  (await held)();
  await shutting;
});

test("requests that are expected pass the shut fence, and the agent waits for them", async () => {
  const gate = fence();
  const come = gate.expect();
  let shut = false;
  const shutting = gate.shut().then(() => { shut = true; });
  const begun = await gate.pass(signal);
  come();
  await pause(5);
  assert.equal(shut, false);
  const late = gate.pass(signal).then(() => { shut = "late"; });
  begun();
  await shutting;
  await pause(5);
  assert.equal(shut, true);
  gate.open();
  await late;
});

test("a request that does not begin holds the agent for the time limit alone, and an abort of the agent for none", async () => {
  const gate = fence(40);
  await gate.pass(signal);
  const cancel = new AbortController();
  cancel.abort();
  const before = performance.now();
  assert.equal(await gate.shut(cancel.signal), true);
  assert.ok(performance.now() - before < 30);
  assert.equal(await gate.shut(), false);
  assert.ok(performance.now() - before >= 38);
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
const DONE = "## Goal\n- done";
const FAULT = { stopReason: "error", errorMessage: "429 rate limit" };
/** An adapter with a slow connection behind its payload. SEEN gets a line as a body leaves, and one as its answer begins. */
const adapter = (seen, answers = [DONE]) => async (model, _context, options) => {
  await options.onPayload?.({}, model);
  await pause(20);
  seen.push("sent");
  await pause(20);
  const answer = answers.shift();
  if (typeof answer === "string") {
    seen.push("begun");
    await options.onProviderStreamEvent?.({ type: "begin" }, model);
  }
  return { result: async () => { await pause(20); return typeof answer === "string" ? assistant(answer) : { ...assistant(""), ...answer }; } };
};

test("the agent waits for a request beside it from the call on until its answer begins, and for no more", async () => {
  const gate = fence();
  const seen = [];
  const request = sender({ stream: adapter(seen), beside: gate })(MODEL, context, {}).then(async (answer) => { await answer.result(); seen.push("ended"); });
  assert.equal(await gate.shut(), true);
  seen.push("agent");
  await request;
  assert.deepEqual(seen, ["sent", "begun", "agent", "ended"]);
});

test("a later try waits for the agent, and the time between two tries holds nobody up", async () => {
  const gate = fence();
  const seen = [];
  const request = sender({ stream: adapter(seen, [FAULT, DONE]), beside: gate, baseDelayMs: 30 })(MODEL, context, {});
  while (seen.length === 0) await pause(1);
  assert.equal(await gate.shut(), true);
  seen.push("agent");
  await pause(80);
  assert.deepEqual(seen, ["sent", "agent"]);
  gate.open();
  await request;
  assert.deepEqual(seen, ["sent", "agent", "sent", "begun"]);
});

test("the wait between two tries is no request that is out", async () => {
  const gate = fence();
  const seen = [];
  const cancel = new AbortController();
  const request = sender({ stream: adapter(seen, [FAULT, DONE]), beside: gate, baseDelayMs: 5_000 })(MODEL, context, { signal: cancel.signal }).catch(() => {});
  while (seen.length === 0) await pause(1);
  const before = performance.now();
  assert.equal(await gate.shut(), true);
  assert.ok(performance.now() - before < 1_000);
  cancel.abort();
  await request;
});

test("a request that never began is off the fence once it has ended", async () => {
  // The bar holds it at its turn, ahead of the call.
  const barred = fence();
  await assert.rejects(sender({ stream: adapter([]), beside: barred, bar: () => { throw new Barred("barred"); } })(MODEL, context, {}), Barred);
  const start = performance.now();
  assert.equal(await barred.shut(), true);
  assert.ok(performance.now() - start < 15);
  for (const answers of [[{ stopReason: "error", errorMessage: "ValidationException: bad request" }], [{ stopReason: "length" }], [""]]) {
    const gate = fence();
    await assert.rejects(sender({ stream: adapter([], answers), beside: gate, baseDelayMs: 1 })(MODEL, context, {}));
    const before = performance.now();
    assert.equal(await gate.shut(), true);
    assert.ok(performance.now() - before < 15);
  }
  // Nor does one that was ended while it waited for its turn.
  const gate = fence();
  await gate.shut();
  const cancel = new AbortController();
  const waits = assert.rejects(sender({ stream: adapter([]), beside: gate })(MODEL, context, { signal: cancel.signal }));
  cancel.abort(new Error("over"));
  await waits;
  gate.open();
  assert.equal(await gate.shut(), true);
});

test("beside the agent a request asks for the plain transport and for no retry of the adapter", async () => {
  const seen = [];
  const stream = async (_model, _context, { transport, maxRetries }) => { seen.push([transport, maxRetries]); return { result: async () => assistant(DONE) }; };
  await sender({ stream, beside: fence() })(MODEL, context, { transport: "auto", maxRetries: 2 });
  await sender({ stream })(MODEL, context, { transport: "auto", maxRetries: 2 });
  assert.deepEqual(seen, [["sse", 0], ["auto", 2]]);
});
