/**
 * Keeps the requests beside the agent apart from the agent's own. While the agent's request is out nobody knows whether the
 * provider stops it, and pi writes the answer into the session only behind the handlers of every extension. So the two take
 * turns: the agent's request leaves once each request beside it has begun its answer, and those wait until the session holds
 * the agent's answer.
 *
 * The begin of an answer is the mark, and not the call: an adapter can wait for a connection behind the call, and the AWS client
 * sends a request again whose connection broke. No adapter of pi sends a request again whose answer has begun.
 */

/**
 * How long the agent waits for the begin of those answers. Behind 107,000 tokens that the cache of Bedrock served, Claude Opus
 * 5.6 began six of them within 4.3 to 4.9 seconds.
 */
const BEGIN_MS = 30_000;

export interface Fence {
  /** Says that requests are about to come. Until the result is called they pass a shut fence, and the agent waits for them. */
  expect: () => () => void;
  /** Resolves once no request of the agent is out, and counts this one from then on. The result takes it off again. Rejects on the abort of `signal`. */
  pass: (signal: AbortSignal) => Promise<() => void>;
  /** Shuts, and resolves once each counted request has begun its answer or ended. False where one did not in time. */
  shut: (signal?: AbortSignal) => Promise<boolean>;
  open: () => void;
  /** A clock that stands still while a request waits here. */
  now: () => number;
}

export function fence(beginMs = BEGIN_MS): Fence {
  let closed = false;
  const counted = new Set<object>();
  let expected = 0;
  const waiting = new Set<() => void>();
  /** Who waits for the last counted request. */
  let clear: (() => void) | undefined;
  let since = 0;
  let stood = 0;
  const count = () => {
    const one = {};
    counted.add(one);
    return () => {
      counted.delete(one);
      if (counted.size === 0) clear?.();
    };
  };
  const wait = (go: () => void) => {
    if (waiting.size === 0) since = Date.now();
    waiting.add(go);
  };
  const went = (go: () => void) => {
    if (waiting.delete(go) && waiting.size === 0) stood += Date.now() - since;
  };
  return {
    expect: () => {
      const come = count();
      expected++;
      return () => {
        expected--;
        come();
      };
    },
    pass: (signal) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        if (!closed || expected > 0) return resolve(count());
        const abort = () => {
          went(go);
          reject(signal.reason);
        };
        const go = () => {
          signal.removeEventListener("abort", abort);
          resolve(count());
        };
        signal.addEventListener("abort", abort, { once: true });
        wait(go);
      }),
    shut: async (signal) => {
      closed = true;
      if (counted.size === 0) return true;
      let timer: NodeJS.Timeout | undefined;
      let ends!: (begun: boolean) => void;
      const abort = () => ends(true);
      try {
        return await new Promise<boolean>((resolve) => {
          ends = resolve;
          clear = () => resolve(true);
          timer = setTimeout(() => resolve(false), beginMs);
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        });
      } finally {
        clear = undefined;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
    },
    open: () => {
      closed = false;
      // Each of them is counted here and now, so that the next request of the agent sees them all.
      for (const go of [...waiting]) {
        went(go);
        go();
      }
    },
    now: () => Date.now() - stood - (waiting.size > 0 ? Date.now() - since : 0),
  };
}
