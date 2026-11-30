# n8n-nodes-chronary

An [n8n](https://n8n.io) community node for [Chronary](https://chronary.ai) — **agent-native calendar infrastructure**. Give a workflow (or an AI agent behind it) its own calendar: manage calendars and events, and check availability, through the Chronary API.

[n8n](https://n8n.io) is a fair-code workflow automation platform.

## Installation

Follow the [community-node installation guide](https://docs.n8n.io/integrations/community-nodes/installation/): in n8n, go to **Settings → Community Nodes → Install**, and enter:

```
@chronary/n8n-nodes-chronary
```

## Credentials

You need a Chronary API key — an org key (`chr_sk_…`) or an agent-scoped key (`chr_ak_…`). Create one in the [Chronary console](https://console.chronary.ai). Add it as a **Chronary API** credential in n8n; it's sent as a Bearer token (no OAuth).

## Operations

**Agent**
- Create, Get, Get Many

**Calendar**
- Create, Get, Get Many, Update, Delete
- Create with **Agent ID** set creates a calendar owned by that agent (`POST /v1/agents/{agent_id}/calendars`); leave it empty for an org-level calendar. An agent-scoped key (`chr_ak_…`) must set its own agent's ID.

**Event**
- Create, Get, Get Many, Update, Cancel

**Availability**
- Get (an agent's free/busy slots over a time window)

**Times and timezones:** a date-time without a UTC offset, such as the date picker's `2026-11-12T10:00:00`, is read in the workflow's timezone (Workflow → Settings → Timezone) and sent with that zone's offset. A time skipped by a daylight-saving change is the moment the skipped hour later; a time that happens twice is the first one. Values that already carry a zone are sent as written; the API accepts `Z` or an RFC 3339 offset such as `-05:00` (for example `{{ $now }}`). When changing the times of an all-day event with Event → Update, also turn on **All Day** so the dates are read as you wrote them.

## Resources

- [Chronary docs](https://docs.chronary.ai)
- [API reference](https://docs.chronary.ai/api-reference/overview)
- [n8n community nodes docs](https://docs.n8n.io/integrations/community-nodes/)

## License

[MIT](LICENSE)
