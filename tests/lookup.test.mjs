import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { assistant, result, user } from "./support.mjs";
import deepCompact from "../extensions/deep-compact/index.ts";
import { lookUp } from "../extensions/deep-compact/lookup.ts";

/** A session with one compaction behind four messages, and one message behind that. */
function branch({ details = {}, long = "short" } = {}) {
  const manager = SessionManager.inMemory("/s");
  const ids = [user("Find the bug in parser.ts"), { ...assistant("", ["c1"]) }, result(`line one\n${long}\nerror TS2345 at parser.ts:40`, "c1"), assistant("The cause is a missing brace.")].map((message) => manager.appendMessage(message));
  const last = manager.appendMessage(user("go on with the lexer"));
  manager.appendCompaction("SUMMARY", last, 1, details, true);
  return { ids, last, entries: manager.getBranch() };
}
const DETAILS = {
  notes: [{ id: "1.1", from: "2026-01-01T00:00", to: "2026-01-02T00:00", levels: ["## Goal\n- fix the parser in full words", "- short"] }],
  ledger: [{ kind: "rule", name: "ports", text: "Use port 8080 alone." }], closed: [{ kind: "rule", name: "no-push", text: "Never push.", by: "you can push" }],
};

test("a text opens by its id: a note in full, the ledger, and a message from before the compaction", () => {
  const { ids, entries } = branch({ details: DETAILS });
  for (const id of ["1.1", "[Notes 1.1]", " 1.1 "]) assert.equal(lookUp(entries, { id }), "[1.1: notes on the messages from 2026-01-01T00:00 to 2026-01-02T00:00 UTC]\n## Goal\n- fix the parser in full words");
  assert.match(lookUp(entries, { id: "ledger" }), /- rule \[ports\] Use port 8080 alone\.\n\nClosed:\n- rule \[no-push\] Never push\.\n {2}closed by: "you can push"/);
  assert.ok(lookUp(entries, { id: ids[2] }).endsWith("line one\nshort\nerror TS2345 at parser.ts:40"));
  assert.ok(lookUp(entries, { id: ids[1] }).includes('bash {"command":"c1"}'));
  assert.match(lookUp(entries, { id: "9.9" }), /Nothing stands under the id "9\.9"/);
});

test("a search finds the lines that hold all words, and leaves out what the context holds", () => {
  const { ids, entries } = branch({ details: DETAILS });
  assert.match(lookUp(entries, { search: "PARSER error" }), new RegExp(`^\\[${ids[2]}: tool result at .*\\]\\nerror TS2345 at parser\\.ts:40\\n\\n\\[1 line in all\\.`));
  const both = lookUp(entries, { search: "parser" });
  assert.ok(both.indexOf("[1.1: ") >= 0 && both.indexOf("[1.1: ") < both.indexOf(ids[2]) && both.indexOf(ids[2]) < both.indexOf(ids[0]));
  assert.match(both, /3 lines in all/);
  assert.match(lookUp(entries, { search: "lexer" }), /No line holds all of these words: lexer\./);
  const wide = branch({ long: Array.from({ length: 300 }, (_, i) => `${"pad ".repeat(200)}needle ${i} ${"pad ".repeat(200)}`).join("\n") });
  const found = lookUp(wide.entries, { search: "needle" });
  assert.match(found, /300 lines in all, 5 shown/);
  assert.ok(found.length < 3_000 && found.includes("needle 0"));
});

test("a long text comes in pages that hold all of it", () => {
  const { ids, entries } = branch({ long: Array.from({ length: 4_000 }, (_, i) => `row ${i}`).join("\n") });
  let offset = 0, text = "";
  for (let pages = 0; ; pages++) {
    assert.ok(pages < 9);
    const [, ...lines] = lookUp(entries, { id: ids[2], offset }).split("\n");
    const next = /Call compaction_lookup with id "\w+" and offset (\d+)/.exec(lines.at(-1));
    text += (next ? lines.slice(0, -1) : lines).join("\n");
    if (!next) break;
    offset = Number(next[1]);
  }
  assert.ok(text.startsWith("line one\nrow 0") && text.endsWith("row 3999\nerror TS2345 at parser.ts:40"));
  for (let i = 0; i < 4_000; i += 97) assert.ok(text.includes(`row ${i}\n`), String(i));
});

test("with no arguments it lists the ids, and a session without notes says so", () => {
  const { entries } = branch({ details: DETAILS });
  for (const args of [{}, { id: "list" }, { search: " " }]) assert.match(lookUp(entries, args), /- ledger: .*\n- 1\.1: notes on the messages from .*, 38 characters\n/);
  for (const details of [undefined, { notes: "x", ledger: 5 }, { notes: [null, { id: 4 }] }]) assert.match(lookUp(branch({ details }).entries, {}), /no compaction with notes yet/);
});

test("the tool is there only where the settings ask for it", () => {
  for (const [config, names] of [[{}, []], [{ lookup: true }, ["compaction_lookup"]]]) {
    const dir = mkdtempSync(join(tmpdir(), "deep-compact-"));
    process.env.PI_CODING_AGENT_DIR = process.env.HOME = dir;
    writeFileSync(join(dir, "deep-compact.json"), JSON.stringify(config));
    const tools = [];
    deepCompact({ on: () => {}, events: { on: () => {}, emit: () => {} }, registerTool: (tool) => tools.push(tool) });
    assert.deepEqual(tools.map(({ name }) => name), names);
  }
});
