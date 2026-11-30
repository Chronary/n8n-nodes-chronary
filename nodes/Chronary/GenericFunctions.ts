import type { IDataObject, IExecuteSingleFunctions, IHttpRequestOptions, PreSendAction } from 'n8n-workflow';

/** Default the UI shows for Calendar → Create → Timezone. The API requires a timezone. */
export const DEFAULT_CALENDAR_TIMEZONE = 'UTC';

/** Default the UI shows for Agent → Create → Type. The API requires a type. */
export const DEFAULT_AGENT_TYPE = 'ai';

/**
 * Encode one ID as a single URL path segment (#2519). `encodeURIComponent`
 * keeps `/`, `?`, `#` and `%` inside the segment, so an ID like
 * `../agents/agt_1` can't turn Event → Cancel into a call on another
 * resource. Encoding leaves dots alone and a `.` / `..` segment would be
 * resolved before the request reaches the API, so those and an empty ID are
 * refused before anything is sent.
 */
export function encodePathSegment(value: unknown): string {
  const segment = value === undefined || value === null ? '' : String(value).trim();
  if (segment === '' || segment === '.' || segment === '..') {
    throw new Error(
      `Invalid ID ${JSON.stringify(segment)}: an ID must not be empty, "." or "..". No request was sent.`,
    );
  }
  return encodeURIComponent(segment);
}

/**
 * preSend that sets the request URL from a template such as
 * `/v1/calendars/{calendarId}/events`, filling each `{param}` with that node
 * parameter, encoded by `encodePathSegment`. Used instead of
 * `={{$parameter.x}}` URL expressions, which interpolate the ID raw.
 */
export function idPath(template: string): PreSendAction {
  return async function (
    this: IExecuteSingleFunctions,
    requestOptions: IHttpRequestOptions,
  ): Promise<IHttpRequestOptions> {
    requestOptions.url = template.replace(/\{(\w+)\}/g, (_m, name: string) =>
      encodePathSegment(this.getNodeParameter(name, '')),
    );
    return requestOptions;
  };
}

function bodyOf(requestOptions: IHttpRequestOptions): IDataObject {
  const body = requestOptions.body;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as IDataObject;
  }
  const fresh: IDataObject = {};
  requestOptions.body = fresh;
  return fresh;
}

/**
 * Calendar → Create.
 *
 * `POST /v1/calendars` has no `agent_id` body field (the API strips unknown
 * keys), so an Agent ID sent in the body was silently dropped and the calendar
 * was created without an owner. An agent-owned calendar is created at
 * `POST /v1/agents/{agent_id}/calendars` instead, so route there when an Agent
 * ID is set and never send it in the body. Both routes require `timezone`;
 * fill in the default the UI shows when the field wasn't added.
 */
export async function calendarCreatePreSend(
  this: IExecuteSingleFunctions,
  requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
  const fields = (this.getNodeParameter('calendarCreateFields', {}) ?? {}) as IDataObject;
  const rawAgentId = fields.agent_id;
  const agentId = rawAgentId === undefined || rawAgentId === null ? '' : String(rawAgentId).trim();

  requestOptions.url = agentId
    ? `/v1/agents/${encodePathSegment(agentId)}/calendars`
    : '/v1/calendars';

  const body = bodyOf(requestOptions);
  delete body.agent_id;
  if (typeof body.timezone !== 'string' || body.timezone.trim() === '') {
    body.timezone = DEFAULT_CALENDAR_TIMEZONE;
  }
  return requestOptions;
}

/**
 * Agent → Create. The API requires `type`, but the node offers it under
 * Additional Fields; send the default the UI shows when it wasn't added.
 */
export async function agentCreatePreSend(
  this: IExecuteSingleFunctions,
  requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
  const body = bodyOf(requestOptions);
  if (typeof body.type !== 'string' || body.type === '') {
    body.type = DEFAULT_AGENT_TYPE;
  }
  return requestOptions;
}

// ─── Date-times without a UTC offset (#2015) ──────────────────────────

/**
 * Every date-time the node sends, by where it goes. The API requires `Z` or
 * a numeric offset on each of these; `normaliseDateTimes` supplies one.
 * test/routing.test.ts fails if a `dateTime` field is sent under a key that
 * isn't listed here, or by an operation without `normaliseDateTimes`.
 */
export const DATE_TIME_FIELDS = {
  body: ['start_time', 'end_time'],
  qs: ['start', 'end'],
} as const;

/** `YYYY-MM-DD`, optionally followed by `T`/space and `HH:mm[:ss[.fraction]]`, with no offset. */
const OFFSET_LESS = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?$/;

const DAY_MS = 24 * 60 * 60 * 1000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      throw new Error(
        `Invalid workflow timezone ${JSON.stringify(timeZone)}: set a valid IANA timezone in the workflow settings. No request was sent.`,
      );
    }
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Milliseconds since the epoch for a UTC wall time; years 0–99 are not mapped to 19xx. */
function utcMs(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  return date.getTime();
}

/** The zone's UTC offset, in milliseconds, at `instant` (whole seconds). */
function offsetAt(formatter: Intl.DateTimeFormat, instant: number): number {
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const wall = utcMs(parts.year, parts.month, parts.day, parts.hour % 24, parts.minute, parts.second, 0);
  return wall - Math.floor(instant / 1000) * 1000;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/**
 * Give a date-time with no UTC offset the offset of `timeZone` at that wall
 * time, keeping the wall time the user picked (#2015). n8n's date picker
 * always emits `YYYY-MM-DDTHH:mm:ss` with no offset, which the API refuses.
 *
 * The offset is appended to the wall time as written, rather than converting
 * to `Z`, so an all-day event keeps the date the user wrote: the API reads
 * all-day dates as written when the request sets `all_day: true` (#2566).
 *
 * - A value that already has `Z` or an offset, or isn't a string, is returned
 *   unchanged, and so is any text this doesn't recognise (including out-of-range
 *   parts such as month 13 or year 0000): the API decides, and its 400 explains.
 * - A bare `YYYY-MM-DD` is local midnight.
 * - DST follows Temporal's `'compatible'` disambiguation (as Luxon does): a
 *   wall time that occurs twice (fall-back) takes the earlier instant; one that
 *   doesn't exist (spring-forward gap) is the instant the gap's length later.
 *   A gap time keeps its written wall time with the offset from before the
 *   transition (`02:30` → `02:30-05:00` in New York, which is 03:30 EDT), so an
 *   all-day bound at a skipped midnight (America/Santiago) keeps its date.
 * - An offset that isn't a whole minute (historic local mean time) can't be
 *   written as `±HH:MM`, so that instant is sent in UTC (`…Z`).
 *
 * `timeZone` may be a getter so the workflow timezone is read only when needed.
 */
export function withWorkflowOffset(value: unknown, timeZone: string | (() => string)): unknown {
  if (typeof value !== 'string') return value;
  const match = OFFSET_LESS.exec(value.trim());
  if (!match) return value;

  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0));
  const fraction = match[7];
  const ms = fraction === undefined ? 0 : Number(`${fraction}00`.slice(0, 3));
  if (
    year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) ||
    hour > 23 || minute > 59 || second > 59
  ) {
    return value;
  }

  const formatter = formatterFor(typeof timeZone === 'function' ? timeZone() : timeZone);
  const wall = utcMs(year, month, day, hour, minute, second, ms);
  const candidateOffsets = [offsetAt(formatter, wall - DAY_MS), offsetAt(formatter, wall + DAY_MS)];
  const validOffsets = candidateOffsets.filter((offset) => offsetAt(formatter, wall - offset) === offset);
  // Two valid readings (overlap): the larger offset is the earlier instant.
  // None (gap): the offset from before the transition, whose instant is the
  // gap's length later than the wall time reads.
  const offset = validOffsets.length > 0 ? Math.max(...validOffsets) : candidateOffsets[0];

  if (offset % 60_000 !== 0) return new Date(wall - offset).toISOString();

  const offsetMinutes = Math.abs(offset) / 60_000;
  return (
    `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}` +
    (fraction === undefined ? '' : `.${pad(ms, 3)}`) +
    `${offset < 0 ? '-' : '+'}${pad(Math.floor(offsetMinutes / 60))}:${pad(offsetMinutes % 60)}`
  );
}

/**
 * preSend for every operation that sends a date-time (Event → Create and
 * Update, Availability → Get): a value without an offset gets the workflow
 * timezone's offset (`withWorkflowOffset`); everything else is left as is.
 */
export async function normaliseDateTimes(
  this: IExecuteSingleFunctions,
  requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
  let timeZone: string | undefined;
  const workflowTimeZone = (): string => (timeZone ??= this.getTimezone());
  const targets: Array<[unknown, readonly string[]]> = [
    [requestOptions.body, DATE_TIME_FIELDS.body],
    [requestOptions.qs, DATE_TIME_FIELDS.qs],
  ];
  for (const [container, keys] of targets) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const fields = container as IDataObject;
    for (const key of keys) {
      if (key in fields) fields[key] = withWorkflowOffset(fields[key], workflowTimeZone) as IDataObject[string];
    }
  }
  return requestOptions;
}
