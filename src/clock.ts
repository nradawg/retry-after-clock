/**
 * Time sources, split into two that are usually treated as one.
 *
 * `wallNow` is the calendar clock. It is the only thing that can be compared
 * against a server timestamp, and it is also the only thing that can be wrong:
 * NTP steps it, hypervisors resume it, users set it by hand.
 *
 * `monotonicNow` counts elapsed time from an arbitrary origin and never steps.
 * It cannot be compared against anything a server sent, but it is the only
 * correct thing to measure a wait against. Deadlines in this module live on the
 * monotonic clock so that an NTP correction landing in the middle of a 30 second
 * wait does not turn it into a 0 second wait.
 */
export interface Clock {
  /** Milliseconds since the Unix epoch, subject to steps and skew. */
  wallNow(): number;
  /** Milliseconds since an arbitrary origin, never steps backward or forward. */
  monotonicNow(): number;
  /** Resolves after roughly `ms` of monotonic time. */
  sleep(ms: number): Promise<void>;
}

const hasPerformanceNow =
  typeof globalThis.performance === 'object' &&
  globalThis.performance !== null &&
  typeof globalThis.performance.now === 'function';

/**
 * The default clock. `performance.now()` is used rather than `Date.now()`
 * because it is backed by a monotonic OS timer in both Node and browsers.
 * There is deliberately no fallback to `Date.now()`: a fallback would keep
 * working while quietly reintroducing exactly the bug this module exists to
 * prevent, and a loud failure is easier to fix than a wait that is silently
 * wrong once a quarter.
 */
export const systemClock: Clock = {
  wallNow: () => Date.now(),
  monotonicNow: () => {
    if (!hasPerformanceNow) {
      throw new Error(
        'This environment has no performance.now(), so there is no monotonic clock to measure a retry wait against. ' +
          'Measuring against Date.now() instead would let an NTP correction or a manual clock change shorten or extend the wait. ' +
          'Pass your own Clock implementation to planRetry via the clock option.',
      );
    }
    return globalThis.performance.now();
  },
  sleep: (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      // Node keeps the process alive for pending timers. A retry wait should
      // not be the reason a short lived script refuses to exit, so unref where
      // the runtime supports it.
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }
    }),
};

export interface ManualClock extends Clock {
  /** Advance both clocks together, the way real time passes. */
  advance(ms: number): void;
  /** Step the wall clock only, the way an NTP correction or a bad VM resume does. */
  stepWall(ms: number): void;
}

/**
 * A clock whose two halves can be moved independently. Tests that only ever
 * move both together cannot reproduce clock skew at all, which is why the naive
 * implementation of this module passes its own test suite.
 */
export function createManualClock(startWallMs = 0, startMonotonicMs = 0): ManualClock {
  let wall = startWallMs;
  let mono = startMonotonicMs;
  return {
    wallNow: () => wall,
    monotonicNow: () => mono,
    sleep: async (ms: number) => {
      wall += ms;
      mono += ms;
    },
    advance: (ms: number) => {
      wall += ms;
      mono += ms;
    },
    stepWall: (ms: number) => {
      wall += ms;
    },
  };
}
