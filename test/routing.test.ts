// Resolves the HTTP request each node operation sends, the way n8n's
// declarative routing does for the features this node uses:
//   - fields shown by `displayOptions.show`,
//   - the selected operation option's `routing.request` (`={{$parameter.x}}` URLs),
//   - `routing.send` body/query values on top-level fields and collection options,
//   - then every collected `routing.send.preSend`, run against the assembled request.
// No n8n runtime is needed: n8n-workflow only supplies types here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  IDataObject,
  IExecuteSingleFunctions,
  IHttpRequestOptions,
  INodeProperties,
  INodePropertyOptions,
  PreSendAction,
} from 'n8n-workflow';

import { Chronary } from '../nodes/Chronary/Chronary.node';
import { DATE_TIME_FIELDS, normaliseDateTimes, withWorkflowOffset } from '../nodes/Chronary/GenericFunctions';

type Params = Record<string, unknown>;

interface ResolvedRequest {
  method: string;
  url: string;
  body: IDataObject;
  qs: IDataObject;
}

const properties = new Chronary().description.properties;

function isShown(prop: INodeProperties, params: Params): boolean {
  const show = prop.displayOptions?.show;
  if (!show) return true;
  return Object.entries(show).every(([key, values]) => (values as unknown[]).includes(params[key]));
}

function evalUrl(url: string, params: Params): string {
  if (!url.startsWith('=')) return url;
  const resolved = url.slice(1).replace(/\{\{\s*\$parameter\.(\w+)\s*\}\}/g, (_m, name: string) => {
    assert.ok(params[name] !== undefined, `URL needs parameter ${name}`);
    return String(params[name]);
  });
  assert.ok(!resolved.includes('{{'), `unsupported URL expression: ${url}`);
  return resolved;
}

interface ResolveOptions {
  /** What `this.getTimezone()` returns (the workflow timezone). Default America/New_York. */
  timeZone?: string;
  /** Counts `getTimezone()` calls. */
  timezoneReads?: { count: number };
}

async function resolveRequest(params: Params, opts: ResolveOptions = {}): Promise<ResolvedRequest> {
  let method = '';
  let url = '';
  const body: IDataObject = {};
  const qs: IDataObject = {};
  const preSend: PreSendAction[] = [];

  const applySend = (send: NonNullable<INodeProperties['routing']>['send'], value: unknown): void => {
    if (!send) return;
    if (send.property !== undefined && value !== undefined) {
      (send.type === 'query' ? qs : body)[send.property] = value as IDataObject[string];
    }
    if (send.preSend) preSend.push(...send.preSend);
  };

  for (const prop of properties) {
    if (!isShown(prop, params)) continue;
    const value = params[prop.name];

    if (prop.type === 'options' && prop.options) {
      const option = (prop.options as INodePropertyOptions[]).find((o) => o.value === value);
      const routing = option?.routing;
      if (routing?.request) {
        if (routing.request.method) method = routing.request.method;
        if (routing.request.url) url = evalUrl(routing.request.url, params);
      }
      if (routing?.send) applySend(routing.send, undefined);
    }

    if (prop.routing?.send && value !== undefined) applySend(prop.routing.send, value);

    if (prop.type === 'collection' && value && typeof value === 'object') {
      for (const option of prop.options as INodeProperties[]) {
        const optionValue = (value as Params)[option.name];
        if (optionValue !== undefined && option.routing?.send) applySend(option.routing.send, optionValue);
      }
    }
  }

  let options: IHttpRequestOptions = { method: method as IHttpRequestOptions['method'], url, body, qs };
  const context = {
    getNodeParameter: (name: string, fallback?: unknown) => (name in params ? params[name] : fallback),
    getTimezone: () => {
      if (opts.timezoneReads) opts.timezoneReads.count++;
      return opts.timeZone ?? 'America/New_York';
    },
  } as unknown as IExecuteSingleFunctions;
  for (const fn of preSend) options = await fn.call(context, options);

  return {
    method: String(options.method),
    url: options.url,
    body: (options.body ?? {}) as IDataObject,
    qs: (options.qs ?? {}) as IDataObject,
  };
}

// ─── Calendar → Create (#1990) ───────────────────────────────────────

test('calendar.create without Agent ID posts to /v1/calendars with the default timezone', async () => {
  const req = await resolveRequest({ resource: 'calendar', operation: 'create', name: 'Ops' });
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/calendars');
  assert.deepEqual(req.body, { name: 'Ops', timezone: 'UTC' });
});

test('calendar.create with Agent ID posts to the agent-owned route and keeps agent_id out of the body', async () => {
  const req = await resolveRequest({
    resource: 'calendar',
    operation: 'create',
    name: 'Ops',
    calendarCreateFields: { agent_id: 'agt_123', timezone: 'America/New_York' },
  });
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/agents/agt_123/calendars');
  assert.deepEqual(req.body, { name: 'Ops', timezone: 'America/New_York' });
  assert.ok(!('agent_id' in req.body));
});

test('calendar.create trims the Agent ID and treats a blank one as unset', async () => {
  const trimmed = await resolveRequest({
    resource: 'calendar',
    operation: 'create',
    name: 'Ops',
    calendarCreateFields: { agent_id: '  agt_123  ' },
  });
  assert.equal(trimmed.url, '/v1/agents/agt_123/calendars');

  const blank = await resolveRequest({
    resource: 'calendar',
    operation: 'create',
    name: 'Ops',
    calendarCreateFields: { agent_id: '   ', timezone: '' },
  });
  assert.equal(blank.url, '/v1/calendars');
  assert.deepEqual(blank.body, { name: 'Ops', timezone: 'UTC' });
});

test('calendar.create URL-encodes the Agent ID path segment', async () => {
  const req = await resolveRequest({
    resource: 'calendar',
    operation: 'create',
    name: 'Ops',
    calendarCreateFields: { agent_id: 'agt_1/../x?y' },
  });
  assert.equal(req.url, '/v1/agents/agt_1%2F..%2Fx%3Fy/calendars');
});

// ─── Agent → Create ──────────────────────────────────────────────────

test('agent.create defaults the required type to ai', async () => {
  const req = await resolveRequest({ resource: 'agent', operation: 'create', name: 'Bot' });
  assert.equal(req.url, '/v1/agents');
  assert.deepEqual(req.body, { name: 'Bot', type: 'ai' });
});

test('agent.create keeps an explicit type', async () => {
  const req = await resolveRequest({
    resource: 'agent',
    operation: 'create',
    name: 'Desk',
    agentAdditionalFields: { type: 'human', description: 'Front desk' },
  });
  assert.deepEqual(req.body, { name: 'Desk', type: 'human', description: 'Front desk' });
});

// ─── Every operation: method + URL ───────────────────────────────────

const ids = { agentId: 'agt_1', calendarId: 'cal_1', eventId: 'evt_1' };

const routes: Array<[string, string, string, string]> = [
  ['agent', 'create', 'POST', '/v1/agents'],
  ['agent', 'get', 'GET', '/v1/agents/agt_1'],
  ['agent', 'getAll', 'GET', '/v1/agents'],
  ['calendar', 'create', 'POST', '/v1/calendars'],
  ['calendar', 'delete', 'DELETE', '/v1/calendars/cal_1'],
  ['calendar', 'get', 'GET', '/v1/calendars/cal_1'],
  ['calendar', 'getAll', 'GET', '/v1/calendars'],
  ['calendar', 'update', 'PATCH', '/v1/calendars/cal_1'],
  ['event', 'cancel', 'DELETE', '/v1/events/evt_1'],
  ['event', 'create', 'POST', '/v1/calendars/cal_1/events'],
  ['event', 'get', 'GET', '/v1/events/evt_1'],
  ['event', 'getAll', 'GET', '/v1/calendars/cal_1/events'],
  ['event', 'update', 'PATCH', '/v1/events/evt_1'],
  ['availability', 'get', 'GET', '/v1/agents/agt_1/availability'],
];

test('every operation resolves to its API route', async () => {
  for (const [resource, operation, method, url] of routes) {
    const req = await resolveRequest({ resource, operation, ...ids });
    assert.equal(req.method, method, `${resource}.${operation} method`);
    assert.equal(req.url, url, `${resource}.${operation} url`);
  }
});

test('the route table covers every operation the node offers', () => {
  const offered: string[] = [];
  for (const prop of properties) {
    if (prop.name !== 'operation') continue;
    const resource = (prop.displayOptions?.show?.resource as string[])[0];
    for (const option of prop.options as INodePropertyOptions[]) offered.push(`${resource}.${option.value}`);
  }
  assert.deepEqual(offered.sort(), routes.map(([r, o]) => `${r}.${o}`).sort());
});

// ─── Body keys stay inside the API schema ────────────────────────────
// Mirrors the request schemas in packages/shared/src/schemas (Zod strips
// unknown keys, so a key outside these lists is silently dropped by the API).

const schemaKeys: Record<string, string[]> = {
  'agent.create': ['name', 'type', 'description', 'metadata'], // CreateAgentSchema
  'calendar.create': ['name', 'timezone', 'agent_status', 'default_reminders', 'metadata'], // CreateCalendarSchema
  'calendar.update': ['name', 'timezone', 'agent_status', 'default_reminders', 'metadata'], // UpdateCalendarSchema
  'event.create': [
    'title', 'start_time', 'end_time', 'description', 'all_day', 'status', 'metadata',
    'reminders', 'recurrence_rule', 'hold_expires_at', 'hold_priority',
  ], // CreateEventSchema
  'event.update': [
    'title', 'description', 'start_time', 'end_time', 'all_day', 'status', 'metadata',
    'reminders', 'recurrence_rule',
  ], // UpdateEventSchema
};

/** Every field shown for the operation, set to a sample value (collections fully populated). */
function allFieldsSet(resource: string, operation: string): Params {
  const params: Params = { resource, operation, ...ids };
  for (const prop of properties) {
    if (prop.name === 'resource' || prop.name === 'operation') continue;
    if (!isShown(prop, params)) continue;
    if (prop.type === 'collection') {
      const value: Params = {};
      for (const option of prop.options as INodeProperties[]) value[option.name] = sample(option);
      params[prop.name] = value;
    } else if (params[prop.name] === undefined) {
      params[prop.name] = sample(prop);
    }
  }
  return params;
}

function sample(prop: INodeProperties): unknown {
  if (prop.type === 'boolean') return true;
  if (prop.type === 'dateTime') return '2026-11-12T10:00:00Z';
  if (prop.type === 'options') return (prop.options as INodePropertyOptions[])[0].value;
  return `sample_${prop.name}`;
}

test('no operation sends a body key its API schema would strip', async () => {
  for (const [key, allowed] of Object.entries(schemaKeys)) {
    const [resource, operation] = key.split('.');
    const req = await resolveRequest(allFieldsSet(resource, operation));
    for (const bodyKey of Object.keys(req.body)) {
      assert.ok(allowed.includes(bodyKey), `${key} sends "${bodyKey}", which the API schema does not accept`);
    }
  }
});

test('operations without a body schema send no body fields', async () => {
  for (const [resource, operation] of routes) {
    if (schemaKeys[`${resource}.${operation}`]) continue;
    const req = await resolveRequest(allFieldsSet(resource, operation));
    assert.deepEqual(req.body, {}, `${resource}.${operation} body`);
  }
});

test('availability.get sends its window as query parameters', async () => {
  const req = await resolveRequest({
    resource: 'availability',
    operation: 'get',
    agentId: 'agt_1',
    start: '2026-11-12T00:00:00Z',
    end: '2026-11-13T00:00:00Z',
    availabilityOptions: { duration: '1h' },
  });
  assert.deepEqual(req.qs, { start: '2026-11-12T00:00:00Z', end: '2026-11-13T00:00:00Z', duration: '1h' });
});

// ─── IDs stay inside their path segment (#2519) ──────────────────────
// URL expressions used to interpolate IDs raw, so an Event ID of
// `../agents/agt_1` turned Event → Cancel into DELETE /v1/agents/agt_1.

test('every ID-bearing operation encodes the ID as one path segment', async () => {
  const escape = '../keys#x?y';
  const encoded = '..%2Fkeys%23x%3Fy';
  const escaped = { agentId: escape, calendarId: escape, eventId: escape };
  let checked = 0;
  for (const [resource, operation, method, url] of routes) {
    if (!/agt_1|cal_1|evt_1/.test(url)) continue;
    const req = await resolveRequest({ resource, operation, ...escaped });
    assert.equal(req.method, method, `${resource}.${operation} method`);
    assert.equal(req.url, url.replace(/agt_1|cal_1|evt_1/g, encoded), `${resource}.${operation} url`);
    checked++;
  }
  assert.equal(checked, 10);
});

test('an empty, "." or ".." ID is refused before any request', async () => {
  for (const bad of ['', '.', '..', '  ..  ']) {
    for (const [resource, operation, , url] of routes) {
      if (!/agt_1|cal_1|evt_1/.test(url)) continue;
      await assert.rejects(
        resolveRequest({ resource, operation, agentId: bad, calendarId: bad, eventId: bad }),
        /No request was sent/,
        `${resource}.${operation} with ${JSON.stringify(bad)}`,
      );
    }
  }
  await assert.rejects(
    resolveRequest({ resource: 'calendar', operation: 'create', name: 'Ops', calendarCreateFields: { agent_id: '..' } }),
    /No request was sent/,
  );
});

// ─── Date-times without a UTC offset (#2015) ─────────────────────────
// n8n's date picker always emits `YYYY-MM-DDTHH:mm:ss` with no offset; the API
// requires `Z` or a numeric offset. The node appends the workflow timezone's
// offset (not `Z`, so an all-day event keeps its date, #2566).

const PICKED = '2026-11-12T10:00:00';

test('event.create sends a picker time with the workflow timezone offset', async () => {
  const req = await resolveRequest({
    resource: 'event',
    operation: 'create',
    calendarId: 'cal_1',
    title: 'Standup',
    start_time: PICKED,
    end_time: '2026-11-12T10:30:00',
  });
  assert.equal(req.url, '/v1/calendars/cal_1/events');
  assert.deepEqual(req.body, {
    title: 'Standup',
    start_time: '2026-11-12T10:00:00-05:00',
    end_time: '2026-11-12T10:30:00-05:00',
  });
});

test('event.update sends picker times with the workflow timezone offset', async () => {
  const req = await resolveRequest(
    {
      resource: 'event',
      operation: 'update',
      eventId: 'evt_1',
      eventUpdateFields: { start_time: PICKED, end_time: '2026-11-12T11:00:00' },
    },
    { timeZone: 'Asia/Tokyo' },
  );
  assert.equal(req.url, '/v1/events/evt_1');
  assert.deepEqual(req.body, { start_time: '2026-11-12T10:00:00+09:00', end_time: '2026-11-12T11:00:00+09:00' });
});

test('availability.get sends a picker window with the workflow timezone offset', async () => {
  const req = await resolveRequest({
    resource: 'availability',
    operation: 'get',
    agentId: 'agt_1',
    start: '2026-07-01T09:00:00',
    end: '2026-07-01T17:00:00',
  });
  assert.equal(req.url, '/v1/agents/agt_1/availability');
  assert.deepEqual(req.qs, { start: '2026-07-01T09:00:00-04:00', end: '2026-07-01T17:00:00-04:00' });
});

// The API reads an all-day bound's date and wall time as written (#2566,
// `wallClockMs` in packages/shared/src/schemas/datetime.ts): the written wall
// time must stay exactly what the user picked, only the offset is added.
const allDayCases: Array<[string, string, string, string, string]> = [
  // [timeZone, start picked, end picked, start sent, end sent]
  ['America/New_York', '2026-11-12T00:00:00', '2026-11-13T00:00:00', '2026-11-12T00:00:00-05:00', '2026-11-13T00:00:00-05:00'],
  ['Asia/Tokyo', '2026-11-12T00:00:00', '2026-11-13T00:00:00', '2026-11-12T00:00:00+09:00', '2026-11-13T00:00:00+09:00'],
  ['Pacific/Kiritimati', '2026-11-12T00:00:00', '2026-11-13T00:00:00', '2026-11-12T00:00:00+14:00', '2026-11-13T00:00:00+14:00'],
  ['Pacific/Pago_Pago', '2026-11-12T00:00:00', '2026-11-13T00:00:00', '2026-11-12T00:00:00-11:00', '2026-11-13T00:00:00-11:00'],
  // Santiago skips midnight on 2026-09-06 (00:00 → 01:00): the end keeps its
  // written 00:00, so the API still reads a one-day event (not 5–6 Sep).
  ['America/Santiago', '2026-09-05T00:00:00', '2026-09-06T00:00:00', '2026-09-05T00:00:00-04:00', '2026-09-06T00:00:00-04:00'],
];

test('an all-day event created from the picker keeps the date the user picked', async () => {
  for (const [timeZone, start, end, startSent, endSent] of allDayCases) {
    const req = await resolveRequest(
      {
        resource: 'event',
        operation: 'create',
        calendarId: 'cal_1',
        title: 'Offsite',
        start_time: start,
        end_time: end,
        eventCreateFields: { all_day: true },
      },
      { timeZone },
    );
    assert.deepEqual(req.body, { title: 'Offsite', start_time: startSent, end_time: endSent, all_day: true }, timeZone);
  }
});

test('event.update can mark the request all-day so the API reads the picked dates as written', async () => {
  for (const [timeZone, start, end, startSent, endSent] of allDayCases) {
    const req = await resolveRequest(
      {
        resource: 'event',
        operation: 'update',
        eventId: 'evt_1',
        eventUpdateFields: { start_time: start, end_time: end, all_day: true },
      },
      { timeZone },
    );
    assert.deepEqual(req.body, { start_time: startSent, end_time: endSent, all_day: true }, timeZone);
  }
});

test('values that already carry Z or an offset pass through unchanged', async () => {
  const kept = [
    '2026-11-12T10:00:00Z',
    '2026-11-12T10:00:00+09:00',
    '2026-11-12T10:00:00.123-05:00', // what `{{ $now }}` gives in an expression
    '2026-11-12T10:00:00.000+00:00',
    // Not RFC 3339 as the API reads it (it answers 400), but they carry a zone,
    // so the node doesn't reinterpret them: sent as written, the API decides.
    '2026-11-12T10:00:00z',
    '2026-11-12T10:00:00-0500',
    '2026-11-12T10:00-05:00',
  ];
  for (const value of kept) {
    const reads = { count: 0 };
    const req = await resolveRequest(
      { resource: 'event', operation: 'create', calendarId: 'cal_1', title: 't', start_time: value, end_time: value },
      { timeZone: 'Asia/Tokyo', timezoneReads: reads },
    );
    assert.equal(req.body.start_time, value);
    assert.equal(req.body.end_time, value);
    assert.equal(reads.count, 0, `${value}: the workflow timezone is not read when nothing needs it`);
  }
});

test('event.update without date fields sends none and does not read the timezone', async () => {
  const reads = { count: 0 };
  const req = await resolveRequest(
    { resource: 'event', operation: 'update', eventId: 'evt_1', eventUpdateFields: { title: 'Renamed' } },
    { timezoneReads: reads },
  );
  assert.deepEqual(req.body, { title: 'Renamed' });
  assert.equal(reads.count, 0);
});

test('unrecognised or out-of-range values are left for the API to reject', () => {
  for (const value of [
    '',
    'tomorrow at 10',
    '2026-13-01T10:00:00',
    '2026-02-29T10:00:00', // 2026 is not a leap year
    '2026-11-31',
    '2026-11-12T24:00:00',
    '2026-11-12T10:60:00',
    '2026-11-12T10:00:60',
    '12/11/2026 10:00',
    '2026-11-12T10',
    '0000-06-01T12:00:00', // year 0 (1 BC) has no reliable zone offset
  ]) {
    assert.equal(withWorkflowOffset(value, 'America/New_York'), value, JSON.stringify(value));
  }
  for (const value of [undefined, null, 1731405600000, true]) {
    assert.equal(withWorkflowOffset(value, 'America/New_York'), value);
  }
  const date = new Date('2026-11-12T10:00:00Z');
  assert.equal(withWorkflowOffset(date, 'America/New_York'), date);
});

test('other offset-less shapes: minutes only, space separator, fraction, bare date, leap day', () => {
  const ny = 'America/New_York';
  assert.equal(withWorkflowOffset('2026-11-12T10:00', ny), '2026-11-12T10:00:00-05:00');
  assert.equal(withWorkflowOffset('2026-11-12 10:00:00', ny), '2026-11-12T10:00:00-05:00');
  assert.equal(withWorkflowOffset('  2026-11-12T10:00:00  ', ny), '2026-11-12T10:00:00-05:00');
  assert.equal(withWorkflowOffset('2026-11-12T10:00:00.5', ny), '2026-11-12T10:00:00.500-05:00');
  assert.equal(withWorkflowOffset('2026-11-12T10:00:00.123456789', ny), '2026-11-12T10:00:00.123-05:00');
  assert.equal(withWorkflowOffset('2026-11-12', ny), '2026-11-12T00:00:00-05:00');
  assert.equal(withWorkflowOffset('2028-02-29T12:00:00', ny), '2028-02-29T12:00:00-05:00');
  assert.equal(withWorkflowOffset(PICKED, 'UTC'), '2026-11-12T10:00:00+00:00');
  assert.equal(withWorkflowOffset(PICKED, 'Asia/Kolkata'), '2026-11-12T10:00:00+05:30');
  assert.equal(withWorkflowOffset(PICKED, 'Asia/Kathmandu'), '2026-11-12T10:00:00+05:45');
});

// DST follows Temporal's 'compatible' disambiguation (Luxon and java.time do
// the same). America/New_York in 2026: spring forward 2026-03-08 02:00 → 03:00
// (07:00Z), fall back 2026-11-01 02:00 → 01:00 (06:00Z).

test('DST: each side of the New York transitions gets its own offset', () => {
  const ny = 'America/New_York';
  assert.equal(withWorkflowOffset('2026-03-07T12:00:00', ny), '2026-03-07T12:00:00-05:00');
  assert.equal(withWorkflowOffset('2026-03-08T01:59:59', ny), '2026-03-08T01:59:59-05:00');
  assert.equal(withWorkflowOffset('2026-03-08T03:00:00', ny), '2026-03-08T03:00:00-04:00');
  assert.equal(withWorkflowOffset('2026-03-09T12:00:00', ny), '2026-03-09T12:00:00-04:00');
  assert.equal(withWorkflowOffset('2026-10-31T12:00:00', ny), '2026-10-31T12:00:00-04:00');
  assert.equal(withWorkflowOffset('2026-11-01T00:59:59', ny), '2026-11-01T00:59:59-04:00');
  assert.equal(withWorkflowOffset('2026-11-01T02:00:00', ny), '2026-11-01T02:00:00-05:00');
  assert.equal(withWorkflowOffset('2026-11-02T12:00:00', ny), '2026-11-02T12:00:00-05:00');
});

// A gap time keeps its written wall time with the offset from before the
// transition: the instant is the gap's length later ('compatible'), and an
// all-day bound keeps the wall time the API reads.
test('DST gap: a nonexistent local time is the instant the gap later, written as picked', () => {
  const ny = 'America/New_York';
  const sent = withWorkflowOffset('2026-03-08T02:30:00', ny);
  assert.equal(sent, '2026-03-08T02:30:00-05:00');
  assert.equal(new Date(String(sent)).toISOString(), '2026-03-08T07:30:00.000Z'); // 03:30 EDT
  const top = withWorkflowOffset('2026-03-08T02:00:00', ny);
  assert.equal(top, '2026-03-08T02:00:00-05:00');
  assert.equal(new Date(String(top)).toISOString(), '2026-03-08T07:00:00.000Z'); // 03:00 EDT
  // Southern hemisphere: Sydney springs forward 2026-10-04 02:00 → 03:00.
  const sydney = withWorkflowOffset('2026-10-04T02:15:00', 'Australia/Sydney');
  assert.equal(sydney, '2026-10-04T02:15:00+10:00');
  assert.equal(new Date(String(sydney)).toISOString(), '2026-10-03T16:15:00.000Z'); // 03:15 AEDT
  // Santiago skips midnight 2026-09-06 (00:00 → 01:00, -04:00 → -03:00).
  const santiago = withWorkflowOffset('2026-09-06T00:00:00', 'America/Santiago');
  assert.equal(santiago, '2026-09-06T00:00:00-04:00');
  assert.equal(new Date(String(santiago)).toISOString(), '2026-09-06T04:00:00.000Z'); // 01:00 -03:00
  // Samoa skipped all of 2011-12-30 (-10:00 → +14:00): the gap is a whole day.
  const apia = withWorkflowOffset('2011-12-30T10:00:00', 'Pacific/Apia');
  assert.equal(apia, '2011-12-30T10:00:00-10:00');
  assert.equal(new Date(String(apia)).toISOString(), '2011-12-30T20:00:00.000Z'); // 2011-12-31 10:00 +14:00
});

test('DST overlap: an ambiguous local time takes the earlier instant', () => {
  const ny = 'America/New_York';
  const sent = withWorkflowOffset('2026-11-01T01:30:00', ny);
  assert.equal(sent, '2026-11-01T01:30:00-04:00');
  assert.equal(new Date(String(sent)).toISOString(), '2026-11-01T05:30:00.000Z');
  assert.equal(withWorkflowOffset('2026-11-01T01:00:00', ny), '2026-11-01T01:00:00-04:00');
  // Sydney falls back 2026-04-05 03:00 → 02:00: 02:30 happens at +11:00 first.
  assert.equal(withWorkflowOffset('2026-04-05T02:30:00', 'Australia/Sydney'), '2026-04-05T02:30:00+11:00');
});

test('an offset that is not a whole minute is sent as the UTC instant', () => {
  // Africa/Monrovia kept local mean time (-00:44:30) until 1972.
  assert.equal(withWorkflowOffset('1971-06-01T12:00:00', 'Africa/Monrovia'), '1971-06-01T12:44:30.000Z');
});

test('an invalid workflow timezone refuses the request instead of guessing', async () => {
  await assert.rejects(
    resolveRequest(
      { resource: 'event', operation: 'create', calendarId: 'cal_1', title: 't', start_time: PICKED, end_time: PICKED },
      { timeZone: 'Not/AZone' },
    ),
    /Invalid workflow timezone "Not\/AZone".*No request was sent/,
  );
});

test('normaliseDateTimes leaves a request with no body or query alone', async () => {
  const context = { getTimezone: () => 'UTC' } as unknown as IExecuteSingleFunctions;
  const options: IHttpRequestOptions = { url: '/v1/x', method: 'GET' };
  assert.deepEqual(await normaliseDateTimes.call(context, options), { url: '/v1/x', method: 'GET' });
});

// Class guard: a date-time field sent under a key the normaliser doesn't
// cover, or by an operation without the normaliser, fails here.
test('every dateTime field is sent under a normalised key by an operation that normalises', () => {
  type Send = NonNullable<INodeProperties['routing']>['send'];
  const dateFields: Array<{ name: string; send: Send; show: INodeProperties['displayOptions'] }> = [];
  for (const prop of properties) {
    if (prop.type === 'dateTime') dateFields.push({ name: prop.name, send: prop.routing?.send, show: prop.displayOptions });
    if (prop.type === 'collection') {
      for (const option of prop.options as INodeProperties[]) {
        if (option.type === 'dateTime') {
          dateFields.push({ name: `${prop.name}.${option.name}`, send: option.routing?.send, show: prop.displayOptions });
        }
      }
    }
  }
  assert.equal(dateFields.length, 6, 'date-time fields found');

  for (const field of dateFields) {
    const covered: readonly string[] = field.send?.type === 'query' ? DATE_TIME_FIELDS.qs : DATE_TIME_FIELDS.body;
    assert.ok(
      covered.includes(String(field.send?.property)),
      `${field.name} is sent as ${field.send?.type}.${field.send?.property}, which normaliseDateTimes does not cover`,
    );
    for (const resource of field.show?.show?.resource as string[]) {
      for (const operation of field.show?.show?.operation as string[]) {
        const opProp = properties.find(
          (p) => p.name === 'operation' && (p.displayOptions?.show?.resource as string[]).includes(resource),
        );
        const option = (opProp?.options as INodePropertyOptions[]).find((o) => o.value === operation);
        assert.ok(
          option?.routing?.send?.preSend?.includes(normaliseDateTimes),
          `${resource}.${operation} sends ${field.name} without normaliseDateTimes`,
        );
      }
    }
  }
});

test('the node is offered to the AI Agent as a tool (#2235)', () => {
  // n8n builds the "Chronary Tool" variant only for nodes that set usableAsTool.
  assert.equal(new Chronary().description.usableAsTool, true);
});

test('the model cannot switch the resource or operation of a Chronary tool (#2235)', () => {
  // n8n offers "Let the model define this parameter" only on fields without
  // noDataExpression, so these flags keep an AI Agent on the operation the
  // user configured (for example, away from Calendar → Delete).
  const selectors = properties.filter((p) => p.name === 'resource' || p.name === 'operation');
  assert.equal(selectors.filter((p) => p.name === 'resource').length, 1, 'one resource property');
  assert.equal(selectors.filter((p) => p.name === 'operation').length, 4, 'one operation property per resource');
  for (const prop of selectors) {
    assert.equal(prop.noDataExpression, true, `${prop.name} (${JSON.stringify(prop.displayOptions?.show ?? {})}) must set noDataExpression`);
  }
});
