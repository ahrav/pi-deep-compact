import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { MODEL, preparation, scriptedStream, user } from "./support.mjs";
import { age, itemsOf, keptIn, LEFT_OUT, levelsOf, partsOf, takeShorter } from "../extensions/deep-compact/aging.ts";
import { joinParts } from "../extensions/deep-compact/fold.ts";
import deepCompact from "../extensions/deep-compact/index.ts";

const kept = (id, sizes) => ({ id, from: "a", to: "b", levels: sizes.map((size, level) => `${id}/${level} ${"x".repeat(size)}`) });
const full = (note) => ({ note, level: 0, text: note.levels[0] });
const leftOut = (gone) => `left out: ${gone.map(({ id }) => id).join(" ")}`;

test("the shorter versions leave the note, and one that was cut does not count", () => {
  const note = "## Goal\n- one\n\n## Progress\n- <shorter> is a tag";
  const both = "<shorter>\n## Goal\n- short\n</shorter>\n\n<shortest>\n- s\n</shortest>";
  assert.deepEqual(takeShorter(`${note}\n\n${both}`), { text: note, shorter: ["## Goal\n- short", "- s"] });
  assert.deepEqual(takeShorter(`${both}\n\n${note}`), { text: note, shorter: ["## Goal\n- short", "- s"] });
  assert.deepEqual(takeShorter(`${note}\n\n<shorter>\n## Goal\n- sho`), { text: note, shorter: [undefined, undefined] });
  assert.deepEqual(takeShorter(`${note}\n\n<shorter>\n## Goal\n- short\n</shorter>\n<shortest>\n- `), { text: note, shorter: ["## Goal\n- short", undefined] });
  assert.deepEqual(takeShorter(note), { text: note, shorter: [undefined, undefined] });
});

test("a version that is missing or too long is cut from the one ahead of it", () => {
  const note = `## Goal\n${"- a goal line\n".repeat(200)}\n## Progress\n${"- a line of progress\n".repeat(400)}`.trim();
  const levels = levelsOf(note);
  assert.equal(levels.length, LEFT_OUT);
  assert.ok(levels[1].length <= note.length / 4 && levels[1].length > note.length / 5, String(levels[1].length));
  assert.ok(levels[2].length <= note.length / 16 && levels[2].includes("## Progress"));
  assert.deepEqual(levelsOf(note, ["- short", "- s"]), [note, "- short", "- s"]);
  assert.equal(levelsOf("- tiny", ["- longer than the note"])[1], "- tiny");
});

test("notes step down the oldest first, and no step parts a note from the versions it came with", () => {
  const sizes = fc.array(fc.tuple(fc.integer({ min: 40, max: 400 }), fc.integer({ min: 10, max: 40 }), fc.integer({ min: 0, max: 10 })), { minLength: 1, maxLength: 12 });
  fc.assert(fc.property(sizes, fc.array(fc.integer({ min: 0, max: 5_000 }), { minLength: 1, maxLength: 6 }), (list, rooms) => {
    let items = list.map((each, i) => full(kept(`n${i}`, each)));
    for (const room of rooms) {
      const fits = (some) => joinParts(partsOf(some, leftOut).parts).length <= room;
      const next = age(items, fits);
      assert.ok(fits(next) || next.every(({ level }) => level === LEFT_OUT));
      if (fits(items)) assert.deepEqual(next, items);
      for (const [i, item] of next.entries()) {
        assert.equal(item.note, items[i].note);
        assert.ok(item.level >= items[i].level);
        assert.equal(item.text, item.note.levels[item.level] ?? "");
        if (i > 0) assert.ok(item.level <= next[i - 1].level, "an older note is never longer than a newer one");
      }
      items = next;
    }
  }));
});

test("the parts lead back to their notes, and what does not resolve stays as text", () => {
  const notes = Array.from({ length: 4 }, (_, i) => kept(`1.${i + 1}`, [30, 10, 5]));
  const items = [{ note: notes[0], level: LEFT_OUT, text: "" }, { note: notes[1], level: LEFT_OUT, text: "" }, { note: notes[2], level: 2, text: notes[2].levels[2] }, { text: "of another writer", level: 0 }, full(notes[3])];
  const { parts, shown } = partsOf(items, leftOut);
  assert.deepEqual(parts, ["left out: 1.1 1.2", notes[2].levels[2], "of another writer", notes[3].levels[0]]);
  const held = keptIn([{ notes: notes.slice(0, 3) }, undefined, { notes: "x" }, JSON.parse(JSON.stringify({ notes: [notes[3], { id: "9.9", levels: [] }, null, { id: 4, levels: ["x"] }] }))]);
  assert.deepEqual(itemsOf(parts, JSON.parse(JSON.stringify(shown)), held), items);
  const text = (list) => list.map((part) => ({ text: part, level: 0 }));
  for (const odd of [undefined, "x", [], shown.slice(1), [5, 5, 5, 5], shown.map((each) => each && { ...each, ids: ["7.7"] })]) assert.deepEqual(itemsOf(parts, odd, held), text(parts));
});

const HEADINGS = ["## Goal", "## Constraints & Preferences", "## Progress", "## Key Decisions", "## Next Steps", "## Critical Context"];
const sized = (label, chars) => HEADINGS.map((heading) => `${heading}\n${`- ${label} in ${heading.slice(3)}\n`.repeat(Math.ceil(chars / 6 / (label.length + heading.length + 4)))}`).join("\n");
/** Runs compactions one behind the other through the extension, each on what the last ones left in the branch. */
function chain(config, entries = []) {
  process.env.PI_CODING_AGENT_DIR = process.env.HOME = mkdtempSync(join(tmpdir(), "deep-compact-"));
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "deep-compact.json"), JSON.stringify(config));
  let handler;
  deepCompact({ on: (_name, given) => { handler = given; }, events: { on: () => {}, emit: () => {} }, appendEntry: () => {} });
  const compact = async (messages, answer) => {
    const { stream, requests } = scriptedStream(answer);
    const ctx = { model: MODEL, cwd: tmpdir(), sessionManager: { getSessionFile: () => "/s/x.jsonl", getEntries: () => [], getCwd: () => tmpdir(), getHeader: () => null }, ui: { notify: () => {}, setStatus: () => {} }, modelRegistry: { find: () => undefined, getAvailable: () => [], streamSimple: stream } };
    const { compaction } = await handler({ preparation: preparation(messages, { previousSummary: entries.at(-1)?.summary }), branchEntries: [...entries], signal: new AbortController().signal, reason: "manual" }, ctx);
    const { summary } = compaction;
    // pi writes the entry to a file and reads it again.
    entries.push(JSON.parse(JSON.stringify({ type: "compaction", ...compaction, summary })));
    return { summary, details: entries.at(-1).details, requests };
  };
  return { compact, entries };
}
const big = (label) => user(`${label} ${"x".repeat(150_000)}`);
const labelOf = (prompt) => /\[User\]: (\w+) /.exec(prompt)?.[1];

test("over twelve compactions old notes step down with no request that shortens, and each text is the one that was written with its note", async () => {
  const { compact, entries } = chain({ aging: true, maxChars: 30_000 });
  const answer = (_, prompt) => { const label = labelOf(prompt); return `${sized(`${label} full`, 8_000)}\n\n<shorter>\n${sized(`${label} short`, 1_900)}\n</shorter>\n\n<shortest>\n- ${label} brief\n</shortest>`; };
  for (let round = 1; round <= 12; round++) {
    const { summary, details, requests } = await compact([big(`r${round}a`), big(`r${round}b`)], answer);
    assert.equal(requests.length, 2, "a compaction sends its notes and nothing else");
    assert.ok(requests.every(({ prompt }) => /at most \d+ words\.\n- Put one between <shortest>/.test(prompt)));
    assert.ok(summary.length <= 30_000 && summary.length > (round > 2 ? 24_000 : 0), `${round}: ${summary.length}`);
    assert.deepEqual(details.parts.slice(-2), details.notes.map(({ levels }) => levels[0]));
    const held = keptIn(entries.map((entry) => entry.details));
    assert.equal(details.shown.length, details.parts.length);
    for (const [i, { ids, level }] of details.shown.entries()) if (level < LEFT_OUT) assert.equal(details.parts[i], held.get(ids[0]).levels[level]);
    // Each note of the session is shown or named, in its order.
    assert.deepEqual(details.shown.flatMap(({ ids }) => ids), Array.from({ length: 2 * round }, (_, i) => `${Math.floor(i / 2) + 1}.${(i % 2) + 1}`));
    if (round === 12) {
      assert.ok(summary.includes("r11a short") && summary.includes("[Notes 11.1 on the messages from") && !summary.includes("r11a full"));
      assert.match(summary, /r\da brief|older stretches are left out here for length: 1\.1 to /);
    }
  }
});

test("a part from before the switch is shortened by the model once, and ages from then on", async () => {
  const old = sized("before", 60_000);
  const { compact, entries } = chain({ aging: true, maxChars: 30_000 }, [{ type: "compaction", summary: old, details: { readFiles: [], modifiedFiles: [], parts: [old] }, fromHook: true }]);
  const asked = (prompt) => HEADINGS.filter((heading) => prompt.split("Other writers write")[0].split("in this order:")[1].includes(heading));
  let shortened = 0;
  for (let round = 2; round <= 8; round++) {
    const { summary, details } = await compact([big(`r${round}a`), big(`r${round}b`)], (_, prompt) => {
      if (!prompt.startsWith("<checkpoint>")) return sized(`${labelOf(prompt)} full`, 8_000);
      shortened++;
      return asked(prompt).map((heading) => `${heading}\n${"- before, in short\n".repeat(40)}`).join("\n");
    });
    assert.ok(summary.length <= 30_000);
    if (round === 2) assert.ok(details.parts[0].includes("- before, in short") && details.notes[0].id === "2.0");
  }
  assert.equal(shortened, 5);
  assert.equal(entries.at(-1).details.shown[0].ids[0], "2.0");
});

test("a line that names a stretch with no notes outlives the note it stood in", async () => {
  const { compact } = chain({ aging: true, maxChars: 20_000, timeLimit: 20 });
  const lost = { ...big("LOST"), timestamp: Date.UTC(2026, 0, 2) };
  const answer = (_, prompt, signal) => (labelOf(prompt) === "LOST" ? new Promise((done) => signal.addEventListener("abort", () => done({ stopReason: "aborted", content: [{ type: "text", text: "## Goal\n- half" }] }), { once: true })) : sized(`${labelOf(prompt)} full`, 8_000));
  let last = await compact([big("OK"), lost], answer);
  for (let round = 0; round < 9; round++) {
    assert.ok(last.summary.includes("The time limit ended the notes on the messages from 2026-01-02T00:00"), String(round));
    assert.ok(last.summary.length <= 20_000);
    last = await compact([big("NEXT"), big("MORE")], answer);
  }
  assert.equal(last.details.shown[0].level, LEFT_OUT);
});
