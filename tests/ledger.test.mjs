import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { assistant, files, MODEL, preparation, promptOf, result, scriptedStream, user } from "./support.mjs";
import { foldCompaction, joinParts } from "../extensions/deep-compact/fold.ts";
import { ledgerAsPart, linesOf, listLedger, openLedger, printLedger, takeChanges } from "../extensions/deep-compact/ledger.ts";

const rule = (name, text) => ({ kind: "rule", name, text });
const NO_PUSH = rule("no-push", "Never push to main.");
const NEXT = { kind: "open", name: "flaky-login", text: "The login test fails one time in ten." };
const DB = { kind: "decision", name: "sqlite", text: "SQLite holds the queue, since one host runs it. Redis was dropped for its extra service." };

/** Runs the ledger section TEXT over a ledger. */
function change(before, text, messages = [user("go on")], cut = false) {
  const ledger = openLedger(before);
  ledger.apply(takeChanges(`## Ledger\n${text}`, cut).changes, messages);
  return { lines: ledger.lines(), closed: ledger.closed() };
}

test("lines are added under their names, and each kind reads in the forms that a model writes", () => {
  const { lines } = change([], "- add rule [no-push]: Never push to main.\n* Add Decision [SQLite] SQLite holds the queue.\nadd open [flaky login] : The login test fails.\n- none\n- add rule [x]:\n- add wish [y]: no kind\nsome words");
  assert.deepEqual(lines, [NO_PUSH, { kind: "decision", name: "sqlite", text: "SQLite holds the queue." }, { kind: "open", name: "flaky-login", text: "The login test fails." }]);
});

test("the ledger section leaves the notes, wherever it stands, and the other sections stay byte for byte", () => {
  const rest = "## Goal\n- one\n\n## Progress\n- add rule [x]: no ledger line";
  for (const text of [`## Ledger\n- add rule [no-push]: Never push to main.\n\n${rest}`, rest.replace("## Progress", "## Ledger\n- add rule [no-push]: Never push to main.\n\n## Progress"), `${rest}\n\n## Ledger\n- add rule [no-push]: Never push to main.`]) {
    const { changes, body } = takeChanges(text, false);
    assert.equal(changes.length, 1);
    assert.equal(body.replace(/\n{2,}/g, "\n\n"), rest);
  }
  assert.deepEqual(takeChanges(rest, false), { changes: [], body: rest });
});

test("the last line of a section that the time limit cut does not count", () => {
  const text = "- add rule [a]: Keep the port at 8080.\n- add rule [b]: Never delete the back";
  assert.equal(change([], text, undefined, true).lines.length, 1);
  assert.equal(change([], text).lines.length, 2);
  assert.equal(takeChanges(`## Ledger\n${text}\n\n## Goal\n- ha`, true).changes.length, 2);
});

test("a rule closes only with words of the user, and an open item or a decision with any words of the session", () => {
  const said = [user("Fine.\nYou can push   to main now."), assistant("All 14 tests pass. We may push to main now. Redis it is."), result("ok 14 - login")];
  const by = (line, quote) => change([line], `- close [${line.name}]: "${quote}"`, said);
  assert.deepEqual(by(NO_PUSH, "you can push to main now."), { lines: [], closed: [{ ...NO_PUSH, by: "you can push to main now." }] });
  for (const quote of ["We may push to main now", "you are free to push", "ok", "Fine.", "ok 14 - login"]) assert.deepEqual(by(NO_PUSH, quote), { lines: [NO_PUSH], closed: [] }, quote);
  assert.deepEqual(by(NEXT, "ok 14 - login").lines, []);
  assert.deepEqual(by(DB, "Redis it is.").lines, []);
  assert.deepEqual(by(NEXT, "ok 15 - login").lines, [NEXT]);
});

test("a replaced line gives its name to the new one, and with no true quote both stand", () => {
  const said = [user("From now on push to feature branches, never to main or release.")];
  const now = rule("no-push", "Push to feature branches alone.");
  assert.deepEqual(change([NO_PUSH, NEXT], '- replace [no-push]: Push to feature branches alone. <= "From now on push to feature branches"', said), { lines: [NEXT, now], closed: [{ ...NO_PUSH, by: "From now on push to feature branches" }] });
  assert.deepEqual(change([NO_PUSH], '- replace [no-push]: Push to feature branches alone. <= "push whenever you like"', said), { lines: [NO_PUSH, { ...now, name: "no-push-2" }], closed: [] });
  assert.deepEqual(change([], '- replace [no-push]: Push to feature branches alone. <= "From now on"', said).lines, [now]);
});

test("what a stretch lifts and the ledger does not hold yet stands behind it, and closes the older line next time", () => {
  const ledger = openLedger([]);
  ledger.apply(takeChanges("## Ledger\n- add rule [never-push]: Never push to main.", false).changes, [user("never push to main")]);
  // The second stretch did not see that line, and guesses a name for it.
  ledger.apply(takeChanges('## Ledger\n- close [push-ban]: "you can push to main now"', false).changes, [user("you can push to main now")]);
  const [first, second] = ledger.lines();
  assert.equal(first.text, NO_PUSH.text);
  assert.match(second.text, /^No longer in force: push-ban\..*"you can push to main now"/);
  assert.deepEqual(change(ledger.lines(), '- close [never-push]: "you can push to main now"').lines, [second]);
  // An older line does not speak for a later one.
  assert.equal(change([second, first], '- close [never-push]: "you can push to main now"').lines.length, 2);
});

test("a line that stands already is not added again, and a second one under its name gets a name of its own", () => {
  assert.deepEqual(change([NO_PUSH], "- add rule [push-ban]: never  push to main.").lines, [NO_PUSH]);
  assert.deepEqual(change([NO_PUSH], "- add rule [no-push]: Never push to release.").lines, [NO_PUSH, rule("no-push-2", "Never push to release.")]);
});

test("whatever a model writes, a line keeps its words until it is closed with words that stand there", () => {
  const name = fc.constantFrom("a", "b", "c", "d"), words = fc.constantFrom("alpha beta gamma", "delta epsilon", "zeta eta theta", "short", "");
  const step = fc.oneof(
    fc.tuple(fc.constantFrom("rule", "decision", "open"), name, words).map(([kind, n, w]) => `- add ${kind} [${n}]: ${w}`),
    fc.tuple(name, words).map(([n, w]) => `- close [${n}]: "${w}"`),
    fc.tuple(name, words, words).map(([n, t, w]) => `- replace [${n}]: ${t} <= "${w}"`),
    fc.string({ maxLength: 40 }),
  );
  const round = fc.record({ steps: fc.array(step, { maxLength: 12 }), user: words, other: words });
  fc.assert(fc.property(fc.array(round, { maxLength: 6 }), (rounds) => {
    let lines = [];
    for (const { steps, user: said, other } of rounds) {
      const before = lines;
      const next = change(before, steps.join("\n"), [user(said), assistant(other)]);
      lines = [...next.lines];
      const same = (a) => (b) => a.kind === b.kind && a.name === b.name && a.text === b.text;
      for (const line of before) assert.ok(lines.some(same(line)) || next.closed.some(same(line)), JSON.stringify(line));
      for (const { kind, by } of next.closed) {
        const later = [...before, ...lines, ...next.closed].some(({ text }) => text.includes(by));
        assert.ok(by.length >= 8 && (said.includes(by) || later || (kind !== "rule" && other.includes(by))), by);
      }
      assert.equal(new Set(lines.map((line) => line.name)).size, lines.length);
      assert.deepEqual(linesOf(JSON.parse(JSON.stringify(lines))), lines);
    }
  }), { numRuns: 500 });
});

test("a printed ledger holds its bound, gives rules the room first, and says what it leaves out", () => {
  assert.equal(printLedger([], 100, "x"), "");
  const all = printLedger([NO_PUSH, NEXT, DB], 5_000, "There.");
  for (const line of [NO_PUSH, NEXT, DB]) assert.ok(all.includes(`- [${line.name}] ${line.text}`));
  assert.ok(!all.includes("did not fit"));
  const many = (kind, n) => Array.from({ length: n }, (_, i) => ({ kind, name: `${kind}-${i}`, text: `${kind} number ${i} ${"w".repeat(60)}` }));
  const lines = [...many("decision", 60), ...many("open", 60), ...many("rule", 60)];
  for (const limit of [300, 1_000, 6_000, 9_000, 12_000]) {
    const text = printLedger(lines, limit, "They stand in /s.jsonl.");
    assert.ok(text.length <= limit, `${text.length} > ${limit}`);
    assert.match(text, /did not fit here and still hold\. They stand in \/s\.jsonl\./);
    const shown = (kind) => lines.filter((line) => line.kind === kind && text.includes(`] ${line.text}`)).length;
    if (shown("open")) assert.equal(shown("rule"), 60);
    if (shown("decision")) assert.equal(shown("open"), 60);
    if (limit >= 1_000) assert.ok(text.includes("rule number 59 "));
  }
});

const HEAD = "## Goal\n- go\n\n## Constraints & Preferences\n- See the ledger.";
const options = (stream, more = {}) => ({ model: MODEL, effort: "high", maxChars: 40_000, timeLimitMs: 60_000, stream, sessionFile: "/s/x.jsonl", ...more });
const big = (text) => user(`${text} ${"x".repeat(150_000)}`);

test("a compaction with a ledger shows each writer the lines, keeps their words and stores them beside the parts", async () => {
  const { stream, requests } = scriptedStream((_, prompt) => (prompt.includes("[User]: ONE") ? `## Ledger\n- add rule [ports]: Use port 8080 alone.\n\n${HEAD}` : `## Ledger\n- close [no-push]: "you can push now, all is fine"\n\n${HEAD}`));
  const out = await foldCompaction(preparation([big("ONE"), big("TWO you can push now, all is fine")], { fileOps: files(["r.md"]) }), options(stream, { ledger: [NO_PUSH, NEXT], earlier: ["## Goal\n- before"] }));
  for (const { prompt } of requests) assert.ok(prompt.includes(listLedger([NO_PUSH, NEXT])) && prompt.includes("Keep the rules of the work complete.") && !prompt.includes("When a previous summary is given"));
  const ports = rule("ports", "Use port 8080 alone.");
  assert.deepEqual(out.details.ledger, [NEXT, ports]);
  assert.deepEqual(out.details.closed.map(({ name }) => name), ["no-push"]);
  assert.deepEqual(out.details.parts, ["## Goal\n- before", HEAD, HEAD]);
  assert.equal(out.summary, `${printLedger([NEXT, ports], 16_000, "")}\n\n---\n\n${joinParts(out.details.parts)}\n\n<read-files>\nr.md\n</read-files>`);
});

test("without a ledger nothing of it is asked for or stored", async () => {
  const { stream, requests } = scriptedStream([HEAD]);
  const out = await foldCompaction(preparation([user("a")]), options(stream));
  assert.ok(requests[0].prompt.includes("When a previous summary is given") && !/ledger/i.test(requests[0].prompt));
  assert.deepEqual(Object.keys(out.details), ["readFiles", "modifiedFiles", "parts"]);
});

test("a long ledger leaves the summary inside its limit, and each line stays in what is stored", async () => {
  const lines = Array.from({ length: 900 }, (_, i) => rule(`rule-${i}`, `Rule ${i} ${"holds on ".repeat(8)}`.trim()));
  const old = `## Progress\n${"- an old line\n".repeat(4_000)}`;
  const { stream, requests } = scriptedStream((_, prompt) => (prompt.startsWith("<checkpoint>") ? "## Goal\n- short" : `## Ledger\n- none\n\n## Progress\n${"- a line of the notes\n".repeat(2_000)}`));
  const out = await foldCompaction(preparation([user("a")]), options(stream, { ledger: lines, earlier: [old] }));
  assert.ok(out.summary.length <= 40_000 && out.summary.length > 36_000, String(out.summary.length));
  assert.deepEqual(out.details.ledger, lines);
  assert.match(out.summary, /\[\d+ older lines of this kind \(rule\) did not fit here and still hold\. They stand in \/s\/x\.jsonl/);
  assert.ok(out.summary.includes("[rule-899]") && out.summary.includes("a line of the notes"));
  // The writers that shorten see the ledger, so that they leave out what it says.
  assert.ok(promptOf(requests.at(-1).context).includes('<notes label="the ledger">'));
});

test("the ledger as a part puts its lines under the headings of a summary", () => {
  assert.equal(ledgerAsPart([NO_PUSH, NEXT, DB]), `## Constraints & Preferences\n- ${NO_PUSH.text}\n\n## Key Decisions\n- ${DB.text}\n\n## Next Steps\n- ${NEXT.text}`);
});
