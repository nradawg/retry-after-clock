import { describe, expect, it } from 'vitest';
import { RetryAfterError, createManualClock, planRetry } from '../src/index.js';

const POPULATION = 5_000;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RetryAfterError) return error.code;
    throw error;
  }
  throw new Error('expected a RetryAfterError, but nothing was thrown');
}

/** Largest number of clients that land in any single bucket of `width` ms. */
function peakBucket(waits: readonly number[], width: number): number {
  const buckets = new Map<number, number>();
  let peak = 0;
  for (const wait of waits) {
    const bucket = Math.floor(wait / width);
    const count = (buckets.get(bucket) ?? 0) + 1;
    buckets.set(bucket, count);
    if (count > peak) peak = count;
  }
  return peak;
}

/** A deterministic generator, so a herd test never fails once in a thousand runs. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x100000000;
  };
}

describe('five thousand clients told Retry-After: 30', () => {
  it('all return in the same millisecond under the obvious implementation', () => {
    const waits = Array.from({ length: POPULATION }, () => 30 * 1000);
    expect(peakBucket(waits, 1)).toBe(POPULATION);
  });

  it('are spread across the window when the plan does the dispersing', () => {
    const random = seeded(20260804);
    const waits = Array.from({ length: POPULATION }, () => {
      const plan = planRetry({ 'retry-after': '30' }, { clock: createManualClock(0), jitter: { random } });
      return plan?.waitMs ?? -1;
    });
    // Default spread is a quarter of the floor, so 7500 ms of window. Even a
    // generous 100 ms bucket should hold well under one percent of the herd.
    expect(peakBucket(waits, 100)).toBeLessThan(POPULATION / 50);
    expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(7_000);
  });

  it('never sends one of them back before the server said', () => {
    const random = seeded(7);
    for (let i = 0; i < POPULATION; i++) {
      const plan = planRetry({ 'retry-after': '30' }, { clock: createManualClock(0), jitter: { random } });
      expect(plan?.waitMs).toBeGreaterThanOrEqual(30_000);
      expect(plan?.waitMs).toBeLessThanOrEqual(30_000 + 7_500);
    }
  });

  it('stays spread across three rounds when each client keys off its own identity', () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const waits = Array.from({ length: POPULATION }, (_unused, index) => {
        const plan = planRetry(
          { 'retry-after': '30' },
          { clock: createManualClock(0), attempt, jitter: { key: `client-${index}` } },
        );
        return plan?.waitMs ?? -1;
      });
      expect(peakBucket(waits, 100)).toBeLessThan(POPULATION / 50);
    }
  });

  it('gives a given client a stable position within one round and a different one in the next', () => {
    const wait = (attempt: number) =>
      planRetry(
        { 'retry-after': '30' },
        { clock: createManualClock(0), attempt, jitter: { key: 'client-42' } },
      )?.waitMs;
    expect(wait(1)).toBe(wait(1));
    expect(wait(1)).not.toBe(wait(2));
  });

  it('does not let two clients with adjacent keys stay adjacent forever', () => {
    const gap = (attempt: number) => {
      const a = planRetry(
        { 'retry-after': '30' },
        { clock: createManualClock(0), attempt, jitter: { key: 'client-1000' } },
      )?.waitMs;
      const b = planRetry(
        { 'retry-after': '30' },
        { clock: createManualClock(0), attempt, jitter: { key: 'client-1001' } },
      )?.waitMs;
      return Math.abs((a ?? 0) - (b ?? 0));
    };
    expect(gap(1)).not.toBe(gap(2));
  });
});

describe('the shape of the jitter window', () => {
  it('opens at the floor and extends upward, never downward', () => {
    for (const fraction of [0, 0.001, 0.25, 0.5, 0.75, 0.999]) {
      const plan = planRetry(
        { 'retry-after': '30' },
        { clock: createManualClock(0), jitter: { random: () => fraction } },
      );
      expect(plan?.waitMs).toBeGreaterThanOrEqual(plan?.floorMs ?? Number.NaN);
      expect(plan?.jitterMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('is a quarter of the floor by default', () => {
    const plan = planRetry(
      { 'retry-after': '120' },
      { clock: createManualClock(0), jitter: { random: () => 0.5 } },
    );
    expect(plan?.spreadMs).toBe(30_000);
    expect(plan?.waitMs).toBe(120_000 + 15_000);
  });

  it('has a floor of its own so short intervals still disperse', () => {
    const plan = planRetry(
      { 'retry-after': '1' },
      { clock: createManualClock(0), jitter: { random: () => 1 - Number.EPSILON } },
    );
    expect(plan?.spreadMs).toBe(250);
    expect(plan?.waitMs).toBeGreaterThan(1_000);
    expect(plan?.waitMs).toBeLessThanOrEqual(1_250);
  });

  it('is capped so an hour long backoff does not scatter over a quarter of an hour', () => {
    const plan = planRetry(
      { 'retry-after': '3600' },
      { clock: createManualClock(0), jitter: { random: () => 0.5 } },
    );
    expect(plan?.spreadMs).toBe(30_000);
  });

  it('can be switched off entirely, and then reproduces the exact instruction', () => {
    const plan = planRetry(
      { 'retry-after': '30' },
      { clock: createManualClock(0), jitter: { spreadRatio: 0, minSpreadMs: 0 } },
    );
    expect(plan?.waitMs).toBe(30_000);
    expect(plan?.jitterMs).toBe(0);
  });

  it('widens with the attempt number without moving the floor', () => {
    const plans = [1, 2, 3].map((attempt) =>
      planRetry(
        { 'retry-after': '30' },
        {
          clock: createManualClock(0),
          attempt,
          jitter: { random: () => 0.5, spreadGrowth: 2, maxSpreadMs: 120_000 },
        },
      ),
    );
    expect(plans.map((plan) => plan?.spreadMs)).toEqual([7_500, 15_000, 30_000]);
    for (const plan of plans) expect(plan?.floorMs).toBe(30_000);
  });

  it('respects the cap even as the attempt number climbs', () => {
    const plan = planRetry(
      { 'retry-after': '30' },
      {
        clock: createManualClock(0),
        attempt: 20,
        jitter: { random: () => 0.5, spreadGrowth: 2, maxSpreadMs: 60_000 },
      },
    );
    expect(plan?.spreadMs).toBe(60_000);
  });

  it('refuses a negative or non finite window', () => {
    expect(codeOf(() => planRetry({ 'retry-after': '30' }, { jitter: { spreadRatio: -1 } }))).toBe(
      'INVALID_OPTION',
    );
    expect(
      codeOf(() => planRetry({ 'retry-after': '30' }, { jitter: { maxSpreadMs: Number.NaN } })),
    ).toBe('INVALID_OPTION');
  });

  it('refuses bounds that contradict each other', () => {
    expect(
      codeOf(() =>
        planRetry({ 'retry-after': '30' }, { jitter: { minSpreadMs: 10_000, maxSpreadMs: 100 } }),
      ),
    ).toBe('INVALID_OPTION');
  });
});
