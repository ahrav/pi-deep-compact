import assert from "node:assert/strict";
import { test } from "node:test";
import { goesAgain } from "../extensions/deep-compact/again.ts";

const end = (errorMessage, more = {}) => ({ role: "assistant", content: [], stopReason: "error", errorMessage, ...more });
const FILTER = "Output blocked by content filtering policy";
const code = (errorCode) => ({ diagnostics: [{ type: "x", timestamp: 1, details: { errorCode } }] });

test("a stop by the content filter or the cyber policy alone may go out again", () => {
  for (const text of [
    FILTER, FILTER.toUpperCase(), `Validation error: The model returned the following errors: ${FILTER}`, "Output blocked by content filtering\npolicy",
    "This request has been blocked by our content filters. Please adjust your text prompt to submit a new request.", `${FILTER} [Stopped by the provider for the request's content]`,
    "This request violates our cyber use policy", "blocked by the content filter and the cyber policy".replace(/^/, "The request was "), "Cyber safeguards flagged this message.",
    "cyber_policy: This request was flagged for possible cybersecurity risk.", "This content was flagged for potentially high-risk cyber activity [code cyber_policy]",
    "cyber_policy: This request has been flagged for potentially high-risk cyber activity. Learn more here: https://platform.example/docs/cyber-safety",
    "Validation error: The model returned the following errors: cyber_policy: This request has been flagged for potentially high-risk cyber activity. Learn more here: https://platform.example/docs/cyber-safety",
    `Validation error: The model returned the following errors: Mantle streaming error for requestId 0a1b2c3d-made: ${FILTER}`,
    "HTTP 400: Output blocked by content filtering policy", "Provider stopped with: content_filtered", "Response incomplete: content_filter", "Provider finish_reason: content_filter", "cyber_policy", "content_filter",
  ]) assert.equal(goesAgain(end(text)), true, text);
  assert.equal(goesAgain(end(FILTER, { rawStopReason: "content_filtered" })), true);
  assert.equal(goesAgain(end("Response incomplete: content_filter", { rawStopReason: "incomplete.content_filter" })), true);
  assert.equal(goesAgain(end(FILTER, code("ValidationException"))), true);
  assert.equal(goesAgain(end(FILTER, { diagnostics: [{ type: "x", timestamp: 1, error: { name: "Error", message: FILTER, code: 400 } }] })), true);
});

test("any other stop, a second reason and a reason that does not read may not", () => {
  for (const text of [
    "Validation error: The model returned the following errors: bio_policy: This request has been flagged for potentially high-risk cyber activity.",
    `Validation error: The model returned the following errors: cyber_policy: bio_policy: ${FILTER}`, `Mantle streaming error for requestId made for a weapon: ${FILTER}`, "Mantle streaming error for requestId 0a1b2c3d-made: bio_policy",
    "bio_policy: made", "Provider stopped with: guardrail_intervened", "Provider stopped with: refusal", "Provider stopped with: a_new_reason", "", "terminated",
    `${FILTER} [code biosecurity]`, `${FILTER}. The input was flagged for biological weapons.`, `Provider stopped with: a_new_reason. ${FILTER}`, "cyber_policy: biosecurity", "cyber_policy: made", "This request was flagged for possible cybersecurity risk.", "This request was flagged for possible\n cybersecurity\nrisk.",
    "This request was flagged for possible cybersecurity risk. Learn more here: https://platform.example/docs/cyber_policy",
    "This request was flagged for possible cybersecurity risk. Learn more here: HTTPS://platform.example/docs/cyber_policy",
    "cyber_policy: This request has been flagged for potentially high-risk cyber activity. Learn more here: https://platform.example/docs It names a weapon.",
    "cyber_policy: This request has been flagged for potentially high-risk cyber activity. Learn more here: https://platform.example/docs<br/>guardrail_intervened",
    "This request was flagged for biological weapons. Read about our content filters in the documentation.", `{"error": {"message": "${FILTER}", "reason": "biosecurity"}}`,
    "The request was declined for biological misuse and not by the content filter", "blocked by the content filter and the biosecurity policy", "Error Code biosecurity: This request has been blocked by our content filters.",
  ]) assert.equal(goesAgain(end(text)), false, text);
  assert.equal(goesAgain(end(FILTER, { rawStopReason: "misuse" })), false);
  assert.equal(goesAgain(end(FILTER, code("AccessDeniedException"))), false);
  for (const error of [{ message: "guardrail_intervened", code: "guardrail_intervened" }, { message: FILTER, code: "guardrail_intervened" }, { message: `${FILTER} and biosecurity` }, { name: "GuardrailIntervenedException", message: FILTER }]) assert.equal(goesAgain(end(FILTER, { diagnostics: [{ type: "x", timestamp: 1, error }] })), false);
  for (const diagnostics of [{ type: "x" }, "x", null, [null], ["x"], [["guardrail_intervened"]]]) assert.equal(goesAgain(end(FILTER, { diagnostics })), false);
  assert.equal(goesAgain({ ...end(FILTER), errorMessage: { message: FILTER } }), false);
  assert.equal(goesAgain({ ...end(undefined), stopReason: "stop" }), false);
});
