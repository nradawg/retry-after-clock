/**
 * Strict parsing of the header fields a retry decision depends on.
 *
 * Everything here refuses rather than guesses. A Retry-After value that cannot
 * be read with certainty is a value that will produce a wait which is wrong by
 * an unknown amount, and a wait that is wrong by an unknown amount is worse
 * than an exception, because the exception is visible.
 */

export type RetryAfterErrorCode =
  | 'EMPTY_FIELD'
  | 'MULTIPLE_VALUES'
  | 'NEGATIVE_DELAY'
  | 'DELAY_NOT_INTEGER'
  | 'DELAY_TOO_LARGE'
  | 'UNPARSABLE_HTTP_DATE'
  | 'NON_GMT_ZONE'
  | 'IMPOSSIBLE_CALENDAR_DATE'
  | 'WEEKDAY_MISMATCH'
  | 'MISSING_DATE_HEADER'
  | 'UNPARSABLE_DATE_HEADER'
  | 'UNPARSABLE_AGE_HEADER'
  | 'RETRY_BEFORE_RESPONSE'
  | 'WAIT_EXCEEDS_MAX'
  | 'INVALID_OPTION'
  | 'INVALID_RANDOM';

/** Every refusal in this module throws this, with a code you can branch on. */
export class RetryAfterError extends Error {
  readonly code: RetryAfterErrorCode;
  /** The offending field value, when the failure came from one. */
  readonly value: string | undefined;

  constructor(code: RetryAfterErrorCode, message: string, value?: string) {
    super(message);
    this.name = 'RetryAfterError';
    this.code = code;
    this.value = value;
  }
}

/**
 * Anything a response's headers might arrive as. Fetch `Headers` and a plain
 * record from `node:http` are both accepted, since the same retry code tends to
 * run against both.
 */
export type HeaderSource =
  | { get(name: string): string | null | undefined }
  | Record<string, string | string[] | number | undefined>;

function isGettable(source: HeaderSource): source is { get(name: string): string | null | undefined } {
  return typeof (source as { get?: unknown }).get === 'function';
}

/**
 * Case insensitive single value lookup. Repeated fields are a refusal rather
 * than a first-wins pick: Retry-After is a singleton field, so two of them mean
 * something upstream is rewriting the response and neither value is trustworthy.
 */
export function readHeader(source: HeaderSource, name: string): string | null {
  let raw: string | string[] | number | undefined | null;
  if (isGettable(source)) {
    raw = source.get(name);
  } else {
    const wanted = name.toLowerCase();
    for (const key of Object.keys(source)) {
      if (key.toLowerCase() === wanted) {
        raw = source[key];
        break;
      }
    }
  }
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    if (raw.length > 1) {
      throw new RetryAfterError(
        'MULTIPLE_VALUES',
        `The response carried ${raw.length} ${name} header fields (${raw.join(' | ')}), and ${name} is a singleton field. ` +
          'Picking one of them would mean guessing which hop wrote it, so no retry interval can be derived. ' +
          'Fix the proxy or origin that is appending a second value, or read the field yourself and pass a single string.',
      );
    }
    return raw[0] ?? null;
  }
  return String(raw);
}

export type ParsedRetryAfter =
  | { kind: 'delta-seconds'; intervalMs: number }
  | { kind: 'http-date'; epochMs: number };

// 1*DIGIT and nothing else. This regex is the whole defence against the trap
// described below, so it does not tolerate a sign, a decimal point, an
// exponent, or whitespace inside the value.
const DELAY_SECONDS = /^\d+$/;

/**
 * Parse a Retry-After field value.
 *
 * The delta-seconds branch is tried first, and that ordering is load bearing.
 * `Date.parse` accepts bare numbers as years in most engines, so a header of
 * `Retry-After: 2000` fed to a date parser first yields 2000-01-01, which is
 * roughly twenty six years in the past and produces a wait of zero. A parser
 * that reaches for `Date.parse` before checking for digits turns a thirty three
 * minute backoff into an immediate retry.
 *
 * `referenceEpochMs` is only consulted to choose a century for the two digit
 * year in the obsolete RFC 850 form.
 */
export function parseRetryAfter(field: string, referenceEpochMs: number): ParsedRetryAfter {
  const value = field.trim();
  if (value === '') {
    throw new RetryAfterError(
      'EMPTY_FIELD',
      'The Retry-After header was present but empty, so the server signalled that it has an opinion about when to retry and then did not say what it is. ' +
        'An empty field cannot be read as zero seconds, because zero seconds is a real instruction that a server would have written as "0". ' +
        'Treat the response as carrying no Retry-After at all, or fix the origin.',
      field,
    );
  }

  if (DELAY_SECONDS.test(value)) {
    // Beyond 15 digits the value stops being exactly representable as a double,
    // and an inexact backoff of that size is meaningless anyway.
    if (value.replace(/^0+/, '').length > 15) {
      throw new RetryAfterError(
        'DELAY_TOO_LARGE',
        `Retry-After was ${value} seconds, which is too large to represent exactly as a JavaScript number and is far longer than any process that would be waiting on it. ` +
          'Rounding it would produce a deadline that does not match what the server said. ' +
          'Treat a value this size as a permanent failure and stop retrying.',
        field,
      );
    }
    return { kind: 'delta-seconds', intervalMs: Number(value) * 1000 };
  }

  // Two joined delta-seconds values are the common shape of a repeated field
  // flattened by an intermediary, and they are worth naming precisely because
  // the alternative message would talk about dates.
  const parts = value.split(',').map((part) => part.trim());
  if (parts.length > 1 && parts.every((part) => DELAY_SECONDS.test(part))) {
    throw new RetryAfterError(
      'MULTIPLE_VALUES',
      `Retry-After was "${value}", which is two or more delay values joined into one field, so some hop between the origin and this client appended to a singleton header. ` +
        'Choosing the smaller one risks retrying before the origin is ready and choosing the larger one risks waiting on a value the origin never sent. ' +
        'Fix the intermediary that is appending the value.',
      field,
    );
  }

  if (value.startsWith('-') && DELAY_SECONDS.test(value.slice(1))) {
    throw new RetryAfterError(
      'NEGATIVE_DELAY',
      `Retry-After was "${value}", and delay-seconds is defined as one or more digits with no sign, so a negative value is not something a conforming server can mean. ` +
        'Reading it as "retry now" would send this client straight back into the limiter that just rejected it. ' +
        'Treat the response as carrying no usable Retry-After and fall back to your own backoff.',
      field,
    );
  }

  if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) {
    throw new RetryAfterError(
      'DELAY_NOT_INTEGER',
      `Retry-After was "${value}", which looks numeric but is not the unsigned integer number of seconds that delay-seconds requires. ` +
        'JavaScript would coerce it without complaint, and a sign, a fraction or an exponent usually means the server is printing a computed float, so the value it meant to send is unknown. ' +
        'Fall back to your own backoff for this response.',
      field,
    );
  }

  return { kind: 'http-date', epochMs: parseHttpDate(value, referenceEpochMs) };
}

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const IMF_FIXDATE =
  /^([A-Za-z]{3}), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ([A-Za-z+\-0-9]+)$/;
const RFC850_DATE =
  /^([A-Za-z]{6,9}), (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([A-Za-z+\-0-9]+)$/;
const ASCTIME_DATE = /^([A-Za-z]{3}) ([A-Za-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/**
 * Parse an HTTP-date in any of the three forms RFC 9110 requires a recipient to
 * accept, and refuse everything else.
 *
 * `Date.parse` is not used. It is specified to fall back to implementation
 * defined heuristics, and those heuristics differ between engines and versions:
 * abbreviations like EST are honoured, impossible days roll over into the next
 * month, and bare integers become years. Every one of those behaviours turns a
 * malformed header into a plausible looking instant rather than an error.
 */
export function parseHttpDate(value: string, referenceEpochMs: number): number {
  const imf = IMF_FIXDATE.exec(value);
  if (imf) {
    const [, dow = '', day = '', mon = '', year = '', hh = '', mm = '', ss = '', zone = ''] = imf;
    return assemble(value, dow, SHORT_DAYS, Number(year), mon, Number(day), hh, mm, ss, zone);
  }

  const rfc850 = RFC850_DATE.exec(value);
  if (rfc850) {
    const [, dow = '', day = '', mon = '', yy = '', hh = '', mm = '', ss = '', zone = ''] = rfc850;
    return assemble(
      value,
      dow,
      LONG_DAYS,
      expandTwoDigitYear(Number(yy), referenceEpochMs),
      mon,
      Number(day),
      hh,
      mm,
      ss,
      zone,
    );
  }

  const asctime = ASCTIME_DATE.exec(value);
  if (asctime) {
    const [, dow = '', mon = '', day = '', hh = '', mm = '', ss = '', year = ''] = asctime;
    // asctime carries no zone at all. RFC 9110 states that the value is always
    // GMT, so there is nothing to check and nothing to guess.
    return assemble(value, dow, SHORT_DAYS, Number(year), mon, Number(day.trim()), hh, mm, ss, 'GMT');
  }

  throw new RetryAfterError(
    'UNPARSABLE_HTTP_DATE',
    `Retry-After was "${value}", which is neither an integer number of seconds nor an HTTP-date in any of the three forms RFC 9110 defines ` +
      '(IMF-fixdate such as "Sun, 06 Nov 1994 08:49:37 GMT", RFC 850 such as "Sunday, 06-Nov-94 08:49:37 GMT", or asctime such as "Sun Nov  6 08:49:37 1994"). ' +
      'Handing it to Date.parse would produce an instant on some engines and NaN on others, so there is no value here that can be trusted. ' +
      'Fall back to your own backoff for this response.',
    value,
  );
}

function assemble(
  original: string,
  dowName: string,
  dayNames: readonly string[],
  year: number,
  monthName: string,
  day: number,
  hh: string,
  mm: string,
  ss: string,
  zone: string,
): number {
  if (zone !== 'GMT') {
    throw new RetryAfterError(
      'NON_GMT_ZONE',
      `The HTTP-date "${original}" ends in "${zone}", and HTTP-date is defined to always be GMT spelled exactly that way. ` +
        (zone === 'UTC'
          ? 'UTC names the same offset, but accepting near misses is how a parser ends up also accepting EST or +0100, which shift the instant by hours and silently change the wait. '
          : 'A named zone or a numeric offset moves the instant by up to a day and would make the computed wait wrong by that amount. ') +
        'Fix the origin so it formats the field as RFC 9110 requires.',
      original,
    );
  }

  if (!dayNames.includes(dowName)) {
    throw new RetryAfterError(
      'UNPARSABLE_HTTP_DATE',
      `The HTTP-date "${original}" begins with "${dowName}", which is not one of the seven English day names HTTP-date allows, matched exactly for case. ` +
        'A lowercased or translated day name means the field was produced by a general purpose date formatter rather than an HTTP one, so the rest of it cannot be trusted either. ' +
        'Fix the origin so it formats the field as RFC 9110 requires.',
      original,
    );
  }

  const monthIndex = MONTHS.indexOf(monthName);
  if (monthIndex < 0) {
    throw new RetryAfterError(
      'UNPARSABLE_HTTP_DATE',
      `The HTTP-date "${original}" names the month "${monthName}", which is not one of the twelve three letter English abbreviations HTTP-date allows, matched exactly for case. ` +
        'A locale translated or lowercased month usually means the server formatted the date with a general purpose formatter rather than an HTTP one, so the rest of the field is suspect too. ' +
        'Fix the origin so it formats the field as RFC 9110 requires.',
      original,
    );
  }

  const hours = Number(hh);
  const minutes = Number(mm);
  const seconds = Number(ss);
  const maxDay = daysInMonth(year, monthIndex);
  if (day < 1 || day > maxDay || hours > 23 || minutes > 59 || seconds > 60) {
    throw new RetryAfterError(
      'IMPOSSIBLE_CALENDAR_DATE',
      `The HTTP-date "${original}" does not describe a real instant: ${monthName} ${year} has ${maxDay} days and the time of day must be within 23:59:60. ` +
        'Date.parse rolls values like this forward into the following month or hour, which yields a confident looking instant that the server never meant. ' +
        'Fall back to your own backoff for this response.',
      original,
    );
  }

  // Second 60 is left to roll over into the next minute. A leap second is a real
  // instant that a correctly configured server can emit, and the alternative is
  // rejecting a header that is more accurate than the parser.
  const epochMs = Date.UTC(year, monthIndex, day, hours, minutes, seconds);

  const expectedDow = dayNames[new Date(epochMs).getUTCDay()];
  if (dowName !== expectedDow) {
    throw new RetryAfterError(
      'WEEKDAY_MISMATCH',
      `The HTTP-date "${original}" says ${dowName}, but that calendar date falls on a ${expectedDow}. ` +
        'The day name is redundant with the rest of the field, so a disagreement means one of the two halves was corrupted or hand edited and there is no way to tell which. ' +
        'Fall back to your own backoff for this response.',
      original,
    );
  }

  return epochMs;
}

function daysInMonth(year: number, monthIndex: number): number {
  if (monthIndex === 1) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return monthIndex === 3 || monthIndex === 5 || monthIndex === 8 || monthIndex === 10 ? 30 : 31;
}

/**
 * RFC 9110 rule for the obsolete two digit year: a timestamp that appears to be
 * more than fifty years in the future is the most recent past year ending in the
 * same two digits. The reference instant only picks a century, so a client clock
 * would have to be wrong by decades to change the answer.
 */
function expandTwoDigitYear(yy: number, referenceEpochMs: number): number {
  const referenceYear = new Date(referenceEpochMs).getUTCFullYear();
  const century = Math.floor(referenceYear / 100) * 100;
  let year = century + yy;
  if (year - referenceYear > 50) year -= 100;
  return year;
}

/**
 * Parse an Age field. Invalid values are refused rather than defaulted to zero,
 * because a zero Age on a response that actually sat in a cache understates the
 * elapsed time and produces a retry that is early by the residence time.
 */
export function parseAge(field: string): number {
  const value = field.trim();
  if (DELAY_SECONDS.test(value) && value.length <= 15) {
    return Number(value) * 1000;
  }
  throw new RetryAfterError(
    'UNPARSABLE_AGE_HEADER',
    `The Age header was "${field}", and Age is defined as an integer number of seconds with no sign. ` +
      'Age is subtracted from the retry interval, so reading a malformed value as zero would produce a retry that is early by however long the response actually sat in a cache. ' +
      'Pass ageMs explicitly if you have a better estimate, or fix the cache that is writing the field.',
    field,
  );
}
