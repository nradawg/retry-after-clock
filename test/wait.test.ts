import { describe, expect, it } from 'vitest';
import { type Clock, createManualClock, planRetry, waitFor } from '../src/index.js';

const noJitter = { spreadRatio: 0, minSpreadMs: 0 };

/** Wraps a manual clock and records every chunk it was asked to sleep for. */
function recordingClock(start = 0): { clock: Clock; chunks: number[] } {
  const inner = createManualClock(0, start);
  const chunks: number[] = [];
  return {
    chunks,
    clock: {
      wallNow: () => inner.wallNow(),
      monotonicNow: () => inner.monotonicNow(),
      sleep: (ms: number) => {
        chunks.push(ms);
        return inner.sleep(ms);
      },
    },
  };
}

describe('waitFor', () => {
  it('sleeps until the deadline and no longer', async () => {
    const { clock, chunks } = recordingClock();
    const plan = planRetry({ 'retry-after': '30' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    await waitFor(plan, { clock });
    expect(chunks).toEqual([30_000]);
    expect(plan.deadline.hasElapsed()).toBe(true);
  });

  it('returns immediately when the deadline has already passed', async () => {
    const { clock, chunks } = recordingClock();
    const plan = planRetry({ 'retry-after': '1' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    await clock.sleep(5_000);
    chunks.length = 0;
    await waitFor(plan, { clock });
    expect(chunks).toEqual([]);
  });

  it('splits a very long wait into chunks a 32 bit timer can hold', async () => {
    const { clock, chunks } = recordingClock();
    // Five million seconds, which is nearly two months and well past the point
    // where setTimeout overflows and fires immediately.
    const plan = planRetry({ 'retry-after': '5000000' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    await waitFor(plan, { clock });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk).toBeLessThan(2 ** 31 - 1);
    expect(chunks.reduce((a, b) => a + b, 0)).toBe(5_000_000_000);
  });

  it('resumes correctly when a timer fires early', async () => {
    const inner = createManualClock(0, 0);
    const chunks: number[] = [];
    // A runtime that rounds a timer down and returns a millisecond early. A
    // single-timer implementation would retry a millisecond before the server
    // said it was safe.
    const clock: Clock = {
      wallNow: () => inner.wallNow(),
      monotonicNow: () => inner.monotonicNow(),
      sleep: async (ms: number) => {
        chunks.push(ms);
        await inner.sleep(ms > 1 ? ms - 1 : ms);
      },
    };
    const plan = planRetry({ 'retry-after': '30' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    await waitFor(plan, { clock });
    expect(chunks.length).toBeGreaterThan(1);
    expect(inner.monotonicNow()).toBeGreaterThanOrEqual(plan.deadline.monotonicAt);
  });

  it('rejects when the signal is already aborted', async () => {
    const { clock } = recordingClock();
    const plan = planRetry({ 'retry-after': '30' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    const controller = new AbortController();
    controller.abort(new Error('shutting down'));
    await expect(waitFor(plan, { clock, signal: controller.signal })).rejects.toThrow('shutting down');
  });

  it('rejects part way through a long wait rather than at the end of it', async () => {
    const inner = createManualClock(0, 0);
    const clock: Clock = {
      wallNow: () => inner.wallNow(),
      monotonicNow: () => inner.monotonicNow(),
      // A sleep that never finishes, standing in for a wait of an hour.
      sleep: () => new Promise<void>(() => undefined),
    };
    const plan = planRetry({ 'retry-after': '3600' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    const controller = new AbortController();
    const pending = waitFor(plan, { clock, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
  });

  it('uses the abort reason when one was given', async () => {
    const inner = createManualClock(0, 0);
    const clock: Clock = {
      wallNow: () => inner.wallNow(),
      monotonicNow: () => inner.monotonicNow(),
      sleep: () => new Promise<void>(() => undefined),
    };
    const plan = planRetry({ 'retry-after': '3600' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    const controller = new AbortController();
    const pending = waitFor(plan, { clock, signal: controller.signal });
    controller.abort(new Error('client is shutting down'));
    await expect(pending).rejects.toThrow('client is shutting down');
  });

  it('waits the whole interval even when the wall clock jumps forward mid wait', async () => {
    const inner = createManualClock(1_000_000, 0);
    const chunks: number[] = [];
    const clock: Clock = {
      wallNow: () => inner.wallNow(),
      monotonicNow: () => inner.monotonicNow(),
      sleep: async (ms: number) => {
        chunks.push(ms);
        await inner.sleep(Math.min(ms, 5_000));
        // An NTP correction lands after the first chunk.
        if (chunks.length === 1) inner.stepWall(3_600_000);
      },
    };
    const plan = planRetry({ 'retry-after': '30' }, { clock, jitter: noJitter });
    if (plan === null) throw new Error('expected a plan');
    await waitFor(plan, { clock });
    expect(chunks.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30_000);
    expect(inner.monotonicNow()).toBe(30_000);
  });
});
