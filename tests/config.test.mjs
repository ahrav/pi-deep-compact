import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, parseConfig, readConfig, resends } from "../extensions/deep-compact/config.ts";

test("an absent file and an empty object give the defaults", () => {
  assert.deepEqual(readConfig(join(tmpdir(), "no-such-deep-compact.json")), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig("{}"), { effort: "high", maxChars: 150_000, timeLimit: 240, resendStopped: false, ledger: false, aging: false, ahead: false, lookup: false });
});

test("a model id keeps the slashes after its provider", () => {
  assert.deepEqual(parseConfig('{"model":"amazon-bedrock/x"}').model, { provider: "amazon-bedrock", id: "x" });
  assert.deepEqual(parseConfig('{"model":"a/b/c","effort":"xhigh"}'), { ...DEFAULT_CONFIG, model: { provider: "a", id: "b/c" }, effort: "xhigh" });
});

test("every effort level of pi is accepted", () => {
  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"]) assert.equal(parseConfig(JSON.stringify({ effort })).effort, effort);
});

test("the bound and the time limit are whole numbers with a floor", () => {
  assert.deepEqual(parseConfig('{"maxChars":4000,"timeLimit":20}'), { ...DEFAULT_CONFIG, maxChars: 4_000, timeLimit: 20 });
  for (const [text, reason] of [['{"maxChars":3999}', /"maxChars"/], ['{"maxChars":"9000"}', /"maxChars"/], ['{"maxChars":9000.5}', /"maxChars"/], ['{"timeLimit":19}', /"timeLimit"/], ['{"timeLimit":null}', /"timeLimit"/]]) assert.throws(() => parseConfig(text), reason);
});

test("a switch is off unless the file says true, and takes no other value", () => {
  for (const name of ["resendStopped", "ledger", "aging", "ahead", "lookup"]) {
    assert.deepEqual(parseConfig(`{"${name}":true}`), { ...DEFAULT_CONFIG, [name]: true });
    assert.deepEqual(parseConfig(`{"${name}":false}`), DEFAULT_CONFIG);
    for (const value of ["null", "1", '"true"', "[]"]) assert.throws(() => parseConfig(`{"${name}":${value}}`), new RegExp(`"${name}" must be true or false`));
  }
});

test("a stopped request goes out again only where a file that reads says so", () => {
  const file = join(mkdtempSync(join(tmpdir(), "deep-compact-")), "c.json");
  assert.equal(resends(file), false);
  for (const [text, want] of [['{"resendStopped":true}', true], ["{}", false], ["{", false], ['{"resendStopped":true,"efort":"high"}', false]]) {
    writeFileSync(file, text);
    assert.equal(resends(file), want, text);
  }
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
