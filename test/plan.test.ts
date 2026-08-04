import { describe, expect, it } from 'vitest';
import { RetryAfterError, createManualClock, planRetry } from '../src/index.js';

/** The instant the server believes it is, to the second. */
const SERVER_NOW = Date.UTC(2026, 7, 4, 12, 0, 0);

function imf(epochMs: number): string {
  return new Date(epochMs).toUTCString();
}

/**
 * The implementation this module exists to replace: read the header, subtract
 * the client clock, floor at zero. It passes any test whose client clock and
 * server clock are the same clock.
 */
function naiveWaitMs(retryAfter: string, clientWallNow: number): number {
  if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
  return Math.max(0, Date.parse(retryAfter) - clientWallNow);
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RetryAfterError) return error.code;
    throw error;
  }
  throw new Error('expected a RetryAfterError, but nothing was thrown');
}

const noJitter = { spreadRatio: 0, minSpreadMs: 0 };

describe('the delta-seconds form', () => {
  it('needs no clock at all', () => {
    const plan = planRetry({ 'retry-after': '30' }, { clock: createManualClock(0), jitter: noJitter });
    expect(plan?.source).toBe('delta-seconds');
    expect(plan?.floorMs).toBe(30_000);
    expect(plan?.waitMs).toBe(30_000);
  });

  it('reports no skew when there is no Date header to measure against', () => {
    const plan = planRetry({ 'retry-after': '30' }, { clock: createManualClock(0), jitter: noJitter });
    expect(plan?.skewMs).toBe(null);
  });

  it('returns null when the server gave no instruction', () => {
    expect(planRetry({ 'content-type': 'application/json' })).toBe(null);
  });
});

describe('a client clock that is wrong', () => {
  const headers = {
    date: imf(SERVER_NOW),
    'retry-after': imf(SERVER_NOW + 30_000),
  };

  it('waits the full interval when the client is forty seconds fast', () => {
    const clock = createManualClock(SERVER_NOW + 40_000);
    const plan = planRetry(headers, { clock, jitter: noJitter });
    expect(plan?.source).toBe('http-date');
    expect(plan?.floorMs).toBe(30_000);
  });

  it('is the case where the naive version retries immediately', () => {
    expect(naiveWaitMs(headers['retry-after'], SERVER_NOW + 40_000)).toBe(0);
  });

  it('waits the full interval when the client is forty seconds slow', () => {
    const clock = createManualClock(SERVER_NOW - 40_000);
    const plan = planRetry(headers, { clock, jitter: noJitter });
    expect(plan?.floorMs).toBe(30_000);
  });

  it('is the case where the naive version waits more than twice as long', () => {
    expect(naiveWaitMs(headers['retry-after'], SERVER_NOW - 40_000)).toBe(70_000);
  });

  it('produces the same wait across a wide range of client offsets', () => {
    const waits = new Set<number>();
    for (const offset of [-86_400_000, -60_000, -1, 0, 1, 60_000, 86_400_000]) {
      const plan = planRetry(headers, { clock: createManualClock(SERVER_NOW + offset), jitter: noJitter });
      waits.add(plan?.floorMs ?? -1);
    }
    expect([...waits]).toEqual([30_000]);
  });

  it('reports the skew it measured without using it', () => {
    const plan = planRetry(headers, { clock: createManualClock(SERVER_NOW + 40_000), jitter: noJitter });
    expect(plan?.skewMs).toBe(40_000);
    expect(plan?.floorMs).toBe(30_000);
  });

  it('agrees with the naive version only when the clocks happen to match', () => {
    const plan = planRetry(headers, { clock: createManualClock(SERVER_NOW), jitter: noJitter });
    expect(plan?.floorMs).toBe(naiveWaitMs(headers['retry-after'], SERVER_NOW));
  });
});

describe('an HTTP-date with no server frame to read it in', () => {
  it('refuses rather than reaching for the client clock', () => {
    const code = codeOf(() =>
      planRetry(
        { 'retry-after': imf(SERVER_NOW + 30_000) },
        { clock: createManualClock(SERVER_NOW + 40_000) },
      ),
    );
    expect(code).toBe('MISSING_DATE_HEADER');
  });

  it('says what to do about it', () => {
    let message = '';
    try {
      planRetry({ 'retry-after': imf(SERVER_NOW + 30_000) }, { clock: createManualClock(SERVER_NOW) });
    } catch (error) {
      message = (error as RetryAfterError).message;
    }
    expect(message).toContain('trust-client-clock');
    expect(message).toContain('Date header');
  });

  it('falls back to the client clock only when told to, and is then wrong by the skew', () => {
    const plan = planRetry(
      { 'retry-after': imf(SERVER_NOW + 30_000) },
      {
        clock: createManualClock(SERVER_NOW + 40_000),
        onMissingDate: 'trust-client-clock',
        jitter: noJitter,
      },
    );
    expect(plan?.floorMs).toBe(0);
  });

  it('refuses a Date header it cannot read', () => {
    const code = codeOf(() =>
      planRetry(
        { date: 'yesterday afternoon', 'retry-after': imf(SERVER_NOW + 30_000) },
        { clock: createManualClock(SERVER_NOW) },
      ),
    );
    expect(code).toBe('UNPARSABLE_DATE_HEADER');
  });
});

describe('the response was not new when it arrived', () => {
  it('subtracts the Age header from a delta-seconds interval', () => {
    const plan = planRetry({ 'retry-after': '30', age: '20' }, { clock: createManualClock(0), jitter: noJitter });
    expect(plan?.instructedMs).toBe(30_000);
    expect(plan?.ageMs).toBe(20_000);
    expect(plan?.floorMs).toBe(10_000);
  });

  it('subtracts the round trip measured on the client monotonic clock', () => {
    const plan = planRetry(
      { 'retry-after': '30' },
      { clock: createManualClock(0, 5_000), requestSentAt: 1_000, responseReceivedAt: 3_500, jitter: noJitter },
    );
    expect(plan?.ageMs).toBe(2_500);
    expect(plan?.floorMs).toBe(27_500);
  });

  it('adds the cache residence time and the round trip together', () => {
    const plan = planRetry(
      { 'retry-after': '30', age: '20' },
      { clock: createManualClock(0, 5_000), requestSentAt: 1_000, responseReceivedAt: 2_000, jitter: noJitter },
    );
    expect(plan?.ageMs).toBe(21_000);
    expect(plan?.floorMs).toBe(9_000);
  });

  it('does not let a skewed clock contaminate the age estimate', () => {
    // The RFC 9111 apparent_age would be (client receive time minus server Date),
    // which here is a full minute of pure skew. The age used is 20 seconds.
    const plan = planRetry(
      { date: imf(SERVER_NOW), 'retry-after': imf(SERVER_NOW + 30_000), age: '20' },
      { clock: createManualClock(SERVER_NOW + 60_000), jitter: noJitter },
    );
    expect(plan?.ageMs).toBe(20_000);
    expect(plan?.floorMs).toBe(10_000);
  });

  it('clamps to zero when the response outlived its own interval, and says so', () => {
    const plan = planRetry({ 'retry-after': '30', age: '45' }, { clock: createManualClock(0), jitter: noJitter });
    expect(plan?.clampedToZero).toBe(true);
    expect(plan?.floorMs).toBe(0);
  });

  it('still disperses a floor of zero, because the herd is unchanged', () => {
    const plan = planRetry(
      { 'retry-after': '30', age: '45' },
      { clock: createManualClock(0), jitter: { random: () => 0.5 } },
    );
    expect(plan?.floorMs).toBe(0);
    expect(plan?.spreadMs).toBe(250);
    expect(plan?.waitMs).toBe(125);
  });

  it('refuses half a round trip measurement', () => {
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { requestSentAt: 1_000 }))).toBe('INVALID_OPTION');
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { responseReceivedAt: 1_000 }))).toBe(
      'INVALID_OPTION',
    );
  });

  it('lets the caller override the age outright', () => {
    const plan = planRetry(
      { 'retry-after': '30', age: '20' },
      { clock: createManualClock(0), ageMs: 1_000, jitter: noJitter },
    );
    expect(plan?.floorMs).toBe(29_000);
  });
});

describe('instructions that cannot be honoured as written', () => {
  it('treats a Retry-After a moment before the Date header as retry now', () => {
    const plan = planRetry(
      { date: imf(SERVER_NOW), 'retry-after': imf(SERVER_NOW - 1_000) },
      { clock: createManualClock(SERVER_NOW), jitter: noJitter },
    );
    expect(plan?.floorMs).toBe(0);
  });

  it('refuses a Retry-After well before the Date header', () => {
    const code = codeOf(() =>
      planRetry(
        { date: imf(SERVER_NOW), 'retry-after': imf(SERVER_NOW - 3_600_000) },
        { clock: createManualClock(SERVER_NOW) },
      ),
    );
    expect(code).toBe('RETRY_BEFORE_RESPONSE');
  });

  it('refuses to clamp a long wait down to a configured maximum', () => {
    const code = codeOf(() =>
      planRetry({ 'retry-after': '3600' }, { clock: createManualClock(0), maxWaitMs: 60_000 }),
    );
    expect(code).toBe('WAIT_EXCEEDS_MAX');
  });

  it('explains that clamping would mean retrying early', () => {
    let message = '';
    try {
      planRetry({ 'retry-after': '3600' }, { clock: createManualClock(0), maxWaitMs: 60_000 });
    } catch (error) {
      message = (error as RetryAfterError).message;
    }
    expect(message).toContain('earlier than the server said');
  });

  it('applies a minimum wait for clients that never want a hot loop', () => {
    const plan = planRetry({ 'retry-after': '0' }, { clock: createManualClock(0), minWaitMs: 5_000, jitter: noJitter });
    expect(plan?.floorMs).toBe(5_000);
  });

  it('refuses bounds that cannot both be satisfied', () => {
    expect(
      codeOf(() => planRetry({ 'retry-after': '30' }, { minWaitMs: 10_000, maxWaitMs: 1_000 })),
    ).toBe('INVALID_OPTION');
  });

  it('refuses an attempt number that is not a whole number from one', () => {
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { attempt: 0 }))).toBe('INVALID_OPTION');
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { attempt: 1.5 }))).toBe('INVALID_OPTION');
  });
});

describe('the deadline', () => {
  it('is anchored at the moment the response was received, not at planning time', () => {
    const clock = createManualClock(0, 1_000);
    const plan = planRetry(
      { 'retry-after': '30' },
      { clock, requestSentAt: 500, responseReceivedAt: 600, jitter: noJitter },
    );
    // 30 seconds from receipt at monotonic 600, less the 100ms round trip.
    expect(plan?.deadline.monotonicAt).toBe(600 + 29_900);
  });

  it('counts down as monotonic time passes', () => {
    const clock = createManualClock(0, 0);
    const plan = planRetry({ 'retry-after': '30' }, { clock, jitter: noJitter });
    expect(plan?.deadline.remainingMs()).toBe(30_000);
    clock.advance(10_000);
    expect(plan?.deadline.remainingMs()).toBe(20_000);
    expect(plan?.deadline.hasElapsed()).toBe(false);
    clock.advance(20_000);
    expect(plan?.deadline.hasElapsed()).toBe(true);
  });

  it('ignores a wall clock step in the middle of the wait', () => {
    const clock = createManualClock(SERVER_NOW, 0);
    const plan = planRetry({ 'retry-after': '30' }, { clock, jitter: noJitter });
    clock.advance(1_000);
    // An NTP correction jumps the calendar forward by a minute. A deadline held
    // as a wall clock instant would now be in the past.
    clock.stepWall(60_000);
    expect(plan?.deadline.hasElapsed()).toBe(false);
    expect(plan?.deadline.remainingMs()).toBe(29_000);
    expect(clock.wallNow()).toBeGreaterThan(plan?.deadline.estimatedWallAt ?? 0);
  });

  it('never reports a negative remaining time', () => {
    const clock = createManualClock(0, 0);
    const plan = planRetry({ 'retry-after': '1' }, { clock, jitter: noJitter });
    clock.advance(10_000);
    expect(plan?.deadline.remainingMs()).toBe(0);
  });
});

describe('the randomness the jitter draws from', () => {
  it('refuses a source that returns NaN', () => {
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { jitter: { random: () => Number.NaN } }))).toBe(
      'INVALID_RANDOM',
    );
  });

  it('refuses a source that returns a value at or above one', () => {
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { jitter: { random: () => 1 } }))).toBe(
      'INVALID_RANDOM',
    );
  });

  it('refuses a negative draw, which would land the retry before the floor', () => {
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { jitter: { random: () => -0.5 } }))).toBe(
      'INVALID_RANDOM',
    );
  });
});
