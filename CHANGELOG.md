# Changelog

All notable changes to `@chronary/n8n-nodes-chronary` are documented in this file, starting with 0.1.8.

## 0.1.10 — unreleased

- **Use Chronary as an AI Agent tool (#2235).** The node now sets `usableAsTool`, so it can be attached to n8n's AI Agent node as a tool, one operation per tool. Existing workflows are unchanged.

## 0.1.9 — 2026-11-30

- **Date-picker times work (#2015).** n8n's date picker gives a time with no UTC offset (`2026-11-12T10:00:00`), which the Chronary API refuses with a 400. Event → Create, Event → Update and Availability → Get now read such a time in the workflow's timezone and send it with that zone's offset (`2026-11-12T10:00:00-05:00` in New York). The offset is added to the time as written rather than converting to UTC, so an all-day event keeps the dates you picked. Event → Update gains an **All Day** option: turn it on when changing an all-day event's times, so the API reads the dates as written. A bare date (`2026-11-12`) is midnight in that zone. Daylight-saving edges follow the usual rule. A time skipped by spring-forward is the moment the skipped hour later: `02:30` is sent as `02:30-05:00`, which is 03:30 EDT. A time that happens twice at fall-back is the first one. Values that already carry a zone, such as `{{ $now }}`, are sent unchanged.

## 0.1.8 — 2026-11-22

- **IDs are encoded in request URLs (#2519).** Agent, Calendar and Event IDs now go into the URL as one encoded path segment instead of being interpolated raw, so a value such as `../agents/agt_1`, `cal_1#` or `evt_1?x=1` can no longer turn Event → Cancel or Get into a call on another resource. An empty, `.` or `..` ID is refused before any request is sent. Real Chronary IDs are unaffected; saved workflows keep their parameters.
