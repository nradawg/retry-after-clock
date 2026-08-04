import { describe, expect, it } from 'vitest';
import { RetryAfterError, parseAge, parseHttpDate, parseRetryAfter, readHeader } from '../src/index.js';

const REFERENCE = Date.UTC(2026, 7, 4, 12, 0, 0);

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof RetryAfterError) return error.code;
    throw error;
  }
  throw new Error('expected a RetryAfterError, but nothing was thrown');
}

describe('delay-seconds', () => {
  it('reads a plain integer as seconds', () => {
    expect(parseRetryAfter('30', REFERENCE)).toEqual({ kind: 'delta-seconds', intervalMs: 30_000 });
  });

  it('accepts zero as a real instruction', () => {
    expect(parseRetryAfter('0', REFERENCE)).toEqual({ kind: 'delta-seconds', intervalMs: 0 });
  });

  it('tolerates the optional whitespace HTTP allows around a field value', () => {
    expect(parseRetryAfter('  120  ', REFERENCE)).toEqual({ kind: 'delta-seconds', intervalMs: 120_000 });
  });

  it('accepts leading zeros', () => {
    expect(parseRetryAfter('007', REFERENCE)).toEqual({ kind: 'delta-seconds', intervalMs: 7_000 });
  });

  it('refuses an empty field instead of reading it as zero', () => {
    expect(codeOf(() => parseRetryAfter('', REFERENCE))).toBe('EMPTY_FIELD');
    expect(codeOf(() => parseRetryAfter('   ', REFERENCE))).toBe('EMPTY_FIELD');
  });

  it('refuses a negative delay rather than retrying immediately', () => {
    expect(codeOf(() => parseRetryAfter('-5', REFERENCE))).toBe('NEGATIVE_DELAY');
  });

  it('refuses a signed, fractional or exponent delay', () => {
    expect(codeOf(() => parseRetryAfter('+30', REFERENCE))).toBe('DELAY_NOT_INTEGER');
    expect(codeOf(() => parseRetryAfter('1.5', REFERENCE))).toBe('DELAY_NOT_INTEGER');
    expect(codeOf(() => parseRetryAfter('1e3', REFERENCE))).toBe('DELAY_NOT_INTEGER');
  });

  it('refuses two delay values joined into one field', () => {
    expect(codeOf(() => parseRetryAfter('30, 60', REFERENCE))).toBe('MULTIPLE_VALUES');
  });

  it('refuses a delay too large to represent exactly', () => {
    expect(codeOf(() => parseRetryAfter('99999999999999999999', REFERENCE))).toBe('DELAY_TOO_LARGE');
  });

  it('refuses a hex literal', () => {
    expect(codeOf(() => parseRetryAfter('0x10', REFERENCE))).toBe('UNPARSABLE_HTTP_DATE');
  });
});

describe('the bare number that Date.parse turns into a year', () => {
  it('reads 2000 as 2000 seconds', () => {
    expect(parseRetryAfter('2000', REFERENCE)).toEqual({ kind: 'delta-seconds', intervalMs: 2_000_000 });
  });

  it('is a value Date.parse would place decades in the past', () => {
    // The trap in one assertion: a parser that reaches for Date.parse before
    // checking for digits turns a thirty three minute backoff into a wait of
    // zero, because 2000 is a perfectly good year.
    const naive = Date.parse('2000');
    expect(Number.isNaN(naive)).toBe(false);
    expect(naive).toBeLessThan(REFERENCE);
    expect(Math.max(0, naive - REFERENCE)).toBe(0);
  });

  it('reads 2030 as 2030 seconds and not as a date in the future either', () => {
    expect(parseRetryAfter('2030', REFERENCE)).toEqual({ kind: 'delta-seconds', intervalMs: 2_030_000 });
  });
});

describe('HTTP-date', () => {
  const NOV_6_1994 = Date.UTC(1994, 10, 6, 8, 49, 37);

  it('reads IMF-fixdate', () => {
    expect(parseHttpDate('Sun, 06 Nov 1994 08:49:37 GMT', REFERENCE)).toBe(NOV_6_1994);
  });

  it('reads the obsolete RFC 850 form and windows the two digit year', () => {
    expect(parseHttpDate('Sunday, 06-Nov-94 08:49:37 GMT', REFERENCE)).toBe(NOV_6_1994);
  });

  it('keeps a two digit year in the current century when it is not far in the future', () => {
    // 04 Aug 2026 is a Tuesday.
    expect(parseHttpDate('Tuesday, 04-Aug-26 12:00:00 GMT', REFERENCE)).toBe(REFERENCE);
  });

  it('reads the obsolete asctime form with a space padded day', () => {
    expect(parseHttpDate('Sun Nov  6 08:49:37 1994', REFERENCE)).toBe(NOV_6_1994);
  });

  it('reads asctime with a two digit day', () => {
    expect(parseHttpDate('Tue Aug 04 12:00:00 2026', REFERENCE)).toBe(REFERENCE);
  });

  it('refuses a named zone that would shift the instant by hours', () => {
    expect(codeOf(() => parseHttpDate('Sun, 06 Nov 1994 08:49:37 EST', REFERENCE))).toBe('NON_GMT_ZONE');
  });

  it('refuses a numeric offset', () => {
    expect(codeOf(() => parseHttpDate('Sun, 06 Nov 1994 08:49:37 +0000', REFERENCE))).toBe('NON_GMT_ZONE');
  });

  it('refuses UTC as a spelling of GMT, and says why', () => {
    let message = '';
    try {
      parseHttpDate('Sun, 06 Nov 1994 08:49:37 UTC', REFERENCE);
    } catch (error) {
      message = (error as RetryAfterError).message;
    }
    expect(message).toContain('UTC names the same offset');
  });

  it('refuses a day that does not exist in that month', () => {
    expect(codeOf(() => parseHttpDate('Fri, 30 Feb 2024 00:00:00 GMT', REFERENCE))).toBe(
      'IMPOSSIBLE_CALENDAR_DATE',
    );
  });

  it('refuses 29 February in a common year', () => {
    expect(codeOf(() => parseHttpDate('Wed, 29 Feb 2023 00:00:00 GMT', REFERENCE))).toBe(
      'IMPOSSIBLE_CALENDAR_DATE',
    );
  });

  it('accepts 29 February in a leap year', () => {
    expect(parseHttpDate('Thu, 29 Feb 2024 00:00:00 GMT', REFERENCE)).toBe(Date.UTC(2024, 1, 29));
  });

  it('rolls Feb 30 forward when Date.parse is used instead, which is the failure being avoided', () => {
    const rolled = Date.parse('Feb 30 2024 00:00:00 GMT');
    expect(Number.isNaN(rolled)).toBe(false);
    expect(rolled).toBe(Date.UTC(2024, 2, 1));
  });

  it('refuses an out of range time of day', () => {
    expect(codeOf(() => parseHttpDate('Sun, 06 Nov 1994 24:00:00 GMT', REFERENCE))).toBe(
      'IMPOSSIBLE_CALENDAR_DATE',
    );
    expect(codeOf(() => parseHttpDate('Sun, 06 Nov 1994 08:60:00 GMT', REFERENCE))).toBe(
      'IMPOSSIBLE_CALENDAR_DATE',
    );
  });

  it('accepts a leap second and rolls it into the following minute', () => {
    expect(parseHttpDate('Sun, 06 Nov 1994 08:49:60 GMT', REFERENCE)).toBe(Date.UTC(1994, 10, 6, 8, 50, 0));
  });

  it('refuses a day name that disagrees with the calendar date', () => {
    expect(codeOf(() => parseHttpDate('Mon, 06 Nov 1994 08:49:37 GMT', REFERENCE))).toBe('WEEKDAY_MISMATCH');
  });

  it('refuses a lowercased month name', () => {
    expect(codeOf(() => parseHttpDate('Sun, 06 nov 1994 08:49:37 GMT', REFERENCE))).toBe(
      'UNPARSABLE_HTTP_DATE',
    );
  });

  it('refuses a lowercased day name', () => {
    expect(codeOf(() => parseHttpDate('sun, 06 Nov 1994 08:49:37 GMT', REFERENCE))).toBe(
      'UNPARSABLE_HTTP_DATE',
    );
  });

  it('refuses a shape no HTTP-date form defines', () => {
    expect(codeOf(() => parseHttpDate('1994-11-06T08:49:37Z', REFERENCE))).toBe('UNPARSABLE_HTTP_DATE');
    expect(codeOf(() => parseHttpDate('tomorrow', REFERENCE))).toBe('UNPARSABLE_HTTP_DATE');
  });

  it('refuses an ISO 8601 timestamp that Date.parse would happily accept', () => {
    expect(Number.isNaN(Date.parse('1994-11-06T08:49:37Z'))).toBe(false);
    expect(codeOf(() => parseRetryAfter('1994-11-06T08:49:37Z', REFERENCE))).toBe('UNPARSABLE_HTTP_DATE');
  });
});

describe('readHeader', () => {
  it('reads from a fetch Headers object', () => {
    expect(readHeader(new Headers({ 'retry-after': '30' }), 'retry-after')).toBe('30');
  });

  it('reads from a plain record regardless of key case', () => {
    expect(readHeader({ 'Retry-After': '30' }, 'retry-after')).toBe('30');
    expect(readHeader({ RETRY_AFTER: '30', 'retry-after': '45' }, 'Retry-After')).toBe('45');
  });

  it('reads a single element array, as node:http produces for some fields', () => {
    expect(readHeader({ 'retry-after': ['30'] }, 'retry-after')).toBe('30');
  });

  it('refuses two values of a singleton field', () => {
    expect(codeOf(() => readHeader({ 'retry-after': ['30', '60'] }, 'retry-after'))).toBe('MULTIPLE_VALUES');
  });

  it('returns null when the field is absent or empty as an array', () => {
    expect(readHeader({}, 'retry-after')).toBe(null);
    expect(readHeader({ 'retry-after': [] }, 'retry-after')).toBe(null);
    expect(readHeader(new Headers(), 'retry-after')).toBe(null);
  });

  it('coerces a numeric value, which some frameworks set', () => {
    expect(readHeader({ 'retry-after': 30 }, 'retry-after')).toBe('30');
  });
});

describe('Age', () => {
  it('reads seconds', () => {
    expect(parseAge('20')).toBe(20_000);
  });

  it('refuses a malformed value instead of defaulting it to zero', () => {
    expect(codeOf(() => parseAge('abc'))).toBe('UNPARSABLE_AGE_HEADER');
    expect(codeOf(() => parseAge('-1'))).toBe('UNPARSABLE_AGE_HEADER');
    expect(codeOf(() => parseAge('2.5'))).toBe('UNPARSABLE_AGE_HEADER');
  });
});
