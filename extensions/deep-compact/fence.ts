/**
 * Keeps the requests beside the agent apart from the agent's own. While the agent's request is out nobody knows whether the
 * provider stops it, and pi writes the answer into the session only behind the handlers of every extension. So a request beside
 * the agent leaves ahead of the agent's, or once the session holds the agent's answer.
 */

/** How long the agent's request waits for those that are about to leave. */
const LEAVE_MS = 3_000;
const LOOK_MS = 2;

export interface Fence {
  /** Counts a request that is about to leave. The result takes it off again, once it has left or failed. */
  enter: () => () => void;
  /** Resolves once no request of the agent is out, and rejects on the abort of `signal`. */
  pass: (signal: AbortSignal) => Promise<void>;
  /** Lets the counted requests leave, then shuts. Where it is shut already they wait, so nobody waits for them. */
  shut: (signal?: AbortSignal) => Promise<void>;
  open: () => void;
  /** A clock that stands still while a request waits here. */
  now: () => number;
}

export function fence(): Fence {
  let closed: { until: Promise<void>; end: () => void } | undefined;
  const leaving = new Set<object>();
  let waiting = 0;
  let since = 0;
  let stood = 0;
  return {
    enter: () => {
      const one = {};
      leaving.add(one);
      return () => void leaving.delete(one);
    },
    pass: async (signal) => {
      while (closed) {
        signal.throwIfAborted();
        const { until } = closed;
        if (waiting++ === 0) since = Date.now();
        try {
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            void until.then(() => {
              signal.removeEventListener("abort", abort);
              resolve();
            });
          });
        } finally {
          if (--waiting === 0) stood += Date.now() - since;
        }
      }
    },
    shut: async (signal) => {
      const last = Date.now() + LEAVE_MS;
      while (!closed && leaving.size > 0 && Date.now() < last && !signal?.aborted) await new Promise((next) => setTimeout(next, LOOK_MS));
      if (closed) return;
      let end!: () => void;
      closed = { until: new Promise((resolve) => { end = resolve; }), end };
    },
    open: () => {
      const { end } = closed ?? {};
      closed = undefined;
      end?.();
    },
    now: () => Date.now() - stood - (waiting > 0 ? Date.now() - since : 0),
  };
}
