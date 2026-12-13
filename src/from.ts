import type { HeaderSource } from './parse.js';
import { type PlanOptions, type RetryPlan, planRetry } from './plan.js';

const MAX_DEPTH = 4;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Find the headers inside whatever a failed call handed back.
 *
 * Accepted shapes, checked in this order:
 *   - something with a `get(name)` method (fetch `Headers`, a `Map`)
 *   - something with a `headers` property (fetch `Response`, node
 *     `IncomingMessage`, an SDK error that copies the response headers on)
 *   - something with a `response` property that has one of the above
 *   - an `Error` whose `cause` has one of the above
 *   - a plain record of header names to values
 *
 * Returns null when nothing header shaped is found, for example a network
 * error that never got a response. No header names are assumed here; the
 * shapes are structural, so no particular SDK is required or imported.
 */
export function headersFrom(input: unknown, depth = 0): HeaderSource | null {
  if (!isObject(input) || depth > MAX_DEPTH) return null;
  if (typeof input.get === 'function') return input as HeaderSource;
  if (isObject(input.headers)) return headersFrom(input.headers, depth + 1);
  if (isObject(input.response)) {
    const found = headersFrom(input.response, depth + 1);
    if (found !== null && !(found === input.response && !('headers' in input.response))) return found;
  }
  if (input instanceof Error) {
    return isObject(input.cause) ? headersFrom(input.cause, depth + 1) : null;
  }
  if (Array.isArray(input) || 'response' in input) return null;
  return input as HeaderSource;
}

/**
 * `planRetry` for callers holding a response or a thrown error rather than
 * headers. Returns null when no headers can be found or when the headers carry
 * no Retry-After, so the caller falls back to its own backoff in both cases.
 */
export function planRetryFrom(input: unknown, options: PlanOptions = {}): RetryPlan | null {
  const headers = headersFrom(input);
  return headers === null ? null : planRetry(headers, options);
}
