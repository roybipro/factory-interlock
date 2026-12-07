# Interlock API

Base URL: `http://localhost:4000/api`. Everything is JSON. Errors look like `{ "ok": false, "error": { "code", "message", "details?" } }`.

Domain decisions come back as `outcome: { accepted, code, message }`. HTTP status codes:

| Status | Meaning |
|---|---|
| 200 | Applied, or an intentional no-op such as `IGNORED_STALE_SEQUENCE` or a duplicate |
| 201 | Junction created |
| 202 | Delayed controller report scheduled |
| 400 | Malformed payload (`VALIDATION_FAILED`, with per-field `details`) |
| 404 | Unknown junction |
| 409 | The command conflicts with the current state (`EMERGENCY_ACTIVE`, `MANUAL_HELD_BY_OTHER_OPERATOR`, `CONTROLLER_UNHEALTHY`, junction already exists) |
| 422 | Valid JSON that makes no sense for this junction (`UNKNOWN_APPROACH`, `UNKNOWN_PHASE`, `INVALID_COMMAND`) |
| 500 `SAFETY_INVARIANT_BLOCKED` | The engine refused a transition; nothing was persisted or sent |

## Telemetry

### `POST /telemetry/events`
```json
{
  "event_id": "evt-001",
  "junction_id": "junction-a",
  "event_type": "VEHICLE_ARRIVED",
  "vehicle_id": "forklift-17",
  "vehicle_type": "FORKLIFT",
  "direction": "NORTH",
  "sequence_no": 1,
  "timestamp": "2026-12-06T10:00:00Z"
}
```
- `event_type`: `VEHICLE_ARRIVED` | `VEHICLE_CLEARED`
- `vehicle_type`: `EMERGENCY` | `TRUCK` | `FORKLIFT` | `EMPLOYEE_VEHICLE`
- `direction`: `NORTH` | `SOUTH` | `EAST` | `WEST`
- `sequence_no`: non-negative integer, monotonic per `vehicle_id`

The response includes `duplicate` (true when this `event_id` was already processed; the original outcome is returned) and an `outcome.code` of `APPLIED`, `IGNORED_STALE_SEQUENCE`, `IGNORED_NOT_QUEUED`, `IGNORED_ALREADY_QUEUED` or `UNKNOWN_APPROACH`.

## Junctions

| Method | Path | Notes |
|---|---|---|
| GET | `/junctions` | All junction snapshots |
| POST | `/junctions` | `{ "id": "junction-b", "name": "Junction B", "approaches": ["NORTH","SOUTH","EAST"], "timing": { "minGreenMs": 8000, "maxGreenMs": 45000, "ackTimeoutMs": 3000, "starvationMs": 60000, "emergencyMaxMs": 120000 } }`. `approaches` and `timing` are optional. IDs start with a letter or digit, then letters, digits and `_ . : -` (max 64). |
| GET | `/junctions/:id` | One snapshot (see the fields below) |
| GET | `/junctions/:id/stream` | Server-Sent Events. Each `snapshot` event is sent on every change, plus a 1 s heartbeat |
| POST | `/junctions/:id/commands` | Operator intents, see below |
| GET | `/junctions/:id/history` | Immutable audit log, see below |

**Snapshot fields:**
- Signals and timing: `mode`, `stage`, `activePhase`, `targetPhase`, `stageRemainingMs`, `desiredSignals`, `actualSignals`
- Traffic: `queues` (per direction: `count` and `vehicles` with `waitMs`), `scores` (per phase)
- Overrides: `manual`, `emergency`
- Controller: `controller` (status, `pendingCommand`, `lastAckAt`), `controllerSim` (online, autoAck, ackDelayMs)
- Other: `degraded`, `config`, `version`

### `POST /junctions/:id/commands`
```json
{ "type": "MANUAL_GREEN_REQUEST", "operator_id": "op-1", "phase": "EW", "duration_s": 120 }
{ "type": "MANUAL_GREEN_REQUEST", "operator_id": "op-1", "direction": "NORTH" }
{ "type": "RETURN_TO_AUTOMATIC", "operator_id": "op-2" }
```
`duration_s` must be 10–600 and defaults to 120. Rejection codes: `EMERGENCY_ACTIVE`, `CONTROLLER_UNHEALTHY`, `MANUAL_HELD_BY_OTHER_OPERATOR`, `UNKNOWN_PHASE`, `INVALID_COMMAND`.

### `GET /junctions/:id/history`
Query parameters (all optional):
- `type`: comma-separated list, for example `MODE_CHANGED,EMERGENCY_PREEMPTION`
- `direction`: also matches entries for the phase that contains the direction
- `phase`, `mode`, `actor`
- `since`, `until`: epoch ms
- `limit`: 1–500, default 100
- `before_id`: for pagination; the response's `nextBeforeId` gives the next value

Newest entries come first. Each row has `id`, `at`, `type`, `direction`, `phase`, `mode`, `actor`, `details` and `stateVersion`.

Audit types:
- **Telemetry:** `VEHICLE_ARRIVED`, `VEHICLE_CLEARED`, `EVENT_IGNORED`
- **Signals and modes:** `SIGNAL_STAGE_CHANGED`, `MODE_CHANGED`
- **Emergencies:** `EMERGENCY_PREEMPTION`, `EMERGENCY_CLEARED`, `EMERGENCY_QUEUED`, `EMERGENCY_DEFERRED`
- **Manual overrides:** `MANUAL_OVERRIDE_GRANTED`, `MANUAL_OVERRIDE_REJECTED`, `MANUAL_EXPIRED`, `RETURN_TO_AUTOMATIC`
- **Controller:** `CONTROLLER_ACK`, `CONTROLLER_NACK`, `CONTROLLER_STALE_REPORT`, `CONTROLLER_OFFLINE`, `CONTROLLER_ONLINE`, `ACK_TIMEOUT`
- **Recovery:** `DEGRADED_RETRY`, `DEGRADED_RECOVERED`, `RESTART_RECOVERY`
- **Lifecycle:** `JUNCTION_CREATED`

## Controller simulation

### `POST /controller/ack`
```json
{ "junction_id": "junction-a", "status": "ACK" }
{ "junction_id": "junction-a", "status": "ACK", "delay_ms": 4000 }
{ "junction_id": "junction-a", "status": "NACK", "command_id": "junction-a-C12" }
{ "junction_id": "junction-a", "status": "OFFLINE" }
{ "junction_id": "junction-a", "status": "ONLINE" }
```
- **`command_id`** defaults to the last command sent. A report for a superseded command is ignored and logged as `CONTROLLER_STALE_REPORT`.
- **`delay_ms`** schedules the report and returns `202`. A delay longer than the ACK timeout (3 s) shows the timeout → DEGRADED path.

### `POST /controller/config`
`{ "junction_id": "junction-a", "auto_ack": false, "ack_delay_ms": 300 }`

With auto-ACK on (the default), the simulated PLC acknowledges every command after `ack_delay_ms`. Turn it off to drive ACK and NACK by hand.

## Health
`GET /health` returns `{ ok, data: { status, junctions, time } }`.
