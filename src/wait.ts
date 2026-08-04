import { type Clock, systemClock } from './clock.js';
import type { RetryPlan } from './plan.js';

export interface WaitOptions {
  clock?: Clock;
  signal?: AbortSignal;
}

// setTimeout takes a 32 bit signed delay in Node and in browsers. Anything
// larger overflows and fires immediately, which on a long Retry-After means an
// instant retry rather than a long wait. Chunking keeps every individual timer
// well inside the range.
const MAX_TIMER_MS = 2_000_000_000;

/**
 * Sleep until a plan's deadline has passed.
 *
 * The loop re-reads the monotonic clock instead of trusting a single timer.
 * Timers under-deliver in ways that are outside this module's control: a
 * background browser tab has its timers throttled, a laptop suspends mid wait,
 * a busy event loop fires a timer late and, more dangerously, some runtimes
 * round a timer down and fire it a millisecond early. Re-arming against the
 * deadline turns all of that into extra iterations rather than an early retry.
 */
export async function waitFor(plan: RetryPlan, options: WaitOptions = {}): Promise<void> {
  const clock = options.clock ?? systemClock;
  const signal = options.signal;

  throwIfAborted(signal);
  if (plan.deadline.monotonicAt - clock.monotonicNow() <= 0) return;

  let onAbort: (() => void) | undefined;
  const aborted =
    signal === undefined
      ? undefined
      : new Promise<void>((resolve) => {
          onAbort = () => resolve();
          signal.addEventListener('abort', onAbort, { once: true });
        });

  try {
    for (;;) {
      const remaining = plan.deadline.monotonicAt - clock.monotonicNow();
      if (remaining <= 0) return;
      const sleeping = clock.sleep(Math.min(remaining, MAX_TIMER_MS));
      // Racing rather than checking after each chunk, so an abort during a long
      // wait is honoured immediately instead of at the end of the timer.
      await (aborted === undefined ? sleeping : Promise.race([sleeping, aborted]));
      throwIfAborted(signal);
    }
  } finally {
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal === undefined || !signal.aborted) return;
  const reason: unknown = signal.reason;
  if (reason !== undefined && reason !== null) throw reason;
  const error = new Error('The retry wait was aborted before the Retry-After deadline elapsed.');
  error.name = 'AbortError';
  throw error;
}
