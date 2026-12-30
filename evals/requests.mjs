// Watches the requests of one process of the eval. pi can keep a refusal as an answer or as a summary, and it repeats one that
// ends with a fault of the line. Here a refusal ends as an error that pi does not repeat, and no request goes out behind it.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { refuses, turnStopped } from "../extensions/deep-compact/stops.ts";

const REFUSED = "the provider refused a request";
/** Whether a provider stopped the request of ANSWER for its content, or may have. */
export const wasStopped = async (answer) => (await turnStopped([{ type: "message", message: answer }], () => false)) !== undefined;

/** Puts the watch on RUNTIME. `fail` ends all requests from then on with a reason, and `reason` gives the first one. */
export function watchRequests(runtime) {
  const stream = runtime.streamSimple.bind(runtime);
  let failure, stopped = false;
  const fail = (reason) => { failure ??= reason; };
  const refusal = () => { stopped = true; fail(REFUSED); };
  runtime.streamSimple = (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const failed = (errorMessage, answer) => {
      const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
      const usage = answer?.usage ?? { ...cost, totalTokens: 0, cost };
      const error = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage, stopReason: "error", errorMessage };
      out.push({ type: "error", reason: "error", error });
    };
    if (failure !== undefined) {
      failed(failure);
      return out;
    }
    let refused = false;
    const relay = async () => {
      const raw = stream(model, context, { ...options, maxRetries: 0, onProviderStreamEvent: (event, requestModel) => {
        if (refuses(event)) {
          refused = true;
          refusal();
        }
        return options?.onProviderStreamEvent?.(event, requestModel);
      } });
      for await (const event of raw) {
        if (event.type !== "done" && event.type !== "error") out.push(event);
      }
      const answer = await raw.result();
      if (refused || (await wasStopped(answer))) {
        refusal();
        failed(REFUSED, answer);
      } else if (answer.stopReason === "error" || answer.stopReason === "aborted") {
        out.push({ type: "error", reason: answer.stopReason, error: answer });
      } else out.push({ type: "done", reason: answer.stopReason, message: answer });
    };
    void relay().catch((error) => failed(refused ? REFUSED : String(error)));
    return out;
  };
  return { fail, reason: () => failure, refused: () => stopped };
}
