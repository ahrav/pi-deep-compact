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
  `(?:(?:(?:validation|throttling|model stream|internal server) error|ModelErrorException|service unavailable|429 rate limit|(?:error code )?(?:${CODE})): )?` +
  String.raw`(?:The model returned the following errors: |Too many requests\. )?`;
/** One sentence that names the filter or the policy as what stopped the request. */
const SENTENCE =
  String.raw`(?:(?:the|this|your) )?(?:generated )?(?:output|request|response|prompt|input|text|content|image|message) ` +
  String.raw`(?:(?:(?:has been|was|is) )?(?:blocked|stopped|rejected) (?:by|under) |violates )(?:(?:our|the|a) )?(?:${FILTER}|${CYBER})(?: and (?:by )?(?:(?:our|the|a) )?(?:${FILTER}|${CYBER}))?` +
  "|Cyber safeguards flagged this (?:message|request)" +
  "|(?:the|this|your) (?:request|content|message|prompt) (?:has been|was) flagged for (?:(?:potentially )?high-risk cyber activity|possible cybersecurity risk)";
/** What follows such a sentence and names no reason: how to ask again, a code, and the mark of an extension that keeps stops. */
const TAIL = String.raw`(?: Please adjust your text prompt to submit a new request\.)?(?: \[code (?:invalid_request_error|${CODE})\])?(?: \[Stopped by the provider for the request's content\])?`;
/** The whole text of such a stop. A text of any other shape can name a second reason. */
const WHOLE = new RegExp(
  String.raw`^(?:${HEAD}(?:${SENTENCE})\.?|(?:(?:provider stopped with|provider finish_reason|response incomplete|interaction ended with status):? *)?(?:${CODE})(?: \(native_finish_reason: (?:${CODE})\))?\.?)${TAIL}$`,
  "i",
);
/** A raw stop reason beside the text that names one of the two, or none that judges content. */
const RAW = new RegExp(`^(?:${CODE}|error|failed)$`, "i");
/** The exceptions of Bedrock that carry a provider's text. Each says nothing about the reason of a stop. */
const CARRIER = /^(?:Validation|Throttling|ModelStreamError|ModelError|InternalServer|ServiceUnavailable)Exception$/;

export function goesAgain({ errorMessage, rawStopReason, diagnostics, stopReason }: AssistantMessage): boolean {
  if (stopReason === "stop" || typeof errorMessage !== "string") return false;
  const codes = (diagnostics ?? []).map(({ details }) => (details as { errorCode?: unknown } | undefined)?.errorCode).filter((code) => code !== undefined);
  return WHOLE.test(errorMessage.replace(/\s+/g, " ").trim()) && (rawStopReason === undefined || RAW.test(rawStopReason)) && codes.every((code) => CARRIER.test(String(code)));
}
