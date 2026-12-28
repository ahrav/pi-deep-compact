/**
 * Which stopped requests may go out again: those that a provider's content filter or its cyber policy alone stopped. A stop
 * for any other reason, one that names a second reason, and one whose reason does not read close the request at its first send.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";

const FILTER = String.raw`content[ _-]?filter(?:s|ed|ing)?(?:[ _-]polic(?:y|ies))?`;
const CYBER = String.raw`cyber(?:[ _-]?security)?(?:[ _-]us(?:e|age))?[ _-]polic(?:y|ies)`;
/** The stop reasons of the two, as providers write them. */
const CODE = "content[_-]?filter(?:ed)?|cyber_policy";
/** What pi, Bedrock and other clients put ahead of a provider's text. */
const HEAD =
  `(?:(?:(?:validation|throttling|model stream|internal server) error|ModelErrorException|service unavailable|429 rate limit|HTTP \\d{3}|error code (?:${CODE})): )?` +
  String.raw`(?:The model returned the following errors: |Too many requests\. )?(?:Mantle streaming error for requestId [\w-]+: )?(?:(?:${CODE}): )?`;
/** One sentence that names the filter or the policy as what stopped the request. */
const SENTENCE =
  String.raw`(?:(?:the|this|your) )?(?:generated )?(?:output|request|response|prompt|input|text|content|image|message) ` +
  String.raw`(?:(?:(?:has been|was|is) )?(?:blocked|stopped|rejected) (?:by|under) |violates )(?:(?:our|the|a) )?(?:${FILTER}|${CYBER})(?: and (?:by )?(?:(?:our|the|a) )?(?:${FILTER}|${CYBER}))?` +
  "|Cyber safeguards flagged this (?:message|request)" +
  String.raw`|(?:(?:the|this|your) )?(?:output|request|response|prompt|input|text|content|message) (?:has been|was|is) flagged for (?:potentially high-risk cyber activity|possible cybersecurity risk)\.?(?: Learn more here: https?://[\w./?#=&%~-]+)?`;
/** What follows such a sentence and names no reason: how to ask again, a code, and the mark of an extension that keeps stops. */
const TAIL = String.raw`(?: Please adjust your text prompt to submit a new request\.)?(?: \[code (?:invalid_request_error|${CODE})\])?(?: \[Stopped by the provider for the request's content\])?`;
/** The whole text of such a stop. A text of any other shape can name a second reason. */
const WHOLE = new RegExp(
  String.raw`^(?:${HEAD}(?:${SENTENCE})\.?|(?:(?:provider stopped with|provider finish_reason|response incomplete|interaction ended with status):? *)?(?:${CODE})(?: \(native_finish_reason: (?:${CODE})\))?\.?)${TAIL}$`,
  "i",
);
/** A raw stop reason beside the text that names one of the two, or none that judges content. */
const RAW = new RegExp(`^(?:(?:incomplete\\.)?(?:${CODE})|error|failed)$`, "i");
/** The exceptions of Bedrock that carry a provider's text. Each says nothing about the reason of a stop. */
const CARRIER = /^(?:Validation|Throttling|ModelStreamError|ModelError|InternalServer|ServiceUnavailable)Exception$/;

/** The names of an exception that say nothing about a reason. */
const PLAIN = /^(?:Error|ThrownValue|APIError|BadRequestError|RateLimitError|InternalServerError)$/;
/** One of the two names anywhere in a text. */
export const NAMED = new RegExp(`(?<![a-z0-9])(?:${FILTER}|${CYBER}|${CODE})(?![a-z0-9])`, "i");

/** The error text of an answer. A provider can hand on an object in its place. */
export const errorText = (answer: AssistantMessage): string | undefined => {
  const said: unknown = answer.errorMessage;
  return said === undefined || typeof said === "string" ? said : JSON.stringify(said);
};

/** True where the text names one of the two and nothing else. A risk is the reason of the cyber policy only beside its code. */
const whole = (said: unknown) => {
  const text = typeof said === "string" ? said.replace(/\s+/g, " ").trim() : "";
  return WHOLE.test(text) && (!/cybersecurity risk/i.test(text) || /cyber_policy/i.test(text.replace(/https?:\/\/\S+/gi, "")));
};
/** True for a code beside the text that names no other reason. */
const neutral = (code: unknown) => code === undefined || typeof code === "number" || CARRIER.test(String(code)) || RAW.test(String(code));

export function goesAgain({ errorMessage, rawStopReason, diagnostics, stopReason }: AssistantMessage): boolean {
  if (stopReason === "stop" || !whole(errorMessage) || !(rawStopReason === undefined || RAW.test(String(rawStopReason)))) return false;
  if (diagnostics === undefined) return true;
  // A provider's own fields can hold anything, and what has another form than pi's names nothing that reads.
  if (!Array.isArray(diagnostics)) return false;
  return diagnostics.every((one: { details?: { errorCode?: unknown } | null; error?: { name?: unknown; code?: unknown; message?: unknown } | null } | null) =>
    one !== null && typeof one === "object" && !Array.isArray(one) && neutral(one.details?.errorCode) && (!one.error || (neutral(one.error.code) && (neutral(one.error.name) || PLAIN.test(String(one.error.name))) && whole(one.error.message))));
}
