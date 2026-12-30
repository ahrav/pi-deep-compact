// Runs a real pi process in RPC mode on a session file and compacts it through the extension.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assistant, result, user } from "./support.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PI = join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

function session(dir, messages) {
  let parent = null;
  const entries = messages.map((entry, i) => {
    const id = `e${String(i).padStart(7, "0")}`;
    const line = { ...(entry.type ? entry : { type: "message", message: entry }), id, parentId: parent, timestamp: new Date(1e12 + i * 1000).toISOString() };
    parent = id;
    return line;
  });
  const file = join(dir, "session.jsonl");
  writeFileSync(file, `${[{ type: "session", version: 3, id: "11111111-1111-4111-8111-111111111111", timestamp: new Date(1e12).toISOString(), cwd: dir }, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`);
  return file;
}

async function compactWithPi(messages, { commands = [{ type: "compact" }], fail = "", error = "", extension = true, prepare = () => ({}) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-pi-"));
  const agent = join(dir, "agent");
  mkdirSync(agent);
  const log = join(dir, "requests.jsonl");
  const file = session(dir, messages);
  // What a test lays into the directories, with the directory of the process and settings of the environment.
  const { cwd = dir, env = {}, ahead = [], behind = [] } = prepare({ dir, agent }) ?? {};
  const loaded = [join(ROOT, "tests/scripted-provider.mjs"), ...ahead, ...(extension ? [ROOT] : []), ...behind];
  const args = [PI, "--mode", "rpc", "--no-extensions", ...loaded.flatMap((path) => ["-e", path]), "--session", file, "--model", "scripted/m", "--thinking", "low"];
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, HOME: dir, PI_STOPS_STAY: "", FILTER_RECOVERY_ORDER: "", ...env, PI_CODING_AGENT_DIR: agent, SCRIPTED_LOG: log, SCRIPTED_FAIL: fail, SCRIPTED_ERROR: error, PI_OFFLINE: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const responses = [], notes = [];
  let buffer = "";
  await new Promise((done, failed) => {
    const timer = setTimeout(() => { child.kill(); failed(new Error(`pi gave no answer: ${stderr}`)); }, 60_000);
    child.on("exit", () => { clearTimeout(timer); done(); });
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) {
        const event = JSON.parse(buffer.slice(0, at));
        if (event.type === "extension_ui_request" && event.method === "notify") notes.push(event.message);
        if (event.type !== "response" || event.command !== "compact") continue;
        responses.push(event);
        if (responses.length === commands.length) child.kill();
        else child.stdin.write(`${JSON.stringify(commands[responses.length])}\n`);
      }
    });
    child.stdin.write(`${JSON.stringify(commands[0])}\n`);
  });
  const lines = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { responses, notes, requests: lines(log), entries: lines(file), compactions: lines(file).filter((e) => e.type === "compaction") };
}

const turns = (n, size = 20_000) => Array.from({ length: n }, (_, i) => [user(`ask ${i}`), assistant("", [`c${i}`]), result(`BEGIN${i} ${"z".repeat(size - 20)} END${i}`, `c${i}`), assistant(`answer ${i}`)]).flat();

test("pi stores the extension's summary, and the end of a long tool result reaches the model", async () => {
  const { responses, requests, compactions, notes } = await compactWithPi(turns(24));
  assert.equal(responses[0].success, true, JSON.stringify(responses[0]));
  assert.deepEqual(notes, []);
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].fromHook, true);
  assert.deepEqual(Object.keys(compactions[0].details).sort(), ["modifiedFiles", "parts", "readFiles"]);
  assert.ok(compactions[0].details.parts.every((part) => part && compactions[0].summary.includes(part)));
  assert.ok(requests.length > 1 && requests.length === compactions[0].details.parts.length);
  assert.ok(requests.every((r) => r.reasoning === "high" && r.prompt.includes("Keep the rules of the work complete.")));
  assert.ok(requests.some((r) => r.prompt.includes("BEGIN0") && r.prompt.includes("END0")));
});

test("a request that the model declines ends the compaction as failed, and pi writes no summary of its own", async () => {
  const { responses, compactions, requests, entries } = await compactWithPi(turns(12), { fail: "Keep the rules of the work complete." });
  assert.equal(responses[0].success, false);
  assert.match(responses[0].error, /scripted refusal/);
  assert.equal(compactions.length, 0);
  assert.ok(requests.every((r) => r.prompt.includes("Keep the rules of the work complete.")));
  assert.deepEqual(entries.filter((e) => e.type === "custom").map((e) => [e.customType, e.data.stop]), [["compaction-cap", true]]);
});

test("a second compaction keeps the file lists and the text of the first", async () => {
  const first = turns(3);
  const compaction = { type: "compaction", summary: "OLD SUMMARY\n\n<read-files>\n/first.md\n</read-files>", firstKeptEntryId: "e0000008", tokensBefore: 9, details: { readFiles: ["/first.md"], modifiedFiles: ["/first.ts"] }, fromHook: true };
  const { requests, compactions, responses } = await compactWithPi([...first, compaction, ...turns(12)]);
  assert.equal(responses[0].success, true, JSON.stringify(responses[0]));
  const last = compactions.at(-1);
  assert.equal(compactions.length, 2);
  assert.ok(last.details.readFiles.includes("/first.md") && last.details.modifiedFiles.includes("/first.ts"));
  assert.ok(requests.every((r) => !r.prompt.includes("OLD SUMMARY")));
  assert.equal(last.details.parts[0], "OLD SUMMARY");
  assert.equal(last.summary.match(/<read-files>/g).length, 1);
});

test("past the limit five requests shorten the oldest part in a real pi, and each section comes from its own request", async () => {
  const headings = ["## Goal", "## Next Steps", "## Constraints & Preferences", "## Progress", "## Key Decisions", "## Critical Context"];
  const old = headings.map((heading) => `${heading}\n${"- an old line of the first compaction\n".repeat(900)}`).join("\n");
  const compaction = { type: "compaction", summary: old, firstKeptEntryId: "e0000008", tokensBefore: 9, details: { readFiles: [], modifiedFiles: [], parts: [old] }, fromHook: true };
  const { requests, compactions, responses } = await compactWithPi([...turns(3), compaction, ...turns(12)]);
  assert.equal(responses[0].success, true, JSON.stringify(responses[0]));
  const short = requests.filter((r) => r.prompt.includes("Other writers write"));
  assert.equal(short.length, 5);
  assert.equal(new Set(short.map((r) => r.prompt)).size, 5);
  const [first, ...notes] = compactions.at(-1).details.parts;
  assert.equal(notes.length, requests.length - 5);
  assert.deepEqual(first.split("\n").filter((line) => line.startsWith("## ")), headings);
  assert.equal(first.match(/^- SUMMARY/gm).length, headings.length, "each section is the model's, none is a cut of the old one");
  assert.ok(compactions.at(-1).summary.length < old.length);
});

test("beside an eidnara that folds, no summary is paid for in either load order", async () => {
  const standIn = `export default (pi) => {
    pi.events.on("eidnara:folds", (ask) => { ask.yes = true; });
    pi.on("session_before_compact", () => (process.env.EIDNARA_EVICTS ? { compaction: { summary: "ITS SUMMARY", firstKeptEntryId: "e0000028", tokensBefore: 1 } } : { cancel: true }));
  };`;
  for (const place of ["ahead", "behind"]) for (const evicts of ["", "1"]) {
    const prepare = ({ dir }) => { const file = join(dir, "eidnara.mjs"); writeFileSync(file, standIn); return { [place]: [file], env: { EIDNARA_EVICTS: evicts } }; };
    const { responses, requests, compactions } = await compactWithPi(turns(12), { prepare });
    assert.equal(requests.length, 0, `${place} ${evicts}`);
    assert.equal(responses[0].success, evicts === "1");
    assert.deepEqual(compactions.map((entry) => entry.summary), evicts ? ["ITS SUMMARY"] : []);
  }
});

test("one source that says so keeps a stopped summary at one send, and one that does not read does too", async () => {
  const other = mkdtempSync(join(tmpdir(), "deep-compact-other-"));
  const list = (agent, text) => writeFileSync(join(agent, "stops-stay-dirs.txt"), text);
  const resend = (agent) => writeFileSync(join(agent, "deep-compact.json"), '{"resendStopped":true}');
  const sources = {
    "no source at all": () => ({ cwd: other }),
    "the setting": () => ({ cwd: other, env: { PI_STOPS_STAY: "1" } }),
    "the session's directory, from a client elsewhere": ({ dir, agent }) => { list(agent, dir); return { cwd: other }; },
    "the process's directory, with a session from elsewhere": ({ agent }) => { list(agent, other); return { cwd: other }; },
    "a list that is a dead link": ({ dir, agent }) => symlinkSync(join(dir, "none"), join(agent, "stops-stay-dirs.txt")),
    "a line that is no whole path": ({ agent }) => list(agent, "work"),
  };
  for (const [source, prepare] of Object.entries(sources)) {
    const { responses, requests, entries } = await compactWithPi(turns(8), { fail: "Keep the rules of the work complete.", error: "Provider stopped with: content_filtered", prepare: (dirs) => { if (source !== "no source at all") resend(dirs.agent); return prepare(dirs); }, commands: [{ type: "compact" }, { type: "compact" }] });
    assert.deepEqual(responses.map((r) => r.success), [false, false], source);
    assert.match(responses[1].error, /not sent again/, source);
    assert.equal(requests.length, 1, source);
    assert.deepEqual(entries.filter((e) => e.customType === "compaction-cap").map((e) => e.data.stop), [true], source);
  }
  const { requests } = await compactWithPi(turns(8), { fail: "Keep the rules of the work complete.", error: "Provider stopped with: content_filtered", prepare: ({ dir, agent }) => { resend(agent); list(agent, join(dir, "none")); return { cwd: other }; } });
  assert.equal(requests.length, 4);
  const refused = await compactWithPi(turns(8), { fail: "Keep the rules of the work complete.", error: "Provider stopped with: refusal", commands: [{ type: "compact" }, { type: "compact" }] });
  assert.equal(refused.requests.length, 1);
  assert.match(refused.responses[1].error, /not sent again/);
});
