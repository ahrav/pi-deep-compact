// Measures what a compaction keeps, on your own pi sessions.
//   node evals/run.mjs --sessions DIR --out DIR [--count 12] [--min-context 600000] [--writer P/M] [--agent P/M] [--grader P/M]
// Each session is cut at 80% of its largest context and compacted there by pi and by this package. A model writes
// questions from the full history, a second model checks them, the agent model answers from each compacted context,
// and the second model grades the answers without the arms' names. The output holds text of your sessions.
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { buildSessionProjection, convertToLlm, compact, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { foldCompaction } from "../extensions/deep-compact/fold.ts";
import { DEFAULT_CONFIG } from "../extensions/deep-compact/config.ts";
import { refuses, sender, turnStopped } from "../extensions/deep-compact/stops.ts";
import { CONSTRAINT_RECALL, CATEGORIES, GRADE, GRADE_RECALL, QUESTIONS, VERIFY } from "./prompts.mjs";

// Pi does not export the function that picks the span, so the eval loads it by path.
const { prepareCompaction } = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js", import.meta.url).href);

const { values: args } = parseArgs({ options: {
  sessions: { type: "string" }, out: { type: "string" }, count: { type: "string", default: "12" }, "min-context": { type: "string", default: "600000" }, replicates: { type: "string", default: "2" },
  writer: { type: "string", default: "amazon-bedrock/global.anthropic.claude-fable-5-2" }, agent: { type: "string", default: "amazon-bedrock/global.anthropic.claude-opus-5-6" }, "max-chars": { type: "string", default: String(DEFAULT_CONFIG.maxChars) }, grader: { type: "string", default: "amazon-bedrock/global.openai.gpt-6.2-astra" },
} });
if (!args.sessions || !args.out) { console.error("usage: node evals/run.mjs --sessions DIR --out DIR"); process.exit(2); }
const REPO = fileURLToPath(new URL("..", import.meta.url));
if (join(resolve(args.out), "/").startsWith(REPO)) { console.error("--out must lie outside this repository: it receives text of your sessions"); process.exit(2); }

const SETTINGS = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
const runtime = await ModelRuntime.create();
const model = (ref) => { const at = ref.indexOf("/"), found = runtime.getModel(ref.slice(0, at), ref.slice(at + 1)); if (!found) throw new Error(`no model ${ref}`); return found; };
const models = { writer: model(args.writer), agent: model(args.agent), grader: model(args.grader) };

// The AWS client repeats a call that ends with a server error, a provider's refusal in such words too.
process.env.AWS_MAX_ATTEMPTS = "1";
/** The session files of which a provider refused a request. No later run with this --out sends a request of one. */
const REFUSED = join(args.out, "refused.txt");
const current = new AsyncLocalStorage();
/** Ends the process, so that no request goes out behind the refusal: none that is waiting, and no repeat by pi. */
function endRun(file, doubt) {
  let next = doubt ? "It may have been a fault, so the next run tries this session again." : "The next run leaves this session out and goes on with the others.";
  try {
    if (!doubt) appendFileSync(REFUSED, `${file}\n`);
  } catch (error) {
    next = `${REFUSED} could not be written (${error.message}). Take this session out of --sessions, or the next run sends the request again.`;
  }
  console.error(`A provider refused a request of ${file}, and the run ends here. ${next}`);
  process.exit(3);
}
/** The kind of a provider's stop. The test of the extension passes over an answer that names the context window too. */
const stopOf = async (answer) => (await turnStopped([{ type: "message", message: answer }], () => false)) ?? (isContextOverflow(answer) && /content.?filter|polic|safeguard|refus/i.test(answer.errorMessage) ? "closed" : undefined);
// The first call loads a file of the host. No refusal has to wait for that.
await stopOf({ role: "assistant", content: [], stopReason: "error", errorMessage: "none" });
/** Sends each request of the eval, those of pi's own summaries too. */
const stream = (m, context, options = {}) => {
  const file = current.getStore();
  const raw = runtime.streamSimple(m, context, { ...options, onProviderStreamEvent: (event, model) => (refuses(event) ? endRun(file) : options.onProviderStreamEvent?.(event, model)) });
  const result = raw.result.bind(raw);
  raw.result = async () => {
    const answer = await result(), stop = await stopOf(answer);
    return stop ? endRun(file, stop === "doubt") : answer;
  };
  return raw;
};
const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

async function ask(m, system, blocks, { reasoning = "medium", session } = {}) {
  for (let attempt = 0; ; attempt++) {
    const answer = await stream(m, { systemPrompt: system, messages: [{ role: "user", content: blocks.map((text) => ({ type: "text", text })), timestamp: Date.now() }] }, { reasoning, sessionId: session, cacheRetention: session ? "short" : "none" }).result();
    if (answer.stopReason === "stop") return answer.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (attempt === 6 || /too long|validation/i.test(answer.errorMessage ?? "")) throw new Error(`${answer.stopReason}: ${answer.errorMessage}`);
    await new Promise((done) => setTimeout(done, 4_000 * 2 ** attempt));
  }
}
const json = (text) => JSON.parse(text.slice(text.search(/[[{]/), Math.max(text.lastIndexOf("}"), text.lastIndexOf("]")) + 1));
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
/** Computes a result once and keeps it on disk, so a stopped run continues where it was. */
async function kept(file, compute) {
  if (existsSync(file)) return readJson(file);
  const value = await compute();
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 1));
  renameSync(`${file}.tmp`, file);
  return value;
}
async function pool(items, size, work) { const queue = [...items]; await Promise.all(Array.from({ length: size }, async () => { for (let item; (item = queue.shift()); ) await work(item); })); }

const textOf = (content) => (typeof content === "string" ? content : content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : "")).join(""));
/** Full text of messages with their numbers: no truncation and no thinking. */
function render(messages, first = 1) {
  return convertToLlm(messages).flatMap((m, i) => {
    const n = first + i;
    if (m.role === "user") return [`[#${n} User]: ${textOf(m.content)}`];
    if (m.role === "toolResult") return [`[#${n} Tool result]: ${textOf(m.content)}`];
    if (m.role !== "assistant") return [];
    const calls = m.content.filter((b) => b.type === "toolCall").map((b) => `${b.name}(${JSON.stringify(b.arguments)})`);
    const said = textOf(m.content.filter((b) => b.type === "text"));
    return [...(said ? [`[#${n} Assistant]: ${said}`] : []), ...(calls.length ? [`[#${n} Assistant tool calls]: ${calls.join("; ")}`] : [])];
  }).join("\n\n");
}
const visible = (entries) => buildSessionProjection(entries).messages.filter((m) => m.role !== "system");

/** The branch of a session up to its first compaction. */
function loadPath(file) {
  const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((e) => e && e.type !== "session");
  const byId = new Map(entries.map((e) => [e.id, e])), first = entries.find((e) => e.type === "compaction"), path = [];
  for (let e = first ? byId.get(first.parentId) : entries.at(-1); e; e = byId.get(e.parentId)) path.push(e);
  return path.reverse();
}
const context = (e) => (e.type === "message" && e.message.role === "assistant" && e.message.usage?.totalTokens) || 0;
function cutAt(path, tokens) {
  let i = path.findIndex((e) => context(e) >= tokens);
  while (i >= 0 && path[i + 1] && !(path[i + 1].type === "message" && path[i + 1].message.role !== "toolResult")) i++;
  return i;
}

const files = readdirSync(args.sessions, { recursive: true }).filter((f) => f.endsWith(".jsonl")).sort();
const sessions = [];
for (const file of files) {
  if (sessions.length === Number(args.count)) break;
  const path = loadPath(join(args.sessions, file)), peak = path.reduce((most, e) => Math.max(most, context(e)), 0);
  if (peak < Number(args["min-context"])) continue;
  const cut = cutAt(path, Math.min(750_000, peak * 0.8)), before = path.slice(0, cut + 1), preparation = cut > 0 && prepareCompaction(before, SETTINGS);
  if (preparation) sessions.push({ id: `s${String(sessions.length + 1).padStart(2, "0")}`, file, before, after: path.slice(cut + 1), preparation });
}
log(sessions.length, "sessions");

const ARMS = {
  pi: (p) => compact(p, models.agent, undefined, undefined, undefined, undefined, "medium", stream, undefined, { enabled: true, maxRetries: 6, baseDelayMs: 4_000 }),
  "pi-high": (p) => compact(p, models.agent, undefined, undefined, undefined, undefined, "high", stream, undefined, { enabled: true, maxRetries: 6, baseDelayMs: 4_000 }),
  deep: (p) => foldCompaction(p, { model: models.agent, effort: DEFAULT_CONFIG.effort, maxChars: Number(args["max-chars"]), timeLimitMs: DEFAULT_CONFIG.timeLimit * 1_000, stream: sender({ stream, stay: true }) }),
};
const flat = (text) => text.replace(/\s+/g, " ").trim().toLowerCase();
const shuffled = (list, seed) => list.map((item, i) => [[...`${seed}${item}${i}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
const AGENT = "You are the coding agent of the session below, resuming it at its last message. The session text is everything you have: no files, tools or other memory.";

async function evaluate({ id, file, before, after, preparation }) {
  const dir = join(args.out, id);
  mkdirSync(dir, { recursive: true });
  if (existsSync(REFUSED) && readFileSync(REFUSED, "utf8").split("\n").includes(basename(file))) throw new Error("a provider refused a request of this session in an earlier run");
  const all = visible(before), recent = visible(before.slice(before.findIndex((e) => e.id === preparation.firstKeptEntryId)));
  const firstKept = all.length - recent.length + 1, history = render(all), tail = render(recent, firstKept);
  const contexts = { full: history, recent: tail };
  await pool(Object.keys(ARMS).flatMap((arm) => Array.from({ length: Number(args.replicates) }, (_, i) => [arm, i + 1])), 4, async ([arm, n]) => {
    const { summary } = await kept(join(dir, `summary-${arm}-${n}.json`), async () => { const start = Date.now(), r = await ARMS[arm](preparation); return { summary: r.summary, usage: r.usage, ms: Date.now() - start }; });
    contexts[`${arm}-${n}`] = `[Summary of the earlier session]:\n${summary}\n\n${tail}`;
  });
  const items = await kept(join(dir, "items.json"), async () => {
    const raw = json(await ask(models.writer, "You write precise, fair tests from source material.", [`<session>\n${history}\n\n===== CUTOFF =====\n\n${render(visible(after), all.length + 1)}\n</session>`, QUESTIONS({ total: all.length, firstKept })], { reasoning: "high" }));
    const haystack = flat(history);
    const quoted = (list, letter) => list.map((item, i) => ({ id: `${letter}${i + 1}`, ...item })).filter((item) => item.evidence?.length && item.evidence.every((e) => haystack.includes(flat(e.quote))));
    const drafts = { questions: quoted(raw.questions, "q"), constraints: quoted(raw.constraints, "c") };
    const verdicts = json(await ask(models.grader, "You are a strict fact checker.", [`<session>\n${history}\n</session>`, VERIFY(drafts)], { reasoning: "high" })).verdicts;
    const valid = new Set(verdicts.filter((v) => v.valid === true).map((v) => v.id));
    return { file, questions: drafts.questions.filter((q) => valid.has(q.id)), constraints: drafts.constraints.filter((c) => valid.has(c.id)) };
  });
  const answers = {};
  await pool(Object.entries(contexts), 4, async ([arm, text]) => {
    answers[arm] = await kept(join(dir, `answers-${arm}.json`), async () => {
      const block = `<session>\n${text}\n</session>`, session = `deep-compact-eval-${id}-${arm}`, out = { recall: await ask(models.agent, AGENT, [block, CONSTRAINT_RECALL], { session }), answers: {} };
      for (let i = 0; i < items.questions.length; i += 6) {
        const batch = items.questions.slice(i, i + 6).map((q) => `${q.id}: ${q.question}`).join("\n");
        for (const a of json(await ask(models.agent, AGENT, [block, `Answer each question from the session, as of now. Give short, specific answers. If the session does not tell you, answer exactly UNKNOWN; do not guess.\n\n${batch}\n\nReply with JSON only: {"answers":[{"id":"q1","answer":"..."}]}`], { session })).answers) out.answers[a.id] = a.answer;
      }
      return out;
    });
  });
  const arms = Object.keys(contexts), label = (seed) => shuffled(arms, id + seed).map((arm, i) => [String.fromCharCode(65 + i), arm]);
  await kept(join(dir, "grades.json"), async () => {
    const grades = {};
    await pool(items.questions, 6, async (q) => {
      const names = label(q.id), given = json(await ask(models.grader, "You grade answers strictly against a reference. You do not know who wrote them.", [GRADE(q, Object.fromEntries(names.map(([l, arm]) => [l, answers[arm].answers[q.id] ?? "UNKNOWN"])))]));
      grades[q.id] = { category: q.category, ...Object.fromEntries(names.map(([l, arm]) => [arm, given[l]])) };
    });
    const names = label("recall"), recall = items.constraints.length ? json(await ask(models.grader, "You grade strictly against a reference. You do not know who wrote the candidates.", [GRADE_RECALL(items.constraints, Object.fromEntries(names.map(([l, arm]) => [l, answers[arm].recall])))])) : {};
    return { grades, recall: Object.fromEntries(names.map(([l, arm]) => [arm, recall[l] ?? {}])), context: Object.fromEntries(arms.map((arm) => [arm, Math.round(contexts[arm].length / 4)])) };
  });
  log(id, items.questions.length, "questions", items.constraints.length, "constraints");
}
await pool(sessions, 3, (s) => current.run(basename(s.file), () => evaluate(s)).catch((error) => log(s.id, "excluded:", error.message)));

const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length, family = (arm) => arm.replace(/-\d+$/, "");
const done = sessions.map((s) => join(args.out, s.id, "grades.json")).filter(existsSync).map(readJson);
const share = (s, arm, test) => mean(Object.values(s.grades).flatMap((g) => Object.keys(g).filter((a) => family(a) === arm).map((a) => (test(g[a]) ? 1 : 0))));
const recalled = (s, arm) => { const v = Object.keys(s.recall).filter((a) => family(a) === arm).flatMap((a) => Object.values(s.recall[a]).map(Number)); return v.length ? mean(v) : null; };
function interval(differences) {
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const means = Array.from({ length: 10_000 }, () => mean(differences.map(() => differences[Math.floor(random() * differences.length)]))).sort((a, b) => a - b);
  return `${(100 * mean(differences)).toFixed(1)} (95% ${(100 * means[250]).toFixed(1)} to ${(100 * means[9_750]).toFixed(1)})`;
}
if (done.length) {
  console.log(`\n${done.length} sessions, ${done.reduce((n, s) => n + Object.keys(s.grades).length, 0)} questions; categories: ${Object.keys(CATEGORIES).join(", ")}`);
  for (const arm of ["full", ...Object.keys(ARMS), "recent"]) console.log(arm.padEnd(8), "correct", (100 * mean(done.map((s) => share(s, arm, (g) => g === "correct")))).toFixed(1).padStart(5), " wrong", (100 * mean(done.map((s) => share(s, arm, (g) => g === "wrong" || g === "obsolete")))).toFixed(1).padStart(5), " constraints", (100 * mean(done.map((s) => recalled(s, arm)).filter((v) => v !== null))).toFixed(1).padStart(5), " context tokens", Math.round(mean(done.flatMap((s) => Object.keys(s.context).filter((a) => family(a) === arm).map((a) => s.context[a])))));
  for (const base of ["pi", "pi-high"]) {
    console.log(`deep - ${base}, correct:`, interval(done.map((s) => share(s, "deep", (g) => g === "correct") - share(s, base, (g) => g === "correct"))));
    console.log(`deep - ${base}, constraints:`, interval(done.map((s) => [recalled(s, "deep"), recalled(s, base)]).filter(([a]) => a !== null).map(([a, b]) => a - b)));
  }
}
