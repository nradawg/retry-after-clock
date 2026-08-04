import { type Clock, systemClock } from './clock.js';
import {
  type HeaderSource,
  RetryAfterError,
  parseAge,
  parseHttpDate,
  parseRetryAfter,
  readHeader,
} from './parse.js';

export interface JitterOptions {
  /** Width of the jitter window as a fraction of the server instructed floor. Defaults to 0.25. */
  spreadRatio?: number;
  /** Lower bound on the jitter window, so a floor of zero still disperses. Defaults to 250. */
  minSpreadMs?: number;
  /** Upper bound on the jitter window. Defaults to 30000. */
  maxSpreadMs?: number;
  /** Multiplier applied to the window per attempt beyond the first. Defaults to 1. */
  spreadGrowth?: number;
  /** Source of randomness, injectable so a test can pin the value. Defaults to Math.random. */
  random?: () => number;
  /**
   * A stable identifier for this client. When set, the position within the
   * jitter window is derived from it instead of from `random`, which keeps the
   * population evenly spread across every retry round rather than reshuffling
   * into a fresh set of collisions each time.
   */
  key?: string;
}

export interface PlanOptions {
  /** Time sources. Defaults to the system clock. */
  clock?: Clock;
  /** Monotonic reading taken when the request was sent. */
  requestSentAt?: number;
  /** Monotonic reading taken when the response was received. Also anchors the deadline. */
  responseReceivedAt?: number;
  /** Override the computed age of the response, in milliseconds. */
  ageMs?: number;
  jitter?: JitterOptions;
  /** Which attempt this is, counting from 1. Widens the jitter window, never the floor. */
  attempt?: number;
  /** Refuse to plan a wait longer than this. Defaults to Infinity. */
  maxWaitMs?: number;
  /** Floor applied after the server instruction, for clients that never want a hot loop. Defaults to 0. */
  minWaitMs?: number;
  /**
   * What to do when Retry-After is an HTTP-date and the response has no Date
   * header. `refuse` throws. `trust-client-clock` computes the wait the naive
   * way and accepts the skew. Defaults to `refuse`.
   */
  onMissingDate?: 'refuse' | 'trust-client-clock';
  /**
   * How far in the past, in the server's own frame, a Retry-After instant may
   * fall before it is treated as a broken header rather than as "retry now".
   * Defaults to 1000.
   */
  pastToleranceMs?: number;
}

export interface RetryDeadline {
  /** The monotonic reading at which the wait is over. */
  monotonicAt: number;
  /** Wall clock estimate of the same instant, for logs only. Do not compare against it. */
  estimatedWallAt: number;
  remainingMs(): number;
  hasElapsed(): boolean;
}

export interface RetryPlan {
  /** Total wait from the moment the response was received, jitter included. */
  waitMs: number;
  /** The server instructed minimum. Never retry before this has elapsed. */
  floorMs: number;
  /** How much was added on top of the floor to break up the herd. */
  jitterMs: number;
  /** Width of the window the jitter was drawn from. */
  spreadMs: number;
  /** Which of the two Retry-After forms the server used. */
  source: 'delta-seconds' | 'http-date';
  /** The interval the server asked for, before the age of the response was subtracted. */
  instructedMs: number;
  /** How long the response had already been in flight or in a cache when it arrived. */
  ageMs: number;
  /**
   * Client wall clock minus the server's wall clock, measured at planning time.
   * Reported for observability. Nothing in the computed wait depends on it,
   * which is the point.
   */
  skewMs: number | null;
  /** True when the age of the response consumed the whole interval. */
  clampedToZero: boolean;
  deadline: RetryDeadline;
}

const DEFAULT_JITTER: Required<Omit<JitterOptions, 'key'>> = {
  spreadRatio: 0.25,
  minSpreadMs: 250,
  maxSpreadMs: 30_000,
  spreadGrowth: 1,
  random: Math.random,
};

/**
 * Turn a response's headers into a retry plan, or into null when the server did
 * not give an instruction at all.
 *
 * A missing Retry-After is absence, not ambiguity, so it returns null and the
 * caller falls back to its own backoff. A Retry-After that is present but
 * cannot be resolved to a single interval throws, because the alternative is a
 * wait that is wrong by an amount nobody can see.
 */
export function planRetry(source: HeaderSource, options: PlanOptions = {}): RetryPlan | null {
  const clock = options.clock ?? systemClock;
  const retryAfterField = readHeader(source, 'retry-after');
  if (retryAfterField === null) return null;

  const attempt = options.attempt ?? 1;
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RetryAfterError(
      'INVALID_OPTION',
      `The attempt option was ${String(attempt)}, and attempts are counted from 1 as whole numbers. ` +
        'The value scales the jitter window by exponentiation, so a fractional or zero attempt silently produces a window of the wrong width. ' +
        'Pass 1 for the first retry after a failure.',
    );
  }

  const pastToleranceMs = options.pastToleranceMs ?? 1000;
  const minWaitMs = options.minWaitMs ?? 0;
  const maxWaitMs = options.maxWaitMs ?? Number.POSITIVE_INFINITY;
  if (minWaitMs > maxWaitMs) {
    throw new RetryAfterError(
      'INVALID_OPTION',
      `minWaitMs is ${minWaitMs} and maxWaitMs is ${maxWaitMs}, so every possible wait is both too short and too long at once. ` +
        'There is no interval that satisfies both bounds, so any plan produced here would violate one of them. ' +
        'Raise maxWaitMs or lower minWaitMs.',
    );
  }

  const anchorMonotonic = options.responseReceivedAt ?? clock.monotonicNow();

  // Round trip time measured entirely on the client's own monotonic clock, so
  // any skew against the server cancels out. RFC 9111 also defines an
  // apparent_age of (client receive time minus server Date), and that one is
  // deliberately not used here: it subtracts a server instant from a client
  // instant, which is the exact mistake this module exists to avoid.
  let responseDelayMs = 0;
  if (options.requestSentAt !== undefined || options.responseReceivedAt !== undefined) {
    if (options.requestSentAt === undefined || options.responseReceivedAt === undefined) {
      throw new RetryAfterError(
        'INVALID_OPTION',
        'Only one of requestSentAt and responseReceivedAt was provided, and the elapsed time of the request is the difference between them. ' +
          'With one of the two missing there is no way to tell how much of the retry interval was already spent in transit, and the resulting wait would be too long by that amount. ' +
          'Pass both readings from the same monotonic clock, or neither.',
      );
    }
    responseDelayMs = Math.max(0, options.responseReceivedAt - options.requestSentAt);
  }

  const ageField = readHeader(source, 'age');
  const ageHeaderMs = ageField === null ? 0 : parseAge(ageField);
  const ageMs = options.ageMs ?? ageHeaderMs + responseDelayMs;

  const dateField = readHeader(source, 'date');
  let serverDateMs: number | null = null;
  if (dateField !== null) {
    try {
      // The century window for the obsolete two digit year form is the only
      // place the client clock is consulted, and it is a hundred year window.
      serverDateMs = parseHttpDate(dateField.trim(), clock.wallNow());
    } catch {
      throw new RetryAfterError(
        'UNPARSABLE_DATE_HEADER',
        `The response Date header was "${dateField}", which is not a readable HTTP-date, so the server's own reading of the current time is unavailable. ` +
          "Every Retry-After computation here is done in the server's frame, and without a Date header there is no frame to work in. " +
          'Fix the origin, or pass onMissingDate: "trust-client-clock" to accept a wait that is wrong by the full amount of any clock skew.',
        dateField,
      );
    }
  }

  const parsed = parseRetryAfter(retryAfterField, serverDateMs ?? clock.wallNow());

  let instructedMs: number;
  if (parsed.kind === 'delta-seconds') {
    // A relative interval needs no clock at all. This is the form that already
    // survives skew, and it is why servers should prefer it.
    instructedMs = parsed.intervalMs;
  } else {
    let base = serverDateMs;
    if (base === null) {
      if ((options.onMissingDate ?? 'refuse') === 'refuse') {
        throw new RetryAfterError(
          'MISSING_DATE_HEADER',
          `Retry-After was sent as an HTTP-date ("${retryAfterField.trim()}") but the response carried no Date header, so there is no record of what the server thought the time was. ` +
            'Subtracting the client clock instead makes the wait wrong by the full amount of any skew: a client running forty seconds fast computes a wait of zero and retries straight back into the limiter. ' +
            'Ask the origin to send a Date header, which RFC 9110 requires on responses like this one, or pass onMissingDate: "trust-client-clock" to accept the error explicitly.',
          retryAfterField,
        );
      }
      // The escape hatch reconstructs the server's Date from the client clock by
      // rewinding the age of the response. It is still the client clock.
      base = clock.wallNow() - ageMs;
    }
    instructedMs = parsed.epochMs - base;
  }

  // A negative interval is only evidence of a broken server when it was
  // computed in the server's own frame. Under the trust-client-clock escape
  // hatch a negative value means the client clock is ahead, which is the error
  // the caller already agreed to absorb, so it clamps instead of throwing.
  if (serverDateMs !== null && instructedMs < -pastToleranceMs) {
    throw new RetryAfterError(
      'RETRY_BEFORE_RESPONSE',
      `Retry-After points ${Math.round(-instructedMs)} ms before the response's own Date header, so the server told this client to come back at an instant that had already passed when the response was written. ` +
        'Reading that as "retry now" would turn a server side formatting bug into a hot loop against a service that is already refusing requests. ' +
        'Fix the origin, or raise pastToleranceMs if this server is known to render the two fields seconds apart.',
      retryAfterField,
    );
  }
  if (instructedMs < 0) instructedMs = 0;

  const afterAge = instructedMs - ageMs;
  const clampedToZero = afterAge < 0;
  let floorMs = Math.max(0, afterAge);
  if (floorMs < minWaitMs) floorMs = minWaitMs;

  if (floorMs > maxWaitMs) {
    throw new RetryAfterError(
      'WAIT_EXCEEDS_MAX',
      `The server asked for a wait of ${Math.round(floorMs)} ms and maxWaitMs is ${maxWaitMs}. ` +
        'Clamping down to the limit would mean retrying earlier than the server said was safe, which is the failure this module exists to prevent, so the wait is refused instead. ' +
        'Give up on this request and surface the failure, or raise maxWaitMs if you are willing to wait that long.',
      retryAfterField,
    );
  }

  const { spreadMs, jitterMs } = computeJitter(floorMs, attempt, options.jitter ?? {});
  const waitMs = floorMs + jitterMs;

  let skewMs: number | null = null;
  if (serverDateMs !== null) {
    const elapsedSinceAnchor = clock.monotonicNow() - anchorMonotonic;
    const serverNowEstimate = serverDateMs + ageMs + elapsedSinceAnchor;
    skewMs = clock.wallNow() - serverNowEstimate;
  }

  return {
    waitMs,
    floorMs,
    jitterMs,
    spreadMs,
    source: parsed.kind,
    instructedMs,
    ageMs,
    skewMs,
    clampedToZero,
    deadline: createDeadline(clock, anchorMonotonic + waitMs),
  };
}

/**
 * Jitter is added on top of the floor and never subtracted from it.
 *
 * The usual full jitter recipe picks uniformly between zero and the backoff,
 * which is correct for a backoff a client chose for itself and wrong for one a
 * server handed down. Retry-After is a floor, not a target: half the population
 * arriving early is the same stampede the header was sent to prevent, only
 * sooner. So the window opens at the floor and extends upward.
 */
function computeJitter(
  floorMs: number,
  attempt: number,
  options: JitterOptions,
): { spreadMs: number; jitterMs: number } {
  const spreadRatio = options.spreadRatio ?? DEFAULT_JITTER.spreadRatio;
  const minSpreadMs = options.minSpreadMs ?? DEFAULT_JITTER.minSpreadMs;
  const maxSpreadMs = options.maxSpreadMs ?? DEFAULT_JITTER.maxSpreadMs;
  const spreadGrowth = options.spreadGrowth ?? DEFAULT_JITTER.spreadGrowth;

  for (const [name, value] of [
    ['spreadRatio', spreadRatio],
    ['minSpreadMs', minSpreadMs],
    ['maxSpreadMs', maxSpreadMs],
    ['spreadGrowth', spreadGrowth],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RetryAfterError(
        'INVALID_OPTION',
        `The jitter option ${name} was ${String(value)}, and it has to be a finite number that is not negative. ` +
          'A negative or non finite width would let the drawn offset fall below the server instructed floor, which is the one thing the jitter here must never do. ' +
          `Remove ${name} to take the default.`,
      );
    }
  }
  if (minSpreadMs > maxSpreadMs) {
    throw new RetryAfterError(
      'INVALID_OPTION',
      `minSpreadMs is ${minSpreadMs} and maxSpreadMs is ${maxSpreadMs}, so the jitter window has no width that satisfies both bounds. ` +
        'Whichever bound were applied last would silently win and the dispersion would not be the one that was configured. ' +
        'Set minSpreadMs at or below maxSpreadMs.',
    );
  }

  const base = Math.min(Math.max(floorMs * spreadRatio, minSpreadMs), maxSpreadMs);
  const spreadMs = Math.min(base * Math.pow(spreadGrowth, attempt - 1), maxSpreadMs);

  const fraction =
    options.key === undefined ? drawFraction(options.random ?? DEFAULT_JITTER.random) : hashFraction(options.key, attempt);

  return { spreadMs, jitterMs: Math.round(spreadMs * fraction) };
}

function drawFraction(random: () => number): number {
  const value = random();
  // A tokenizer or RNG returning NaN would make every later comparison false and
  // produce a NaN wait that only fails at the setTimeout call, far from here.
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1) {
    throw new RetryAfterError(
      'INVALID_RANDOM',
      `The random function returned ${String(value)}, and a jitter fraction has to be a number in the half open range from 0 up to 1. ` +
        'A value outside that range scales the jitter window past its configured width, and a NaN propagates into the deadline where it becomes an immediate retry rather than an error. ' +
        'Return Math.random() or an equivalent.',
    );
  }
  return value;
}

/**
 * FNV-1a over the client key and the attempt number. Mixing the attempt in
 * matters: with the key alone, two clients whose hashes land close together stay
 * close together forever and collide on every round.
 */
function hashFraction(key: string, attempt: number): number {
  const input = `${key}:${attempt}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x100000000;
}

function createDeadline(clock: Clock, monotonicAt: number): RetryDeadline {
  const remainingMs = () => Math.max(0, monotonicAt - clock.monotonicNow());
  return {
    monotonicAt,
    // Read once, at planning time, and labelled an estimate. It exists so a log
    // line can say roughly when the retry is due. Comparing against it later
    // would put the wall clock back in the critical path.
    estimatedWallAt: clock.wallNow() + remainingMs(),
    remainingMs,
    hasElapsed: () => clock.monotonicNow() >= monotonicAt,
  };
}
