// Runs a real pi process in RPC mode on a session file and compacts it through the extension.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

async function compactWithPi(messages, { commands = [{ type: "compact" }], fail = "", extension = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-pi-"));
  const agent = join(dir, "agent");
  mkdirSync(agent);
  const log = join(dir, "requests.jsonl");
  const file = session(dir, messages);
  const args = [PI, "--mode", "rpc", "--no-extensions", "-e", join(ROOT, "tests/scripted-provider.mjs"), ...(extension ? ["-e", ROOT] : []), "--session", file, "--model", "scripted/m", "--thinking", "low"];
  const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: agent, SCRIPTED_LOG: log, SCRIPTED_FAIL: fail, PI_OFFLINE: "1" }, stdio: ["pipe", "pipe", "pipe"] });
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
  assert.deepEqual(Object.keys(compactions[0].details).sort(), ["modifiedFiles", "readFiles"]);
  for (const heading of ["Goal", "Constraints & Preferences", "Progress", "Next Steps", "Key Decisions", "Critical Context"]) assert.equal(compactions[0].summary.split(`## ${heading}\n`).length, 2, heading);
  const notesOf = requests.filter((r) => !r.prompt.startsWith("<notes "));
  assert.ok(notesOf.length > 1 && requests.length === notesOf.length + 5);
  assert.ok(notesOf.every((r) => r.reasoning === "medium" && r.prompt.includes("Keep the rules of the work complete.")));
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

test("a second compaction keeps the file lists of the first and writes its text anew", async () => {
  const first = turns(3);
  const compaction = { type: "compaction", summary: "OLD SUMMARY\n\n<read-files>\n/first.md\n</read-files>", firstKeptEntryId: "e0000008", tokensBefore: 9, details: { readFiles: ["/first.md"], modifiedFiles: ["/first.ts"] }, fromHook: true };
  const { requests, compactions, responses } = await compactWithPi([...first, compaction, ...turns(12)]);
  assert.equal(responses[0].success, true, JSON.stringify(responses[0]));
  const last = compactions.at(-1);
  assert.equal(compactions.length, 2);
  assert.ok(last.details.readFiles.includes("/first.md") && last.details.modifiedFiles.includes("/first.ts"));
  assert.ok(requests.some((r) => r.prompt.includes("OLD SUMMARY")));
  assert.equal(last.summary.match(/<read-files>/g).length, 1);
  assert.equal(last.summary.split("## Goal").length, 2);
});
