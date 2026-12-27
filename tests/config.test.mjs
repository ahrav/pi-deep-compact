import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, parseConfig, readConfig } from "../extensions/deep-compact/config.ts";

test("an absent file and an empty object give the defaults", () => {
  assert.deepEqual(readConfig(join(tmpdir(), "no-such-deep-compact.json")), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig("{}"), { effort: "high" });
});

test("a model id keeps the slashes after its provider", () => {
  assert.deepEqual(parseConfig('{"model":"amazon-bedrock/x"}').model, { provider: "amazon-bedrock", id: "x" });
  assert.deepEqual(parseConfig('{"model":"a/b/c","effort":"xhigh"}'), { model: { provider: "a", id: "b/c" }, effort: "xhigh" });
});

test("every effort level of pi is accepted", () => {
  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"]) assert.equal(parseConfig(JSON.stringify({ effort })).effort, effort);
});

test("a file that cannot be read is an error", () => {
  assert.throws(() => readConfig(tmpdir()), { code: "EISDIR" });
});

test("a wrong value names its field", () => {
  for (const [text, reason] of [["[]", /JSON object/], ["null", /JSON object/], ["3", /JSON object/], ['"x"', /JSON object/], ['{"effort":"off"}', /"effort"/], ['{"effort":3}', /one of minimal, low/], ['{"model":"a"}', /"model"/], ['{"model":"a/"}', /"model"/], ['{"model":"/b"}', /"model"/], ['{"model":"/b/c"}', /"model"/], ['{"model":"a/b\\nc"}', /"model"/], ['{"model":1}', /"model"/], ['{"model":["a/b"]}', /"model"/], ['{"efort":"high"}', /"efort"/], ["{", /JSON/]]) assert.throws(() => parseConfig(text), reason);
});

test("a file on disk is read", () => {
  const file = join(mkdtempSync(join(tmpdir(), "deep-compact-")), "c.json");
  writeFileSync(file, '{"effort":"low"}');
  assert.equal(readConfig(file).effort, "low");
});
