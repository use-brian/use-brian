# Schedules and event filters

In **Workflows → New workflow**, choose **Schedule**, select a frequency and time zone, and supply any event data the first step needs. Saving starts the timer unless **Pause automatic runs** is checked. Review AI drafts before saving: the trigger alone does not specify timing. **Run** and reruns are separate, immediate invocations, even while paused. They use the submitted inputs and do not move the timer.

The Go API and PostgreSQL must be running. No browser, desktop client, system cron service or external scheduler needs to stay open. The workflow list shows the timer state and next occurrence in the viewer's local time. Execution history shows actual results; a completed one-time timer means its occurrence was dispatched, not necessarily that every action succeeded.

## Create and edit a timer

POST to `/api/workspaces/{workspace}/workflows` using the normal workspace authorization and signing rules. For example, run at 09:00 London time on Mondays and Fridays:

```json
{
  "name": "report",
  "trigger": "schedule",
  "schedule": {
    "type": "weekly",
    "timezone": "Europe/London",
    "time": "09:00",
    "days": ["MON", "FRI"],
    "data": {"text": "Weekly review"}
  },
  "action": "uppercase"
}
```

Each `schedule` requires `type` and an IANA `timezone` such as `Asia/Kolkata` or `UTC`. `data` is an optional JSON object (default `{}`, maximum 256 KiB); do not put credentials in it. `paused` defaults to `false`.

| Type | Additional fields | Behavior |
| --- | --- | --- |
| `once` | `"datetime":"2030-07-15T09:30"` | Future local date and time, optional seconds. An RFC 3339 timestamp with an explicit offset specifies an absolute instant. |
| `daily` | `"time":"09:30"` | Local 24-hour `HH:MM`. |
| `weekly` | `"time":"09:30","days":["MON","WED"]` | Select one or more distinct weekdays, `MON` through `SUN`. |
| `monthly` | `"time":"09:30","dayOfMonth":31` | Days 1–31. Skip months without that day. |
| `cron` | `"expression":"*/15 9-17 * * MON-FRI"` | Five fields: minute, hour, day of month, month, weekday (Sunday = 0). Lists, ranges and steps supported. No seconds, macros or embedded time zones. |

Calendar schedules skip nonexistent local times during spring-forward and run once in a repeated fall-back hour. Cron matches actual instants and can fire twice during a repeated hour. A nonexistent one-time wall clock is rejected; use an explicit offset to select a particular occurrence of an ambiguous time.

GET the named workflow and PUT its full definition with its current `version` to `/api/workspaces/{workspace}/workflows/{name}`. Set `schedule.paused` to pause or resume. A save recomputes the next occurrence from the save time. To remove the timer, change the trigger and omit `schedule`. `nextRunAt` and `scheduleStatus` are server-managed. Changing a timer does not cancel a run already admitted.

- The API polls every second. After downtime it dispatches the oldest due occurrence once and advances past any other missed intervals. `metadata.timestamp` is the scheduled instant, not the poll time. A filtered occurrence also advances the timer.
- The last editor owns the schedule. The server checks current membership, audience and available actions. Referenced sequences and follow-ups must be available in the schedule's own audience. Use a personal workflow for personal cloud connections. A blocked preflight retries after a minute without consuming the occurrence.
- Advancing the timer and queuing a version-pinned run are atomic across API instances. Runs use normal recovery, checkpointing and retries. Separate occurrences can overlap. External effects still require receiver-side idempotency.

## Match incoming events

Open **Event filters** to add conditions to any workflow. Choose **All conditions match** or **Any condition matches**. For example, to process high-value rush orders, save this definition and submit webhook events naming `rush-orders`:

```json
{
  "name": "rush-orders",
  "trigger": "webhook",
  "filter": {
    "mode": "all",
    "conditions": [
      {"field": "tags", "operator": "contains", "value": "rush"},
      {"path": "/data/order/total", "operator": "atLeast", "value": "250"}
    ]
  },
  "action": "count"
}
```

`field` is a literal key in `data`. A `path` is a JSON Pointer beginning with `/data`, `/metadata` or `/trigger`, for example `/metadata/user/id` or `/data/items/0/id`. In the editor, start with `/` for a path. Use `~1` for a literal slash and `~0` for a tilde in a path segment. Filters are not authorization: HTTP metadata may be sender-supplied. Signatures and internal execution state are not available to filters.

A filter has 1–32 conditions. Comparisons take a **string** `value`, except where omitted below.

- `exists`, `missing`: test presence, including present JSON nulls. Omit `value`. Absent fields only satisfy `missing`.
- `empty`, `notEmpty`: null, whitespace-only strings and empty arrays or objects are empty. Omit `value`.
- `equals`, `notEquals`: exact scalar text, including numbers and booleans.
- `contains`, `startsWith`, `endsWith`: case-sensitive nonempty text. `contains` also tests exact membership in an array of strings.
- `lessThan`, `greaterThan`, `atLeast`, `atMost`: compare a numeric field to a JSON number written as text. Numeric strings in the event are not coerced.

The server checks the trigger restriction first. A mismatch of the trigger type is an error. A valid event that fails a filter returns HTTP 200 with `status: "filtered"`, without a run ID, history entry or tool call. Named runs cannot override saved filters. Reruns use current saved filters; a follow-up evaluates its pinned filter against the preceding result before queuing the child. Use a branch instead to choose steps **inside** an admitted run.

Filters do not subscribe to external sources or route arbitrary messages to all workflows. The producer still chooses a workflow for each webhook or message.
