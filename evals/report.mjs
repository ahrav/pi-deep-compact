// Turns the graded answers and the costs of all sessions into tables.
import { CHECKS } from "./arms.mjs";

const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : Number.NaN);
const AGES = { "1 compaction": (n) => n <= 1, "2 to 4": (n) => n >= 2 && n <= 4, "5 and more": (n) => n >= 5 };
const RULES = ["constraint", "lifted"];
/** The interval comes from the spread between sessions, and one or two of them show next to none. */
const LEAST_SESSIONS = 3;

/** The mean of session differences, with an interval from 10,000 samples of the sessions. */
export function interval(differences) {
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const means = Array.from({ length: 10_000 }, () => mean(differences.map(() => differences[Math.floor(random() * differences.length)]))).sort((a, b) => a - b);
  return [mean(differences), means[250], means[9_750]];
}

/** The first stretch with a failure or a missing compaction. What comes behind it does not count. */
export const missing = ({ steps }) => steps.find(({ by, count, failure }) => failure !== undefined || (by !== undefined && !(count > 0)));
/** The stretches of a replay that count. */
const usable = (replay) => {
  const until = Math.min(missing(replay)?.step ?? Infinity, replay.until ?? Infinity);
  return replay.steps.filter(({ step }) => step < until);
};

/** Give each matched stretch or question the same weight on both sides, even if their counts of runs differ. */
function matchedMeans(groups, value) {
  const both = groups.filter((pair) => pair.every((runs) => runs?.length));
  return [0, 1].map((i) => mean(both.map((pair) => mean(pair[i].map(value)))));
}

/** The two means for a verdict. The tables do not use this restriction. */
function paired(session, arms, name) {
  if (name === "wait" || name === "dollars") {
    const steps = arms.map((arm) => Map.groupBy((session.replays[arm] ?? []).flatMap(usable), ({ step }) => step));
    const groups = [...steps[0]].map(([step, a]) => [a, steps[1].get(step)]);
    return matchedMeans(groups, name === "wait" ? ({ wait }) => wait : ({ usage }) => usage.dollars);
  }
  const tools = name === "correctWithTools" ? "tools" : "none";
  let points = Object.entries(session.checkpoints);
  if (name === "rules") {
    // This check requires the last planned point, not an earlier one with more answers.
    const last = Math.max(...points.map(([n]) => Number(n)));
    points = points.filter(([n]) => Number(n) === last);
  }
  const grades = points.flatMap(([, point]) => Object.values(point.grades));
  const groups = grades.filter(({ category }) => name !== "rules" || RULES.includes(category)).map(({ given }) => arms.map((arm) => given[arm]?.[tools]));
  return matchedMeans(groups, (mark) => Number(mark === "correct")).map((share) => 100 * share);
}

/**
 * The measures of one arm in one session. `session` holds the replays and the grades by checkpoint. Shares are in points of 100,
 * and NaN stands for a measure that this session does not give.
 */
export function measures(session, arm) {
  const last = Math.max(...Object.keys(session.checkpoints).map(Number));
  const graded = (tools, at) => Object.entries(session.checkpoints).filter(([n]) => at === undefined || Number(n) === at).flatMap(([, { grades }]) => Object.values(grades).flatMap(({ category, age, given }) => (given[arm]?.[tools] ?? []).map((grade) => ({ category, age, grade }))));
  const share = (list, test = (grade) => grade === "correct") => 100 * mean(list.map(({ grade }) => (test(grade) ? 1 : 0)));
  const answers = (tools) => Object.values(session.checkpoints).flatMap(({ answers }) => answers[arm]?.[tools] ?? []);
  const steps = session.replays[arm]?.flatMap(usable) ?? [];
  const each = (list, read) => mean(list.map(read));
  const none = graded("none"), end = graded("none", last);
  return {
    correct: share(none), wrong: share(none, (grade) => grade === "wrong" || grade === "obsolete"), correctWithTools: share(graded("tools")),
    rules: share(end.filter(({ category }) => RULES.includes(category))), open: share(end.filter(({ category }) => category === "open_item")),
    reasons: share(end.filter(({ category, age }) => ["decision", "failed_approach"].includes(category) && age >= 2)),
    recall: 100 * mean(Object.values(session.checkpoints).flatMap(({ recall }) => (recall[arm]?.none ?? []).flatMap((marks) => Object.values(marks).map(Number)))),
    context: each(answers("none"), ({ context }) => context), contextAt: Object.fromEntries(Object.entries(session.checkpoints).map(([n, { answers: at }]) => [n, each(at[arm]?.none ?? [], ({ context }) => context)])),
    calls: each(answers("tools"), ({ calls }) => calls), answerDollars: each(answers("none"), ({ usage }) => usage.dollars), answerDollarsWithTools: each(answers("tools"), ({ usage }) => usage.dollars),
    wait: each(steps, ({ wait }) => wait), dollars: each(steps, ({ usage }) => usage.dollars), inputDollars: each(steps, ({ usage }) => usage.inputDollars), laterDollars: each(steps.filter(({ step }) => step > 1), ({ usage }) => usage.dollars),
    ...Object.fromEntries(["input", "cacheRead", "cacheWrite", "output"].map((name) => [name, each(steps, ({ usage }) => usage[name])])),
    summary: each(steps.filter(({ summary }) => summary > 0), ({ summary }) => summary), failures: (session.replays[arm] ?? []).flatMap(({ steps }) => steps).filter(({ failure }) => failure).length,
    byKind: (category, tools = "none") => share(graded(tools).filter((g) => g.category === category)), byAge: (age, tools = "none") => share(graded(tools).filter((g) => AGES[age](g.age))), at: (n, tools = "none") => share(graded(tools, Number(n))),
  };
}

/** Each candidate that is named by its commit is held against version 0.3, with the measures that a change must not make worse. */
const checksOf = (arms) => [...CHECKS, ...arms.filter((arm) => arm.startsWith("@")).map((arm) => ({ arm, base: "v0.3", better: ["wait", "dollars"], keep: ["correct", "correctWithTools", "rules"] }))];
const LABELS = { correct: "answered fully", correctWithTools: "answered fully with tools", rules: "rules after the last compaction", open: "open items after the last compaction", reasons: "old decisions and abandoned approaches", context: "context tokens", dollars: "$ per compaction", inputDollars: "$ of input per compaction", laterDollars: "$ per compaction from the second on", wait: "seconds of waiting" };
const LESS = new Set(["context", "dollars", "inputDollars", "laterDollars", "wait"]);

/** The rows of the report as text. SESSIONS come as `measures` reads them, ARMS in the order to print. */
export function report(sessions, arms, categories) {
  const read = new Map(sessions.map((session) => [session, new Map(arms.map((arm) => [arm, measures(session, arm)]))]));
  const over = (arm, get) => mean(sessions.map((session) => get(read.get(session).get(arm))).filter(Number.isFinite));
  const shown = (value, digits = 0) => (Number.isFinite(value) ? value.toFixed(digits) : "-");
  const table = (title, columns) => {
    const rows = [["", ...columns.map(([name]) => name)], ...arms.map((arm) => [arm, ...columns.map(([, get, digits]) => shown(over(arm, get), digits))]).filter(([, ...cells]) => cells.some((cell) => cell !== "-"))];
    const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
    return [`\n${title}`, ...rows.map((row) => row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join("  "))].join("\n");
  };
  const points = Object.keys(sessions[0]?.checkpoints ?? {});
  const lines = [
    table("Answers, in % (without tools, then with them)", [["correct", (m) => m.correct], ["wrong", (m) => m.wrong], ["rules listed", (m) => m.recall], ...points.map((n) => [`after ${n}`, (m) => m.at(n)]), ["correct, tools", (m) => m.correctWithTools], ...points.map((n) => [`after ${n}, tools`, (m) => m.at(n, "tools")]), ["tool calls", (m) => m.calls, 1]]),
    table("Correct by kind, in %, without tools", categories.map((name) => [name, (m) => m.byKind(name)])),
    table("Correct by the number of compactions since the last word on it, in %, without tools", Object.keys(AGES).map((name) => [name, (m) => m.byAge(name)])),
    table("What one compaction costs (tokens of the provider)", [["waiting, s", (m) => m.wait, 1], ["fresh", (m) => m.input], ["cached", (m) => m.cacheRead], ["written to cache", (m) => m.cacheWrite], ["output", (m) => m.output], ["$", (m) => m.dollars, 3], ["$ of input", (m) => m.inputDollars, 3], ["$ from the 2nd on", (m) => m.laterDollars, 3], ["characters", (m) => m.summary], ["failed", (m) => m.failures, 1]]),
    table("What the agent reads behind it (tokens of the provider)", [["context", (m) => m.context], ...points.map((n) => [`after ${n}`, (m) => m.contextAt[n]]), ["$ of the answers", (m) => m.answerDollars, 3], ["with tools", (m) => m.answerDollarsWithTools, 3]]),
    "\nEach change against its base, as mean of the sessions with a 95% interval",
  ];
  const differ = (arm, base, name) => {
    const pairs = sessions.map((session) => paired(session, [arm, base], name)).filter((pair) => pair.every(Number.isFinite));
    return pairs.length > 0 ? [...interval(pairs.map(([a, b]) => a - b)), pairs.length] : undefined;
  };
  for (const { arm, base, better, keep } of checksOf(arms)) {
    if (!arms.includes(arm) || !arms.includes(base)) continue;
    for (const name of [...better, ...keep]) {
      const found = differ(arm, base, name);
      const digits = /ollars/.test(name) ? 3 : 1;
      if (!found) { lines.push(`${arm} against ${base}: ${LABELS[name]}: no data`); continue; }
      const [middle, low, high, count] = found;
      // An interval that holds zero shows no gain, and a loss of three points must lie outside of it.
      const verdict = count < LEAST_SESSIONS ? `${count} of the ${LEAST_SESSIONS} sessions that a verdict needs` : better.includes(name) ? ((LESS.has(name) ? high < 0 : low > 0) ? "better" : "no gain shown") : low >= -3 ? "kept within 3 points" : high < -3 ? "WORSE by more than 3 points" : "not settled, take more sessions";
      lines.push(`${arm} against ${base}: ${LABELS[name]} ${middle > 0 ? "+" : ""}${middle.toFixed(digits)} (${low.toFixed(digits)} to ${high.toFixed(digits)}): ${verdict}`);
    }
  }
  return lines.join("\n");
}
