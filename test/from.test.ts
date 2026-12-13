import { describe, expect, it } from 'vitest';
import { RetryAfterError, createManualClock, headersFrom, planRetry, planRetryFrom } from '../src/index.js';

const SERVER_NOW = Date.UTC(2026, 7, 4, 12, 0, 0);
const noJitter = { spreadRatio: 0, minSpreadMs: 0, maxSpreadMs: 0 };

function opts() {
  return { clock: createManualClock(SERVER_NOW + 40_000), jitter: noJitter };
}

describe('headersFrom', () => {
  it('passes fetch Headers through unchanged', () => {
    const headers = new Headers({ 'Retry-After': '5' });
    expect(headersFrom(headers)).toBe(headers);
  });

  it('reads the headers off a fetch Response', () => {
    const response = new Response(null, { status: 429, headers: { 'Retry-After': '5' } });
    expect(headersFrom(response)).toBe(response.headers);
  });

  it('reads a plain record of headers', () => {
    const record = { 'retry-after': '5' };
    expect(headersFrom(record)).toBe(record);
  });

  it('reads a node style message whose headers are a record', () => {
    const record = { 'retry-after': '5' };
    expect(headersFrom({ statusCode: 503, headers: record })).toBe(record);
  });

  it('reads an error that carries headers directly', () => {
    const headers = new Headers({ 'retry-after': '5' });
    const error = Object.assign(new Error('rate limited'), { status: 429, headers });
    expect(headersFrom(error)).toBe(headers);
  });

  it('reads an error that carries a response', () => {
    const record = { 'retry-after': '5' };
    const error = Object.assign(new Error('rate limited'), { response: { status: 429, headers: record } });
    expect(headersFrom(error)).toBe(record);
  });

  it('follows an error cause', () => {
    const response = new Response(null, { status: 429, headers: { 'Retry-After': '5' } });
    const error = new Error('wrapped', { cause: Object.assign(new Error('inner'), { response }) });
    expect(headersFrom(error)).toBe(response.headers);
  });

  it('returns null when there is nothing header shaped', () => {
    expect(headersFrom(null)).toBeNull();
    expect(headersFrom(undefined)).toBeNull();
    expect(headersFrom('retry-after: 5')).toBeNull();
    expect(headersFrom(new TypeError('fetch failed'))).toBeNull();
    expect(headersFrom({ response: undefined })).toBeNull();
    expect(headersFrom({ response: { status: 500 } })).toBeNull();
    expect(headersFrom([['retry-after', '5']])).toBeNull();
  });

  it('stops on a cyclic cause chain', () => {
    const a = new Error('a') as Error & { cause?: unknown };
    a.cause = a;
    expect(headersFrom(a)).toBeNull();
  });
});

describe('planRetryFrom', () => {
  it('plans from a Response exactly as planRetry does from its headers', () => {
    const response = new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
    const direct = planRetry(response.headers, opts());
    const adapted = planRetryFrom(response, opts());
    expect(adapted?.floorMs).toBe(30_000);
    expect(adapted?.waitMs).toBe(direct?.waitMs);
    expect(adapted?.source).toBe('delta-seconds');
  });

  it('plans from the HTTP date form in the server frame on a skewed client', () => {
    const error = Object.assign(new Error('overloaded'), {
      status: 503,
      headers: {
        date: new Date(SERVER_NOW).toUTCString(),
        'retry-after': new Date(SERVER_NOW + 30_000).toUTCString(),
      },
    });
    const plan = planRetryFrom(error, opts());
    expect(plan?.source).toBe('http-date');
    expect(plan?.floorMs).toBe(30_000);
  });

  it('returns null for an error with no response, and for headers with no Retry-After', () => {
    expect(planRetryFrom(new TypeError('fetch failed'), opts())).toBeNull();
    expect(planRetryFrom(new Response(null, { status: 500 }), opts())).toBeNull();
  });

  it('still refuses a malformed Retry-After instead of hiding it', () => {
    const response = new Response(null, { status: 429, headers: { 'Retry-After': 'soon' } });
    expect(() => planRetryFrom(response, opts())).toThrow(RetryAfterError);
  });
});
