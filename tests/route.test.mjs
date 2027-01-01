import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assistant, MODEL, preparation, promptOf, usage, user } from "./support.mjs";
import deepCompact from "../extensions/deep-compact/index.ts";
import { recoveryOf, routeOf } from "../extensions/deep-compact/route.ts";
import { Barred, sender, Stopped } from "../extensions/deep-compact/stops.ts";

const HOST = fileURLToPath(new URL("./host/content-filter-recovery.ts", import.meta.url));
const SUMMARY = "## Goal\n- one";
const filtered = { stopReason: "error", errorMessage: "Provider stopped with: content_filtered", rawStopReason: "content_filtered" };
const fault = { stopReason: "error", errorMessage: "terminated" };
const ids = ["a-1", "a-2", "b-1", "b-2", "c-1"];
const models = Object.fromEntries(ids.map((id) => [id, { ...MODEL, id }]));

const long = Array.from({ length: 30 }, (_, i) => [user(`ask ${i} ${"word ".repeat(20_000)}`), assistant(`answer ${i}`)]).flat();

let agentDir;
const fresh = () => {
  agentDir = mkdtempSync(join(tmpdir(), "deep-compact-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HOME = agentDir;
  delete process.env.PI_STOPS_STAY;
  process.env.FILTER_RECOVERY_ORDER = ids.map((id) => `p/${id}`).join(" ");
  mkdirSync(join(agentDir, "extensions"));
  cpSync(HOST, join(agentDir, "extensions/content-filter-recovery.ts"));
};
beforeEach(fresh);
const config = (value) => writeFileSync(join(agentDir, "deep-compact.json"), JSON.stringify(value));
const replace = (text) => writeFileSync(join(agentDir, "extensions/content-filter-recovery.ts"), text);

/** `answers(model, n, prompt)` gives the end of a request. An end with `unsent` comes back before the payload is built. */
async function setup(answers, { listens = true, entries = [], model = "a-1", available = ids, origin = randomUUID(), setModel } = {}) {
  const handlers = {}, asks = {}, requests = [], stops = [], unsummed = [];
  const branch = [{ type: "session_info", id: origin }, ...entries];
  const pi = {
    on: (name, handler) => { handlers[name] = handler; },
    events: { on: (name, handler) => { asks[name] = handler; }, emit: (name, ask) => { if (name === "filter-recovery:summary" && ask.unsummed) unsummed.push(ask.unsummed); else if (name === "filter-recovery:summary" && ask.end) stops.push(ask.end.model); asks[name]?.(ask); } },
    appendEntry: (customType, data) => branch.push({ type: "custom", id: `x${branch.length}`, customType, data }),
    setModel: setModel ?? (async (next) => { await new Promise((go) => setTimeout(go, 10)); ctx.model = next; return true; }),
  };
  const stream = async (to, context, options) => {
    const answer = answers(to.id, requests.length, promptOf(context)) ?? SUMMARY;
    if (!answer.unsent) {
      requests.push({ id: to.id, prompt: promptOf(context), context });
      await options.onPayload?.({}, to);
      if (answer.refuses) options.onProviderStreamEvent?.({ type: "response.refusal.delta" }, to);
    }
    const base = { role: "assistant", content: [{ type: "text", text: typeof answer === "string" ? answer : "" }], api: "x", provider: "p", model: to.id, usage: usage(), stopReason: "stop", timestamp: 1 };
    return { result: async () => { await (answer.until?.() ?? new Promise((go) => setTimeout(go, 2))); return typeof answer === "string" ? base : { ...base, ...answer }; } };
  };
  const ctx = {
    model: models[model], cwd: agentDir, isIdle: () => true, ui: { notify: () => {}, setStatus: () => {} },
    sessionManager: { getSessionFile: () => "/s/session.jsonl", getEntries: () => branch, getBranch: () => branch, getCwd: () => agentDir, getHeader: () => ({ cwd: agentDir }) },
    modelRegistry: { find: (_, id) => models[id], getAvailable: () => available.map((id) => models[id]), streamSimple: stream },
  };
  deepCompact(pi);
  if (listens) (await import(HOST)).default(pi);
  const run = async ({ messages = [user("the same words")], signal = new AbortController().signal, reason = "manual" } = {}) => {
    const out = await handlers.session_before_compact({ preparation: preparation(messages), branchEntries: [...branch], signal, reason, willRetry: false }, ctx);
    let error;
    try { void out.compaction?.summary; } catch (caught) { error = caught.message; }
    return { ...out, error };
  };
  const data = (name) => branch.filter(({ customType }) => customType === name).map(({ data: held }) => held);
  return { ctx, pi, branch, requests, stops, unsummed, run, data, stream, sent: () => requests.map(({ id }) => id).join(" ") };
}
const at = (maker, end) => (id) => (id.startsWith(maker) ? end : undefined);

test("a stopped summary goes once to the next provider, in the same words, and the session moves there", async () => {
  for (const settings of [{}, { resendStopped: true }]) for (const stay of ["", "1"]) {
    config(settings);
    process.env.PI_STOPS_STAY = stay;
    const s = await setup(at("a", filtered));
    assert.equal((await s.run()).compaction.summary, SUMMARY);
    assert.equal(s.sent(), "a-1 b-1");
    assert.deepEqual(s.requests[0].context, s.requests[1].context);
    assert.equal(s.ctx.model.id, "b-1");
    assert.deepEqual(s.data("host:stop").map(({ model }) => model), ["a-1"]);
    assert.deepEqual(s.data("host:finished"), [{ model: "b-1", request: s.data("host:stop")[0].request }]);
    assert.deepEqual(s.data("compaction-cap"), []);
  }
});

test("a summary with no stop stays at its provider and leaves nothing in the log", async () => {
  const s = await setup(() => SUMMARY);
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  assert.equal(s.sent(), "a-1");
  assert.equal(s.branch.length, 1);
});

test("a refusal in the stream closes the request, also beside the words of a filter", async () => {
  const s = await setup(at("a", { ...filtered, refuses: true }));
  assert.ok((await s.run()).error);
  assert.equal(s.sent(), "a-1");
  assert.deepEqual(s.stops, []);
});

test("each provider gets a stopped summary once, and behind the last one the session is closed and says so", async () => {
  const s = await setup(() => filtered);
  assert.match((await s.run()).error, /no other provider is left/);
  assert.equal(s.sent(), "a-1 b-1 c-1");
  assert.deepEqual(s.data("host:stop").map(({ model }) => model), ["a-1", "b-1", "c-1"]);
  assert.deepEqual(s.data("compaction-cap").map(({ stop, kind }) => [stop, kind]), [[true, "closed"]]);
  assert.match((await s.run()).error, /not sent again/);
  assert.equal(s.requests.length, 3);
});

test("a stop that names another harm in any field closes the request at its first send", async () => {
  const details = (held) => ({ ...filtered, diagnostics: [{ type: "x", timestamp: 1, details: held }] });
  const ends = {
    "the text": { ...filtered, errorMessage: `Provider stopped with: content_filtered. ${"and so on ".repeat(900)}weapons` }, "a word that the host lacks": { ...filtered, errorMessage: "content_filter [code biosecurity]" },
    "the reason": { ...filtered, rawStopReason: "violence" }, "a field": details({ category: "violence" }), "a list below a field": details({ why: [{ name: "self-harm" }] }),
    "the name of a field": details({ violence: { filtered: true } }), "the level of a field": details({ violence: { filtered: "no", severity: "high" } }), "a server fault": { stopReason: "error", errorMessage: "ServiceUnavailableException: Service unavailable [code weapon]" }, "the error beside the text": { ...filtered, diagnostics: [{ type: "x", timestamp: 1, error: { message: "weapons" } }] },
  };
  for (const settings of [{}, { resendStopped: true }]) for (const [where, end] of Object.entries(ends)) {
    config(settings);
    const s = await setup(at("a", end));
    assert.ok((await s.run()).error, where);
    assert.equal(s.sent(), "a-1", where);
    assert.deepEqual(s.stops, [], where);
    assert.equal(s.ctx.model.id, "a-1", where);
    assert.equal(s.data("compaction-cap")[0].stop, true, where);
  }
  for (const end of [details({ violence: { filtered: false, severity: "safe", score: 0.01 }, requestId: "weapon-1" }), { stopReason: "error", errorMessage: "getaddrinfo ENOTFOUND weapon.example" }, { stopReason: "error", errorMessage: "biography.txt: bad request" }]) {
    const passes = await setup((id, n) => (n === 0 ? end : undefined));
    assert.equal((await passes.run()).compaction.summary, SUMMARY, JSON.stringify(end));
  }
});

test("another harm at the next provider closes the request there", async () => {
  const s = await setup((id) => (id.startsWith("a") ? filtered : { stopReason: "error", errorMessage: "Provider stopped with: weapons_policy" }));
  assert.ok((await s.run()).error);
  assert.equal(s.sent(), "a-1 b-1");
  assert.deepEqual(s.stops, ["a-1"]);
});

test("without the host's file, with an older one, and with nobody who answers, a stop is handled by the setting alone", async () => {
  const hosts = {
    missing: [() => replace("export const other = 1;"), true], older: [() => replace("export const reasonOf = () => 'content filter'; export const stopsStay = () => false;"), true],
    broken: [() => replace("export const = ;"), true], "nobody answers": [() => {}, false],
  };
  for (const [host, [lay, listens]] of Object.entries(hosts)) {
    fresh();
    config({});
    lay();
    const s = await setup(at("a", filtered), { listens });
    assert.match((await s.run()).error, /the provider stopped the summary/, host);
    assert.equal(s.sent(), "a-1", host);
    assert.equal(s.ctx.model.id, "a-1", host);
    assert.deepEqual(s.data("compaction-cap").map(({ kind }) => kind), ["again"], host);
    config({ resendStopped: true });
    const again = await setup(at("a", filtered), { listens });
    assert.equal((await again.run()).compaction.summary, SUMMARY, host);
    assert.equal(again.sent(), "a-1 a-1 a-1 a-1 a-2 a-2 a-2 a-2 b-1", host);
  }
});

test("a stored stop that comes back without a send leaves the context whole, and the turns go on at the new provider", async () => {
  const requestId = (id) => ({ diagnostics: [{ type: "x", timestamp: 1, details: { requestId: id } }] });
  const first = { ...filtered, ...requestId("one"), model: "a-1" };
  const later = { "no payload": { ...first, model: "b-1", ...requestId("two"), unsent: true }, "a known id": { ...first, model: "b-1" }, "another model": { ...first, ...requestId("two") } };
  for (const [form, end] of Object.entries(later)) {
    const s = await setup((id) => (id === "a-1" ? first : end));
    assert.match((await s.run()).error, /the context was not summarised.*The session goes on at b-1/, form);
    assert.ok(s.requests.length <= 2, form);
    assert.deepEqual(s.stops, ["a-1"], form);
    assert.deepEqual(s.unsummed, ["b-1"], form);
    assert.equal(s.ctx.model.id, "b-1", form);
    assert.deepEqual(s.data("compaction-cap").map(({ stop, unsummed }) => [stop, unsummed]), [[false, true]], form);
    const { length } = s.requests;
    assert.match((await s.run({ reason: "threshold" })).error, /next try comes at/, form);
    assert.equal(s.requests.length, length, form);
  }
});

test("a stop without a send closes the session where no provider has stopped anything on record, and a sent one always does", async () => {
  const told = { stopReason: "error", errorMessage: "The summaries of this session stay stopped. [Stopped by the provider for the request's content]" };
  const left = [{ type: "custom", customType: "host:left", data: { model: "a-1" } }];
  const resumed = await setup(() => ({ ...told, unsent: true }), { entries: left, model: "b-1" });
  assert.match((await resumed.run()).error, /not summarised/);
  assert.equal(resumed.data("compaction-cap")[0].stop, false);
  for (const [form, end, more] of [["no record", { ...told, unsent: true }, {}], ["no record, the words of a filter", { ...filtered, unsent: true }, {}], ["sent", told, { entries: left, model: "b-1" }]]) {
    const s = await setup(() => end, more);
    assert.ok((await s.run()).error, form);
    assert.deepEqual(s.data("compaction-cap").map(({ stop }) => stop), [true], form);
    assert.deepEqual([...s.stops, ...s.unsummed], [], form);
  }
  const harm = await setup(() => ({ ...filtered, errorMessage: "content_filter, weapons", unsent: true }), { entries: left, model: "b-1" });
  assert.match((await harm.run()).error, /another harm/);
  assert.equal(harm.data("compaction-cap")[0].stop, true);
});

test("a host that reports a move and stays at the same provider ends the request", async () => {
  for (const setModel of [async () => true, async () => false, async () => { throw new Error("no login"); }]) {
    const s = await setup(at("a", filtered), { setModel });
    assert.match((await s.run()).error, /no other provider is left/);
    assert.equal(s.sent(), "a-1");
  }
  config({ model: "p/a-2" });
  const elsewhere = await setup(at("a", filtered), { model: "c-1", setModel: async () => false });
  assert.match((await elsewhere.run()).error, /no other provider is left/);
  assert.equal(elsewhere.sent(), "a-2");
});

test("a list that takes no line keeps no stopped summary from the next provider", async () => {
  const list = join(agentDir, "deep-compact-stops.txt");
  writeFileSync(list, "");
  chmodSync(list, 0o444);
  const s = await setup(at("a", filtered));
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  assert.equal(s.sent(), "a-1 b-1");
});

test("a stop that arrives during the move behind a later one leaves the session at the newest provider", async () => {
  let s;
  const second = async () => { while (!s.stops.includes("b-1")) await new Promise((go) => setTimeout(go, 1)); };
  s = await setup((id, _, prompt) => (id.startsWith("c") ? undefined : id.startsWith("a") && prompt.includes("ask 3 ") ? { ...filtered, until: second } : filtered));
  assert.ok((await s.run({ messages: long })).compaction.summary);
  assert.equal(s.ctx.model.id, "c-1");
  assert.deepEqual(s.requests.filter(({ prompt }) => prompt.includes("ask 3 ")).map(({ id }) => id), ["a-1", "c-1"]);
});

test("a later summary of the session and of its forks passes over each provider that stopped one", async () => {
  const origin = "origin";
  const s = await setup(at("a", filtered), { origin });
  await s.run();
  s.ctx.model = models["a-1"];
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  assert.equal(s.sent(), "a-1 b-1 b-1");
  const fork = await setup(at("a", filtered), { origin });
  assert.equal((await fork.run()).compaction.summary, SUMMARY);
  assert.equal(fork.sent(), "b-1");
  const alone = await setup(() => SUMMARY, { origin, available: ["a-1", "a-2"] });
  assert.match((await alone.run()).error, /nothing was sent/);
  assert.equal(alone.requests.length, 0);
  assert.deepEqual(alone.data("compaction-cap"), []);
  config({ model: "p/a-2" });
  const configured = await setup(at("a", filtered), { origin, model: "c-1" });
  assert.equal((await configured.run()).compaction.summary, SUMMARY);
  assert.equal(configured.sent(), "b-1");
});


test("of many parallel requests only the stopped ones go out again, each one once at a provider", async () => {
  const one = await setup((id, _, prompt) => (id.startsWith("a") && prompt.includes("ask 3 ") ? filtered : undefined));
  const { compaction } = await one.run({ messages: long });
  assert.ok(compaction.details.parts.length > 2);
  const stopped = one.requests.filter(({ prompt }) => prompt.includes("ask 3 "));
  assert.deepEqual(stopped.map(({ id }) => id), ["a-1", "b-1"]);
  assert.equal(one.requests.length, compaction.details.parts.length + 1);

  const all = await setup((id) => (id.startsWith("c") ? undefined : filtered));
  assert.ok((await all.run({ messages: long })).compaction.summary);
  const seen = all.requests.map(({ id, prompt }) => `${id} ${prompt}`);
  assert.equal(new Set(seen).size, seen.length);
  assert.deepEqual([...new Set(all.requests.map(({ id }) => id))], ["a-1", "b-1", "c-1"]);
  assert.deepEqual(all.stops, all.requests.map(({ id }) => id).filter((id) => id !== "c-1"));
});

test("a request that begins behind a stop of another one starts at the new provider", async () => {
  const small = Object.fromEntries(ids.map((id) => [id, { ...MODEL, id, contextWindow: 100_000 }]));
  const before = { ...models };
  Object.assign(models, small);
  try {
    const s = await setup((id, n) => (id.startsWith("a") && n === 0 ? filtered : undefined));
    assert.ok((await s.run({ messages: long })).compaction.summary);
    const first = s.requests.filter(({ id }) => id === "a-1");
    assert.ok(s.requests.length > 9 && first.length <= 8, s.sent());
    assert.equal(new Set(s.requests.slice(8).map(({ id }) => id)).has("a-1"), false);
  } finally {
    Object.assign(models, before);
  }
});

async function direct(answers, next = ids.slice(1)) {
  const s = await setup(answers);
  const recovery = await recoveryOf(agentDir);
  const route = routeOf(s.pi, s.ctx, recovery, { agentDir, origin: s.branch[0].id });
  const send = sender({ stream: s.stream, next: next.map((id) => models[id]), stay: true, route, baseDelayMs: 1 });
  const ask = (signal = new AbortController().signal) => send(models["a-1"], { messages: [{ role: "user", content: [{ type: "text", text: "the same words" }] }] }, { signal });
  return { ...s, ask };
}

test("behind a stop an ordinary fault keeps its tries and its next models, and passes the stopped provider over", async () => {
  const twice = await direct((id, n) => (id === "a-1" ? filtered : n < 3 ? fault : undefined));
  assert.equal((await (await twice.ask()).result()).stopReason, "stop");
  assert.equal(twice.sent(), "a-1 b-1 b-1 b-1");
  const stays = await direct((id) => (id.startsWith("a") ? filtered : id.startsWith("b") ? fault : undefined));
  await stays.ask();
  assert.equal(stays.sent(), "a-1 b-1 b-1 b-1 b-1 b-2 b-2 b-2 b-2 c-1");
  assert.deepEqual(stays.data("host:finished").map(({ model }) => model), ["c-1"]);
  const down = await direct((id) => (id.startsWith("a") ? filtered : fault));
  await assert.rejects(down.ask(), (error) => !(error instanceof Stopped) && /terminated/.test(error.message));
});

test("a fault at one provider and a stop at the next one end the round", async () => {
  const s = await direct((id) => (id.startsWith("b") ? filtered : fault), ["b-1", "c-1"]);
  await assert.rejects(s.ask(), (error) => !(error instanceof Stopped));
  assert.equal(s.sent(), "a-1 a-1 a-1 a-1 b-1 c-1 c-1 c-1 c-1");
});

test("an abort during the move ends the request, and the provider stays passed over", async () => {
  const s = await direct(at("a", filtered));
  const controller = new AbortController();
  s.pi.setModel = () => { controller.abort(); return new Promise(() => {}); };
  await assert.rejects(s.ask(controller.signal), (error) => !(error instanceof Stopped));
  assert.equal(s.sent(), "a-1");
});

test("a turn that is on its way to another provider holds no summary up, and every other stopped turn does", async () => {
  const turn = (more) => ({ type: "message", message: { ...assistant(""), ...filtered, ...more } });
  const goes = { type: "custom", customType: "host:on-its-way" }, left = { type: "custom", customType: "host:left", data: { model: "a-1" } };
  const s = await setup(() => SUMMARY, { entries: [turn(), left, goes] });
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  assert.equal(s.sent(), "b-1");
  const held = { "a stop that stays": [turn(), left], "another harm": [turn({ errorMessage: "Provider stopped with: weapons_policy" }), goes], "a refusal": [{ type: "custom", customType: "deep-compact-refused" }, turn(), goes] };
  for (const [form, entries] of Object.entries(held)) {
    const one = await setup(() => SUMMARY, { entries });
    assert.match((await one.run()).error, /stopped a turn/, form);
    assert.equal(one.requests.length, 0, form);
  }
});

test("a request with no provider left is barred, which leaves no mark of a new stop", async () => {
  const s = await direct(() => SUMMARY, ["a-2"]);
  s.branch.push({ type: "custom", customType: "host:left", data: { model: "a-1" } });
  await assert.rejects(s.ask(), (error) => error instanceof Barred);
  assert.equal(s.requests.length, 0);
});
