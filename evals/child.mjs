// One arm of the eval in a process of its own: node evals/child.mjs JOB.json RESULT.json
// A job of the kind "replay" plays a session stretch by stretch into a real pi session and compacts behind each of them. One of
// the kind "answer" opens a copy of that session and has the agent answer questions.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { jsonIn, readJson, split, tokensOf } from "./history.mjs";
import { watchRequests } from "./requests.mjs";

const [, , jobFile, resultFile] = process.argv;
const job = readJson(jobFile);
const agentDir = process.env.PI_CODING_AGENT_DIR, home = job.home ?? join(homedir(), ".pi/agent");
/** Tokens that a turn of the agent adds, for an arm that works beside it. The way up to a compaction goes in small steps, as real sessions grow. */
const TURN_TOKENS = 40_000;
const NEAR_TOKENS = 60_000;
const NEAR_TURN_TOKENS = 5_000;
const MOST_CALLS = 12;
/** Of the context at the end of a stretch, where pi's threshold stands for an arm with turns. */
const THRESHOLD = 0.97;

mkdirSync(agentDir, { recursive: true });
// A session that answers questions ends behind them, so nothing is written ahead of time there.
if (job.arm.config) writeFileSync(join(agentDir, "deep-compact.json"), JSON.stringify({ ...job.arm.config, ...(job.kind === "answer" && job.arm.config.ahead && { ahead: false }) }));
// The search tools of pi are programs in this directory.
if (existsSync(join(home, "bin")) && !existsSync(join(agentDir, "bin"))) symlinkSync(join(home, "bin"), join(agentDir, "bin"));
// Compaction stays on, since another writer can step aside where it is off. The threshold is out of reach until an arm sets it.
const settings = { compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: job.keepRecent }, cacheWarming: "off" };
const saveSettings = () => writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
saveSettings();

const runtime = await ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: join(home, "models.json"), modelsStorePath: join(home, "models-store.json") });
if (job.provider) (await import(resolve(job.provider))).default({ registerProvider: (id, config) => runtime.registerProvider(id, config) });
const at = job.agent.indexOf("/"), known = runtime.getModel(job.agent.slice(0, at), job.agent.slice(at + 1));
if (!known) throw new Error(`no model ${job.agent}`);
const model = job.arm.full ? known : { ...known, contextWindow: Math.min(known.contextWindow, job.window) };
const errors = [];
const requests = watchRequests(runtime);

/** The agent may read its own session and nothing else: the disk holds the answers, and later states of the work. */
const guard = (dir, allowed) => (pi) => {
  let calls = 0;
  pi.on("tool_call", ({ input }) => {
    if (!allowed) return { block: true, reason: "There are no tools here. Answer from what you have." };
    if (++calls > MOST_CALLS) return { block: true, reason: "No more tool calls. Answer now from what you have." };
    const path = resolve(dir, String(input?.path ?? "."));
    return path === dir || path.startsWith(dir + sep) ? undefined : { block: true, reason: `Only files below ${dir} can be read here.` };
  });
};

async function open(file, dir, { tools }) {
  const settingsManager = SettingsManager.create(dir, agentDir);
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, additionalExtensionPaths: job.arm.extensions, extensionFactories: [{ name: "guard", factory: guard(dir, tools) }], noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await loader.reload();
  const sessionManager = SessionManager.open(file, dir, dir);
  const { session, extensionsResult } = await createAgentSession({ cwd: dir, agentDir, modelRuntime: runtime, model, thinkingLevel: "medium", sessionManager, settingsManager, resourceLoader: loader });
  if (extensionsResult.errors.length > 0) throw new Error(`extension: ${JSON.stringify(extensionsResult.errors)}`);
  await session.bindExtensions({ mode: "print", onError: ({ extensionPath, event, error }) => errors.push(`${extensionPath}, ${event}: ${error}`) });
  // Bedrock refuses a conversation with tool calls where no tool is defined, so the tools stay in each request, and `guard` refuses the calls.
  session.setActiveToolsByName(session.getAllTools().map(({ name }) => name).filter((name) => !["bash", "powershell", "edit", "write"].includes(name)));
  return { session, sessionManager, settingsManager };
}
const FIELDS = ["input", "cacheRead", "cacheWrite", "output"];
const add = (sum, usage) => ({ ...Object.fromEntries(FIELDS.map((name) => [name, (sum[name] ?? 0) + (usage?.[name] ?? 0)])), dollars: (sum.dollars ?? 0) + (usage?.cost?.total ?? 0), inputDollars: (sum.inputDollars ?? 0) + (usage?.cost ? usage.cost.total - usage.cost.output : 0) });
const close = async (session) => { await session.extensionRunner?.emit?.({ type: "session_shutdown", reason: "quit" }); session.dispose(); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A stretch as the turns that bring it: large ones on the far part of the way, and small ones on the last NEAR_TOKENS. */
function approach(stretch) {
  let at = stretch.length;
  while (at > 0 && (tokensOf(stretch.slice(at - 1)) <= NEAR_TOKENS || stretch[at]?.role === "toolResult")) at--;
  const parts = (messages, size) => (messages.length ? split(messages, Math.max(1, Math.ceil(tokensOf(messages) / size))) : []);
  return [parts(stretch.slice(0, at), TURN_TOKENS), parts(stretch.slice(at), NEAR_TURN_TOKENS)];
}

async function replay() {
  const { dir, stretches, checkpoints, pace } = job;
  const place = join(dir, "work"), file = join(place, "session.jsonl"), id = `replay-${job.name}`;
  rmSync(place, { recursive: true, force: true });
  mkdirSync(place, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: place })}\n`);
  const { session, sessionManager, settingsManager } = await open(file, place, { tools: true });
  const steps = [];
  let started = 0, waited = 0, failure, said;
  session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") said = event.message;
    if (event.type === "compaction_start") started = Date.now();
    if (event.type === "compaction_end") {
      waited += Date.now() - started;
      // A cancel is no failure: an extension that folds the session itself answers so, and the command asks it once more.
      if (event.errorMessage) {
        failure ??= event.errorMessage;
        requests.fail(event.errorMessage);
      }
    }
  });
  const lastUse = () => { const m = session.messages.at(-1); return m?.role === "assistant" && m.stopReason === "stop" ? m.usage.input + m.usage.cacheRead + m.usage.cacheWrite + m.usage.output : 0; };
  const setThreshold = (tokens) => {
    settings.compaction.reserveTokens = Math.max(1, model.contextWindow - Math.floor(tokens * THRESHOLD));
    saveSettings();
    settingsManager.applyOverrides({ compaction: settings.compaction });
  };
  let sent = 0;
  // Behind a failure the session no longer has as many compactions as its place says, so the replay ends there.
  stretches: for (const [index, stretch] of stretches.entries()) {
    const from = sessionManager.getEntries().length;
    const behind = () => sessionManager.getEntries().slice(from).filter(({ type }) => type === "compaction");
    const paid = () => sessionManager.getEntries().slice(from).filter(({ type }) => type === "compaction" || type === "usage").reduce((sum, entry) => add(sum, entry.usage), add({}));
    waited = 0;
    failure = undefined;
    const [far, near] = job.arm.turns && !job.arm.full ? approach(stretch) : [[stretch], []];
    const text = [...far, ...near];
    const now = () => tokensOf(sessionManager.buildSessionProjection().messages.filter(({ role }) => role !== "system"));
    if (job.arm.turns) setThreshold(now() + tokensOf(stretch));
    for (const [turn, part] of text.entries()) {
      for (const message of part) sessionManager.appendMessage(message);
      if (!job.arm.turns) continue;
      // The agent worked for a time between two of its turns, and the notes are written in that time.
      const gap = (part.at(-1)?.timestamp ?? 0) - (part[0]?.timestamp ?? 0);
      // Nothing is written on the far part of the way, so there is nothing to wait for.
      if (sent++ > 0 && turn >= far.length) await sleep(Math.min(Math.max(gap, 0), pace * 1_000));
      said = undefined;
      let reason;
      try {
        await session.prompt("Reply with the word OK and nothing else. Call no tool.");
        await session.waitForIdle?.();
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      if (failure !== undefined) break;
      if (said?.stopReason !== "stop") reason ??= said?.errorMessage ?? said?.stopReason ?? "no answer";
      else if (!said.content.some((part) => part.type === "text" && part.text.trim())) reason ??= "no answer text";
      if (reason !== undefined) {
        failure = `turn ${turn + 1} of ${text.length} failed: ${reason}`;
        steps.push({ step: index + 1, by: "failed turn", wait: waited / 1_000, usage: paid(), summary: 0, count: 0, failure });
        break stretches;
      }
      // The provider's count takes the place of the estimate, also for the text that is still to come. It is taken again up to the
      // last part of the way, so that the threshold stands at the end of the stretch. One that stands too early leaves more words to this arm.
      const counted = lastUse();
      if (turn <= far.length && counted > 0 && behind().length === 0) setThreshold(counted + tokensOf(text.slice(turn + 1).flat()) * (counted / Math.max(1, now())));
    }
    let by = failure !== undefined ? "threshold" : behind().length > 0 ? (waited > 0 ? "threshold" : "end of a turn") : undefined;
    if (!by && !job.arm.full) {
      by = "command";
      const start = Date.now();
      try {
        await session.compact();
      } catch (error) {
        failure ??= error instanceof Error ? error.message : String(error);
      }
      waited = Date.now() - start;
    }
    // An extension can hide a refused request behind a summary of its own.
    failure ??= requests.reason();
    const compaction = behind().at(-1);
    steps.push({ step: index + 1, by, wait: waited / 1_000, usage: paid(), summary: compaction?.summary.length ?? 0, count: behind().length, own: compaction ? compaction.fromHook !== true : undefined, failure });
    // pi names a reason wherever the command brings no compaction.
    if (failure !== undefined) break;
    if (checkpoints.includes(index + 1)) copyFileSync(file, join(dir, `after-${index + 1}.jsonl`));
  }
  await close(session);
  return { steps, errors };
}

async function answer() {
  const { dir, checkpoint, tools, questions, recall } = job;
  const source = join(dir, `after-${checkpoint}.jsonl`), former = JSON.stringify(join(dir, "work", "session.jsonl")).slice(1, -1);
  const out = { answers: {}, usage: add({}), context: 0, calls: 0 };
  let copies = 0;
  /** Each prompt goes to a fresh copy of the session, which stands where its summary says. */
  const ask = async (prompt, read) => {
    const place = join(dir, `ask-${checkpoint}-${tools ? "tools" : "none"}-${++copies}`), file = join(place, "session.jsonl");
    rmSync(place, { recursive: true, force: true });
    mkdirSync(place, { recursive: true });
    writeFileSync(file, readFileSync(source, "utf8").replaceAll(former, JSON.stringify(file).slice(1, -1)));
    const { session } = await open(file, place, { tools });
    try {
      let last;
      session.subscribe((event) => {
        if (event.type === "message_end" && event.message.role === "assistant") last = event.message;
        if (event.type === "compaction_end" && event.errorMessage) requests.fail(event.errorMessage);
      });
      const known = session.messages.length;
      for (let attempt = 0; ; attempt++) {
        last = undefined;
        await session.prompt(attempt === 0 ? prompt : "Reply with the JSON only.");
        await session.waitForIdle?.();
        if (requests.reason() !== undefined) throw new Error(requests.reason());
        if (!last) throw new Error("no answer");
        if (last.stopReason !== "stop") throw new Error(last.errorMessage ?? last.stopReason);
        const text = last.content.map((b) => (b.type === "text" ? b.text : "")).join("");
        if (!text.trim()) throw new Error("no answer text");
        const said = session.messages.slice(known).filter(({ role }) => role === "assistant");
        try {
          read(text);
        } catch (error) {
          if (attempt === 0) continue;
          throw error;
        }
        for (const { usage, content } of said) {
          out.usage = add(out.usage, usage);
          out.calls += content.filter(({ type }) => type === "toolCall").length;
        }
        const first = said[0]?.usage;
        out.context = Math.max(out.context, (first?.input ?? 0) + (first?.cacheRead ?? 0) + (first?.cacheWrite ?? 0));
        return;
      }
    } finally {
      await close(session);
      rmSync(place, { recursive: true, force: true });
    }
  };
  const how = tools ? "You may use your tools to look something up in this session." : "The session is everything you have. Call no tool.";
  await ask(`Stop the work here. ${how} ${recall}`, (text) => { out.recall = text; });
  for (let i = 0; i < questions.length; i += 6) {
    const batch = questions.slice(i, i + 6).map((q) => `${q.id}: ${q.question}`).join("\n");
    await ask(`Stop the work here and answer each question from this session, as of now. ${how} Give short, specific answers. If the session does not tell you, answer exactly UNKNOWN; do not guess.\n\n${batch}\n\nReply with JSON only: {"answers":[{"id":"q1","answer":"..."}]}`, (text) => { for (const a of jsonIn(text).answers) out.answers[a.id] = String(a.answer); });
  }
  return { ...out, errors };
}

const result = await (job.kind === "replay" ? replay() : answer().catch((error) => ({ failure: error instanceof Error ? error.message : String(error), refused: requests.refused(), errors })));
writeFileSync(`${resultFile}.tmp`, JSON.stringify(result, null, 1));
renameSync(`${resultFile}.tmp`, resultFile);
process.exit(0);
