// Measures what repeated compactions keep and cost, on your own pi sessions.
//   node evals/run.mjs --sessions DIR --out DIR [--plan] [--arms a,b] [--count 3] [--skip 0] [--compactions 10] [--ask-after 1,3,10]
// Each session is played stretch by stretch into real pi sessions, one for each arm, with a compaction behind each stretch. At
// the points of --ask-after a model writes questions from the full history and a second model checks them. The agent answers from
// each arm's context, once without tools and once with them, and the second model grades the answers without the arms' names.
// --plan prints the sessions, the arms and a rough cost, and calls no model. The output holds text of your sessions.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { findCutPoint, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { armsOf, commitArm, REPO } from "./arms.mjs";
import { flat, jsonIn, loadHistory, readJson, render, split, tokensOf } from "./history.mjs";
import { CATEGORIES, CONSTRAINT_RECALL, GRADE, GRADE_RECALL, QUESTIONS, STILL, VERIFY } from "./prompts.mjs";
import { missing, report } from "./report.mjs";
import { refuses } from "../extensions/deep-compact/stops.ts";
import { wasStopped } from "./requests.mjs";

const text = (value) => ({ type: "string", ...(value !== undefined && { default: value }) });
const { values: args } = parseArgs({ options: {
  sessions: text(), out: text(), plan: { type: "boolean", default: false }, count: text("3"), arms: text(), compactions: text("10"), "ask-after": text("1,3,10"), replicates: text("1"), jobs: text("4"),
  "min-tokens": text("500000"), "max-tokens": text("750000"), window: text("250000"), "keep-recent": text("20000"), pace: text("120"),
  skip: text("0"), writer: text("amazon-bedrock/global.anthropic.claude-fable-5-2"), agent: text("amazon-bedrock/global.anthropic.claude-opus-5-6"), grader: text("amazon-bedrock/global.openai.gpt-6.2-astra"), checker: text(),
  cheap: text(), "pi-tuck": text(), eidnara: text(), provider: text(),
} });
const quit = (message) => { console.error(message); process.exit(2); };
if (!args.sessions || !args.out) quit("usage: node evals/run.mjs --sessions DIR --out DIR [--plan]");
if (join(resolve(args.out), "/").startsWith(REPO)) quit("--out must lie outside this repository: it receives text of your sessions");
const out = resolve(args.out), count = (name) => { const n = Number(args[name]); return Number.isFinite(n) && n > 0 ? n : quit(`--${name} takes a number above zero`); };
const compactions = count("compactions"), checkpoints = [...new Set(args["ask-after"].split(",").map(Number))];
if (checkpoints.some((n) => !Number.isInteger(n) || n < 1 || n > compactions)) quit("--ask-after takes numbers from 1 to --compactions");
const all = armsOf({ ...args, out }), names = args.arms ? args.arms.split(",") : Object.keys(all);
for (const name of names) if (name.startsWith("@")) all[name] = commitArm(name, out);
for (const name of names) if (!all[name]) quit(`no arm ${name}. There are: ${Object.keys(all).join(", ")}${["cheap", "pi-tuck", "eidnara"].includes(name) ? `. This one needs --${name}` : ""}`);
/** Tokens of the messages that stay, by pi's own estimate. */
const KEEP_RECENT = count("keep-recent");

const runtime = await ModelRuntime.create();
if (args.provider) (await import(resolve(args.provider))).default({ registerProvider: (id, config) => runtime.registerProvider(id, config) });
const modelOf = (ref) => { const at = ref.indexOf("/"); return runtime.getModel(ref.slice(0, at), ref.slice(at + 1)) ?? quit(`no model ${ref}`); };
const models = { writer: modelOf(args.writer), agent: modelOf(args.agent), grader: modelOf(args.grader), checker: modelOf(args.checker ?? args.grader), ...(args.cheap && { cheap: modelOf(args.cheap) }) };
const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

let spent = 0;
async function ask(m, system, blocks, reasoning = "medium") {
  for (let attempt = 0; ; attempt++) {
    let refused = false;
    const answer = await runtime.streamSimple(m, { systemPrompt: system, messages: [{ role: "user", content: blocks.map((block) => ({ type: "text", text: block })), timestamp: Date.now() }] }, { reasoning, cacheRetention: "none", maxRetries: 0, onProviderStreamEvent: (event) => { refused ||= refuses(event); } }).result();
    spent += answer.usage?.cost?.total ?? 0;
    // A refusal can end as an answer in words, and no request goes out again behind one.
    if (refused || (await wasStopped(answer))) throw new Error("the provider refused the request");
    if (answer.stopReason === "stop") return answer.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    // A request that a provider stopped for its content is not sent again.
    if (attempt === 6 || !/throttl|too many|timeout|timed out|unavailable|overloaded|network|socket|50\d|429/i.test(answer.errorMessage ?? "") || /filter|policy|safeguard|refus/i.test(answer.errorMessage ?? "")) throw new Error(`${answer.stopReason}: ${answer.errorMessage}`);
    await new Promise((done) => setTimeout(done, 4_000 * 2 ** attempt));
  }
}
/** Asks for JSON. An answer that does not read is asked for once more, so that it does not cost the whole session. */
async function askJson(...request) {
  const said = await ask(...request);
  try {
    return jsonIn(said);
  } catch {
    return jsonIn(await ask(...request));
  }
}
/** Computes a result once and keeps it on disk, so a stopped run continues where it was. */
async function kept(file, compute) {
  if (existsSync(file)) return readJson(file);
  const value = await compute();
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 1));
  renameSync(`${file}.tmp`, file);
  return value;
}
async function pool(items, size, work) {
  const queue = [...items];
  const worker = async () => { for (let item; (item = queue.shift()); ) await work(item); };
  await Promise.all(Array.from({ length: size }, worker));
}

let slots = count("jobs");
const waiting = [];
/** Runs one job of an arm in its own process, whose agent directory holds the settings and the marks of this arm alone. */
async function child(dir, name, job) {
  const file = join(dir, `${name}.json`);
  if (existsSync(file)) {
    const before = readJson(file);
    // A fault may have passed since, so its job runs again. A refused one does not.
    if (before.failure === undefined || before.refused) return before;
    rmSync(file);
  }
  if (slots > 0) slots--;
  else await new Promise((go) => waiting.push(go));
  try {
    const input = join(dir, `${name}.job.json`), agentDir = join(dir, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(input, JSON.stringify({ window: count("window"), keepRecent: KEEP_RECENT, pace: Number(args.pace), agent: args.agent, provider: args.provider && resolve(args.provider), home: process.env.PI_CODING_AGENT_DIR, dir, ...job }));
    // A stop by a provider's filter stays one request here, whatever the settings of the host say.
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_STOPS_STAY: "1", FILTER_RECOVERY_ORDER: "", ...(job.arm.apart && { XDG_DATA_HOME: join(dir, "data"), XDG_CONFIG_HOME: join(dir, "config") }) };
    await new Promise((done, broken) => {
      const run = spawn(process.execPath, [fileURLToPath(new URL("child.mjs", import.meta.url)), input, file], { env, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      run.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4_000); });
      run.on("error", broken);
      run.on("exit", (code) => (code === 0 && existsSync(file) ? done() : broken(new Error(`${name} ended with ${code}: ${stderr.trim().split("\n").slice(0, 12).join(" | ")}`))));
    });
    return readJson(file);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else slots++;
  }
}

const sessions = [];
let skipped = 0;
for (const file of readdirSync(args.sessions, { recursive: true }).filter((f) => f.endsWith(".jsonl")).sort()) {
  if (sessions.length === count("count")) break;
  const { history, future } = loadHistory(join(args.sessions, file), count("max-tokens"));
  if (tokensOf(history) < count("min-tokens")) continue;
  const stretches = split(history, compactions);
  // The session that runs this grows meanwhile, and so do its questions.
  if (stretches.length !== compactions || resolve(join(args.sessions, file)) === process.env.PI_SESSION_FILE || skipped++ < Number(args.skip)) continue;
  sessions.push({ id: `s${String(sessions.length + 1).padStart(2, "0")}`, file, history, future, stretches });
}

/** A rough cost in dollars, from the length of the text and the prices of the models. */
function costOf({ history, stretches }) {
  const M = 1e6, whole = tokensOf(history), upTo = (n) => tokensOf(stretches.slice(0, n).flat()), { writer, agent, grader } = models;
  const runs = Number(args.replicates), variants = 2;
  let sum = checkpoints.reduce((total, n) => total + ((upTo(n) + 40_000) * writer.cost.input + 15_000 * writer.cost.output + upTo(n) * models.checker.cost.input + 8_000 * models.checker.cost.output) / M, 0);
  for (const name of names) {
    const arm = all[name], by = name === "cheap" ? models.cheap : agent, held = arm.config ? Math.min(arm.config.maxChars ?? 150_000, name === "v0.3" ? 150_000 : count("window") * 0.4) / 2.5 : 10_000;
    const context = (n) => (arm.full ? upTo(n) : held + 40_000);
    if (arm.config) sum += (runs * (whole * by.cost.input + compactions * Math.min(held, whole / compactions / 3) * 1.5 * by.cost.output)) / M;
    if (arm.config) sum += (runs * compactions * 0.7 * held * 2 * (by.cost.input + by.cost.output / 4)) / M;
    if (name === "pi") sum += (runs * compactions * (40_000 * by.cost.input + 8_000 * by.cost.output)) / M;
    if (arm.turns) sum += (runs * (whole * agent.cost.cacheWrite + compactions * 3 * context(1) * agent.cost.cacheRead)) / M;
    for (const n of checkpoints) sum += (runs * variants * (context(n) * agent.cost.cacheWrite + 8 * context(n) * agent.cost.cacheRead + 6_000 * agent.cost.output)) / M;
  }
  return sum + (checkpoints.length * 26 * (names.length * runs * variants * 120 * grader.cost.input + 2_000 * grader.cost.output)) / M;
}
console.log(`${sessions.length} sessions, ${compactions} compactions each, questions after ${checkpoints.join(", ")}, a window of ${args.window} tokens`);
for (const name of names) console.log(`  ${name.padEnd(12)} ${all[name].about}`);
for (const each of sessions) console.log(`  ${each.id}  ${tokensOf(each.history)} tokens in ${each.history.length} messages, about $${costOf(each).toFixed(0)}`);
console.log(`Roughly $${sessions.reduce((sum, each) => sum + costOf(each), 0).toFixed(0)} in all, from list prices. It can be off by half in either direction.`);
if (args.plan || sessions.length === 0) process.exit(sessions.length === 0 ? 1 : 0);
mkdirSync(out, { recursive: true });
for (const name of names) if (typeof all[name].extensions === "function") all[name].extensions = all[name].extensions();

const shuffled = (list, seed) => list.map((item, i) => [[...`${seed}${item}${i}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item);

/** Tokens of a history that a model can still read whole beside its instructions and its thinking. */
const READABLE = 760_000;
const QUESTIONS_EACH = 24;

/**
 * Questions at one point of a session. Each quote stands in the history, and at least one of them only ahead of the kept messages.
 * A history that is too long for one request is asked about stretch by stretch, and the stretches behind each of them say whether
 * an answer still holds.
 */
const itemsAt = (dir, { file, future, stretches }, checkpoint) => kept(join(dir, `items-${checkpoint}.json`), async () => {
  const seen = stretches.slice(0, checkpoint), past = seen.flat(), entries = past.map((message, i) => ({ type: "message", id: String(i), message }));
  const first = findCutPoint(entries, 0, entries.length, KEEP_RECENT).firstKeptEntryIndex, all = [...stretches.flat(), ...future];
  const tail = flat(render(past.slice(first))), parts = seen.map((stretch) => flat(render(stretch)));
  const quotes = (item) => (Array.isArray(item.evidence) ? item.evidence : []).map(({ quote }) => flat(String(quote)));
  const lastIn = (quote) => parts.findLastIndex((part) => part.includes(quote));
  const whole = tokensOf(past) <= READABLE;
  let from = 0;
  const pieces = (whole ? [past] : seen).map((messages) => { const start = from; from += messages.length; return { messages, start, end: from }; });
  const each = Math.ceil(QUESTIONS_EACH / pieces.length);
  const written = await Promise.all(pieces.map(async ({ messages, start, end }, piece) => {
    const history = render(messages, start + 1), later = all.slice(end);
    let next = 0;
    while (next < later.length && tokensOf(later.slice(0, next + 1)) < 40_000) next++;
    const raw = await askJson(models.writer, "You write precise, fair tests from source material.", [`<session>\n${history}\n\n===== CUTOFF =====\n\n${render(later.slice(0, next), end + 1)}\n</session>`, QUESTIONS({ first: start + 1, total: end, firstKept: Math.max(start, first) + 1, count: each, keeps: end > first })], "high");
    const held = flat(history);
    const drafts = Object.fromEntries([["questions", "q"], ["constraints", "c"]].map(([name, letter]) => [name, (raw[name] ?? []).map((item, i) => ({ id: `${letter}${piece * 100 + i + 1}`, ...item })).filter((item) => quotes(item).length > 0 && quotes(item).every((quote) => held.includes(quote)))]));
    // How many compactions went over the oldest of the places that an answer rests on.
    drafts.questions = drafts.questions.filter((item) => quotes(item).some((quote) => !tail.includes(quote))).map((item) => ({ ...item, age: checkpoint - Math.min(...quotes(item).map((quote) => Math.max(0, lastIn(quote)))) }));
    let valid = new Set([...drafts.questions, ...drafts.constraints].map(({ id }) => id));
    for (const [index, behind] of [{ messages, start }, ...pieces.slice(piece + 1)].entries()) {
      const { verdicts } = await askJson(models.checker, "You are a strict fact checker.", [`<session>\n${render(behind.messages, behind.start + 1)}\n</session>`, index === 0 ? VERIFY(drafts) : STILL(drafts)], "high");
      const good = new Set(verdicts.filter((v) => v.valid === true).map((v) => v.id));
      valid = new Set([...valid].filter((id) => good.has(id)));
    }
    return { questions: drafts.questions.filter(({ id }) => valid.has(id)), constraints: drafts.constraints.filter(({ id }) => valid.has(id)) };
  }));
  return { file, questions: written.flatMap(({ questions }) => questions), constraints: written.flatMap(({ constraints }) => constraints) };
});

const GROUP = 12;
async function grade(id, items, given) {
  const labels = (seed) => { const list = shuffled(given.map((_, i) => i), id + seed); return Array.from({ length: Math.ceil(list.length / GROUP) }, (_, g) => list.slice(g * GROUP, (g + 1) * GROUP).map((index, i) => [String.fromCharCode(65 + i), index])); };
  const grades = {}, recall = given.map(() => ({}));
  await pool(items.questions, 6, async (q) => {
    const marks = given.map(() => "unknown");
    for (const group of labels(q.id)) {
      const said = await askJson(models.grader, "You grade answers strictly against a reference. You do not know who wrote them.", [GRADE(q, Object.fromEntries(group.map(([letter, i]) => [letter, given[i].answers[q.id] ?? "UNKNOWN"])))]);
      for (const [letter, i] of group) marks[i] = said[letter];
    }
    grades[q.id] = { category: q.category, age: q.age, marks };
  });
  for (const group of items.constraints.length ? labels("recall") : []) {
    const said = await askJson(models.grader, "You grade strictly against a reference. You do not know who wrote the candidates.", [GRADE_RECALL(items.constraints, Object.fromEntries(group.map(([letter, i]) => [letter, given[i].recall])))]);
    for (const [letter, i] of group) recall[i] = said[letter] ?? {};
  }
  return { grades, recall };
}

/** What the report does not count, with its reason. */
const left = [];
/** Errors of extensions, beside results that count. */
const wrong = [];
async function evaluate(session) {
  const { id, stretches } = session, dir = join(out, id);
  mkdirSync(dir, { recursive: true });
  const replays = {}, runs = names.flatMap((arm) => Array.from({ length: count("replicates") }, (_, i) => ({ arm, name: `${arm}-${i + 1}` })));
  const lost = (what) => (error) => { log(id, what, "is left out:", error.message); left.push(`${id} ${what}: ${error.message}`); };
  const replayed = Object.fromEntries(runs.map(({ arm, name }) => {
    const place = join(dir, name.replace(/[^\w.-]+/g, "_"));
    mkdirSync(place, { recursive: true });
    return [name, child(place, "replay", { kind: "replay", name: `${id}-${name}`, arm: all[arm], stretches, checkpoints }).then((result) => {
      log(id, name, "is replayed");
      for (const error of result.errors) {
        log(id, name, "error of an extension:", error);
        wrong.push(`${id} ${name}: ${error}`);
      }
      const gap = missing(result);
      const until = gap?.step ?? Infinity;
      if (all[arm].extensions.length > 0 && result.steps.some(({ step, own }) => step < until && own))
        throw new Error("pi wrote a summary of its own in the place of the arm's extension");
      (replays[arm] ??= []).push(result);
      if (gap) {
        const reason = gap.by === "failed turn" ? gap.failure : `${gap.count > 0 ? "compaction failed" : "no compaction"}: ${gap.failure ?? "pi told no reason"}`;
        lost(`${name}, from stretch ${gap.step} on`)(new Error(reason));
      }
      return { place, until, replay: result };
    }).catch(lost(name))];
  }));
  const points = {};
  /** The answers of one arm at one point, or undefined where its replay did not get there or the history does not fit the model. */
  const answersOf = async ({ arm, name, tools }, items, checkpoint) => {
    const { place, until, replay } = (await replayed[name]) ?? {};
    if (!place || checkpoint >= Math.min(until, replay.until ?? Infinity)) return undefined;
    const held = all[arm].full ? tokensOf(stretches.slice(0, checkpoint).flat()) : 0, room = Math.floor(models.agent.contextWindow * 0.9);
    if (held > room) {
      // The answers with tools and those without are left out together, so one of the two says it.
      if (tools === "none") lost(`${name}, answers after ${checkpoint}`)(new Error(`the history has ${held} tokens, and at most ${room} fit the model`));
      return undefined;
    }
    try {
      const answered = { arm, tools, name, ...(await child(place, `answers-${checkpoint}-${tools}`, { kind: "answer", name: `${id}-${name}`, arm: all[arm], checkpoint, tools: tools === "tools", questions: items.questions, recall: CONSTRAINT_RECALL })) };
      for (const error of answered.errors) {
        log(id, `${name}, answers after ${checkpoint}, ${tools}`, "error of an extension:", error);
        wrong.push(`${id} ${name}, answers after ${checkpoint}, ${tools}: ${error}`);
      }
      if (answered.failure !== undefined) throw new Error(answered.failure);
      return answered;
    } catch (error) {
      // The points go in order, so no later one of this repeat has an answer yet.
      replay.until = checkpoint;
      lost(`${name}, answers after ${checkpoint}, ${tools}`)(error);
      return undefined;
    }
  };
  const measure = async (checkpoint) => {
    const items = await itemsAt(dir, session, checkpoint);
    const given = (await Promise.all(runs.map(async (run) => {
      const none = await answersOf({ ...run, tools: "none" }, items, checkpoint);
      if (!none) return [];
      const tools = await answersOf({ ...run, tools: "tools" }, items, checkpoint);
      return tools ? [none, tools] : [];
    }))).flat();
    given.sort((a, b) => `${a.name}${a.tools}`.localeCompare(`${b.name}${b.tools}`));
    const who = given.map(({ name, tools }) => `${name}-${tools}`);
    // The grades hold for this set of answers, so another set of arms is graded anew.
    const found = await kept(join(dir, `grades-${checkpoint}-${[...who.join()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36)}.json`), () => grade(`${id}-${checkpoint}`, items, given));
    const by = (read) => { const sorted = {}; for (const [i, { arm, tools }] of given.entries()) ((sorted[arm] ??= {})[tools] ??= []).push(read(i)); return sorted; };
    points[checkpoint] = { grades: Object.fromEntries(Object.entries(found.grades).map(([q, { category, age, marks }]) => [q, { category, age, given: by((i) => marks[i]) }])), recall: by((i) => found.recall[i]), answers: by((i) => ({ usage: given[i].usage, context: given[i].context, calls: given[i].calls })) };
    log(id, `after ${checkpoint}:`, items.questions.length, "questions,", items.constraints.length, "constraints");
  };
  for (const checkpoint of checkpoints.toSorted((a, b) => a - b)) await measure(checkpoint);
  if (Object.values(points).every(({ answers }) => Object.keys(answers).length === 0)) throw new Error("no arm has an answer in it");
  return { id, replays, checkpoints: points };
}
const done = [];
const listed = (title, list) => (list.length > 0 ? `\n\n${title}:\n${list.toSorted().map((line) => `  ${line}`).join("\n")}` : "");
await pool(sessions, 2, (session) => evaluate(session).then((result) => done.push(result)).catch((error) => { log(session.id, "is left out:", error.message); left.push(`${session.id}: ${error.message}`); }));
if (done.length === 0) quit("no session came through");
const lines = `${done.length} sessions, ${done.reduce((n, { checkpoints: points }) => n + Object.values(points).reduce((sum, { grades }) => sum + Object.values(grades).filter(({ given }) => Object.keys(given).length > 0).length, 0), 0)} questions\n${report(done, names, Object.keys(CATEGORIES))}${listed("Left out, so the averages of these arms cover less", left)}${listed("Errors of extensions", wrong)}`;
const paid = done.flatMap(({ replays, checkpoints: points }) => [...Object.values(replays).flat().flatMap(({ steps }) => steps.map(({ usage }) => usage.dollars)), ...Object.values(points).flatMap(({ answers }) => Object.values(answers).flatMap((by) => Object.values(by).flat().map(({ usage }) => usage.dollars)))]).reduce((a, b) => a + b, 0);
console.log(`\n${lines}\n\nRecorded for the compactions and the graded answers of the sessions above: $${paid.toFixed(2)}. An answer that failed can have cost more. For questions and grades in this run: $${spent.toFixed(2)}. The turns of the agent in arms with turns are not in this.`);
writeFileSync(join(out, "report.txt"), `${lines}\n`);
