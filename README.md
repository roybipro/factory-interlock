# Factory Floor Traffic & Bay Interlock System

Event-driven interlock backend plus an operator console for shared factory corridors. Forklifts, AGVs, trucks and emergency vehicles cross junctions controlled by a simulated PLC.

**Live demo:** https://factory-interlock.vercel.app (operator console on Vercel)
**API:** https://factory-interlock-api.onrender.com/api/health (Render free tier: the first request after ~15 min idle takes ~30 s to wake, and the SQLite data resets on redeploy)

| Layer | Tech | Where |
|---|---|---|
| Domain engine (state machine, scheduling, safety invariants) | Pure TypeScript, no I/O | `backend/src/domain/` |
| Application (per-junction actor, routing, crash recovery) | TypeScript | `backend/src/app/` |
| Persistence | SQLite (`node:sqlite`, WAL) | `backend/src/infra/db.ts` |
| Controller adapter | Simulated PLC behind a `ControllerPort` interface | `backend/src/infra/controller-sim.ts` |
| Transport | REST + Server-Sent Events (Express 5, zod validation) | `backend/src/http/` |
| Operator console | React 19 + Next.js 16 (App Router, client components), live updates over SSE | `frontend/` |
| Tests | Vitest (backend: domain, fuzzing, API, restart; frontend: hooks and text) | `backend/test/`, `frontend/test/` |

## Quick start

Requirements: **Node ≥ 22.13** (uses the built-in `node:sqlite`; tested on Node 26).

```bash
cd backend && npm install && npm start        # API on http://localhost:4000, DB in backend/data/
cd frontend && npm install && npm run dev     # console on http://localhost:3000 (calls the API at NEXT_PUBLIC_API_URL)
cd backend && npm test                        # 41 tests: domain, invariant fuzzing, API concurrency, restart
cd frontend && npm test                       # 14 tests: live-stream reconnect, labels, wording, drive order
```

The console talks to `http://localhost:4000/api` by default; set `NEXT_PUBLIC_API_URL` (see `frontend/.env.example`) to point it elsewhere. The backend sends CORS headers, so the SSE stream connects directly with no proxy buffering.

On first boot the backend seeds `junction-a`. Nothing is hard-coded to Junction A: create Junction B and the others from the console ("+ Add junction") or with `POST /api/junctions`.

API docs: [`docs/API.md`](docs/API.md). Postman collection: [`docs/interlock.postman_collection.json`](docs/interlock.postman_collection.json).

---

## 1. Architecture & Concurrency Strategy

```
 HTTP (REST/SSE) ─┐
 PLC reports ─────┼─► JunctionService ─► JunctionActor[junction-a] ─► step(state, input, now) ─► {state', effects, outcome}
 250 ms TICK ─────┘        (router)       JunctionActor[junction-b]        (pure domain)              │
                                                     │                                                 │
                                      1. persist state' + audit + dedupe (one SQLite tx, version check)│
                                      2. swap in-memory state                                          │
                                      3. send controller commands ◄──────────────────────────────────┘
                                      4. push SSE snapshot
```

- **The domain is framework-agnostic.** `step()` is a pure function of `(state, input, now)`. It never reads the clock, the DB or the network, so every rule can be tested deterministically without HTTP or a browser (`backend/test/engine.test.ts`).
- **No direct state writes (invariant 3).** Clients can only submit *intents*: telemetry events, `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, and controller reports. Signal states are only ever produced by `signalsFor(stage, phase)` inside `enterStage()`.

**Concurrency: a single-writer actor per junction.** Every input for a junction goes into that junction's mailbox: HTTP telemetry, operator commands, PLC ACKs and timer ticks. The mailbox is a promise chain and processes one message at a time. Events that arrive 1 ms apart therefore can't interleave, and the stress test shows this. Different junctions run independently. Two layers back this up:

- **Optimistic locking.** `UPDATE junctions … WHERE id = ? AND version = ?`. If a second process ever wrote the same junction, the step fails instead of silently overwriting. That's the hook for scaling out later: route a junction to one owner, or move to Postgres advisory locks.
- **Telemetry dedupe inside the mailbox.** Two copies of the same `event_id` racing each other are serialized, and the second one returns `duplicate: true`. The `event_id` primary key in `telemetry_events` enforces this even across restarts.

**Ordering of effects.** State and audit are committed **before** any command is sent to the controller. A step that throws, for example a safety `InvariantViolation`, leaves memory, the DB and the field untouched, and the API returns `500 SAFETY_INVARIANT_BLOCKED`.

**Non-blocking timers.** Request handlers never `sleep()`. Time-based rules (yellow and all-red durations, ACK timeouts, manual expiry, min/max green) are evaluated against `now` on every input and on a 250 ms `TICK` message sent to each actor.

## 2. Scheduling & State Machine

### Phases and safety invariants

The approaches are grouped into two phases, **NS** = {NORTH, SOUTH} and **EW** = {EAST, WEST}. Directions in the same phase never conflict; directions in different phases always do. A junction can have any subset of approaches (≥ 2), so a T-junction works too.

| # | Invariant | Enforced by |
|---|---|---|
| 1 | NS and EW never both GREEN (or GREEN+YELLOW) | `assertNoConflict()` on every desired state, on every ACKed actual state, and at the end of every `step()` |
| 2 | `GREEN → YELLOW (5 s) → ALL_RED (2 s) → GREEN`; no GREEN→GREEN | `assertTransition()` transition table, used by the single `enterStage()` function |
| 3 | Intents only, never raw signals | No API accepts a signal state |
| 4 | Desired ≠ actual is tracked and acted on | `desired` and `actual` are stored separately; **GREEN is only commanded after the PLC has *confirmed* ALL_RED**; an ACK timeout, NACK or divergence → `DEGRADED`; OFFLINE → `FAIL_SAFE` |

A fuzz test runs 3,000 random inputs (arrivals, clears, overrides, NACK/OFFLINE/ONLINE, restarts, dropped ACKs) and asserts invariants 1 and 2 after every step.

### Stage machine

```
           demand / mode decision               timer 5 s                 timer 2 s AND PLC confirmed all-red
 ALL_RED ───────────────────────────► GREEN ───────────────► YELLOW ───────────────► ALL_RED ──────────────► GREEN …
    ▲ (rests here when there is no demand)          (decision: see below)
```

- **AUTOMATIC:** a green phase ends when another phase has demand and one of these holds: `elapsed ≥ maxGreen (45 s)`; the active phase is empty and `elapsed ≥ minGreen (8 s)`; or the challenger's score is greater than the active phase's score + hysteresis (5) and `elapsed ≥ minGreen`.
- **MANUAL / EMERGENCY:** the target phase is fixed by the override or the emergency. Min-green is skipped, but **clearance never is**.
- **DEGRADED / FAIL_SAFE:** no new greens.

### Scoring formula

```
score(phase) = Σ over queued vehicles v in the phase [ priority(v.type) + 0.5 × wait_seconds(v) ]
             + 2 × queue_length(phase)
             + (oldest wait ≥ 60 s ? 1000 : 0)          ← starvation protection
priority: EMERGENCY 50, TRUCK 5, FORKLIFT 3, EMPLOYEE_VEHICLE 1
```

Every weight can be set per junction (`config.weights`). The console shows live scores for each phase. The starvation boost guarantees that a lone employee vehicle facing a constant stream of trucks gets served within about 60 s + max-green.

### Emergency preemption & manual override policy

| Situation | Policy |
|---|---|
| EMERGENCY arrives (AUTOMATIC/MANUAL) | Mode → `EMERGENCY` at once. The current green goes YELLOW → ALL_RED → GREEN for the emergency phase, ignoring min-green but never the clearance sequence. If its phase is already green, the green is held. |
| EMERGENCY arrives during MANUAL | The emergency wins. The override is **suspended, not cancelled**: once the emergency clears, MANUAL resumes if it hasn't expired. Its expiry clock keeps running during the emergency. |
| Second emergency while one is active | Queued FIFO by arrival time and served after the first clears. |
| Emergency never reports `VEHICLE_CLEARED` | After `emergencyMaxMs` (default 120 s) of pre-emption the vehicle is assumed gone: it is removed from its queue, `EMERGENCY_TIMEOUT` is logged, and the junction moves on as if it had cleared. The limit restarts if a safety hold interrupted the pre-emption. |
| EMERGENCY while DEGRADED / FAIL_SAFE | Deferred: no green can be guaranteed safe. It is served first once the controller recovers. |
| Manual request during EMERGENCY | Rejected `409 EMERGENCY_ACTIVE`. |
| Manual request while DEGRADED / FAIL_SAFE | Rejected `409 CONTROLLER_UNHEALTHY`. |
| Conflicting operators | The holder keeps the lock: another operator asking for a *different* phase gets `409 MANUAL_HELD_BY_OTHER_OPERATOR` (with the holder and expiry). The holder can change phase. Asking for the same phase is harmless. |
| `RETURN_TO_AUTOMATIC` | Any operator can send it, because handing back to automatic never reduces safety. It is audited with the actor and the previous holder. |
| Expiry | Duration 10–600 s (default 120 s). On expiry the mode returns to AUTOMATIC (`MANUAL_EXPIRED` in the audit log). |

### Controller fault handling

| Event | Effect |
|---|---|
| ACK (matching the pending command) | `actual := commanded signals` |
| ACK for a superseded command | Ignored and audited (`CONTROLLER_STALE_REPORT`); actual is unchanged |
| No ACK within 3 s | `ACK_TIMEOUT`, actual := `UNKNOWN`, then **DEGRADED** |
| NACK | **DEGRADED** |
| DEGRADED | Clears through YELLOW → ALL_RED and re-sends until ACKed. Returns to service (emergency > manual > automatic) after the PLC has been consistent for 3 s. |
| OFFLINE | **FAIL_SAFE**: plans ALL_RED immediately, since the real PLC is assumed to fall back to flashing red. Sends nothing. |
| ONLINE | DEGRADED → re-sync to ALL_RED → normal service |

## 3. Crash Recovery Protocol

**What is persisted.** Each step is one SQLite transaction (WAL, `synchronous=FULL`) containing:
- the full junction state (mode, stage, queues, manual/emergency, controller bookkeeping, version)
- that step's audit entries
- the telemetry idempotency record

The audit log is **append-only, enforced by DB triggers**: `UPDATE` and `DELETE` are aborted. Either the whole step is durable or none of it is.

**Recovery on boot** (`RECOVER_AFTER_RESTART`, run for every junction before the HTTP server starts):

1. Treat the field as **unknown**: `actual := UNKNOWN`, and drop any in-flight command, because its ACK can never arrive.
2. Enter **DEGRADED (`RESTART_RECOVERY`)**, keeping the emergency and manual records.
3. Bring the field to a known safe state while still honouring the clearance sequence:
   - persisted **GREEN** → command **YELLOW** for that phase (the lights may physically still be green), then ALL_RED
   - persisted **YELLOW** → restart the **full** 5 s yellow (we can't know how long it was shown)
   - persisted **ALL_RED** → re-command ALL_RED
4. Once the PLC confirms all-red and stays consistent for 3 s, resume the persisted mode: emergency first, then a still-valid manual override, otherwise automatic. Absolute timestamps such as manual expiry survive the restart.
5. If the controller was OFFLINE when the process died, restart in **FAIL_SAFE** until it reports ONLINE.

**Killed mid-step:** the transaction is rolled back, so we restart from the previous committed state. If the process dies **after commit but before the command was sent**, step 3 re-sends the safe command anyway. That makes the commit-then-send order safe without a separate outbox table (see Next steps).

Tested in `backend/test/api.test.ts` ("survives a restart").

## 4. Assumptions / Questions / Requirement Issues

1. **"NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously"** is read as *the NS phase and the EW phase are mutually exclusive*. Opposing approaches in one phase may be green together, which is the standard two-phase model. If the corridors are single-lane and north/south must also exclude each other, the fix is a four-phase table in `PHASE_DIRECTIONS`. Nothing else changes.
2. **The telemetry payload needs `junction_id` and `direction`.** The spec's field list doesn't include them, but an arrival can't be queued without them. They are required fields.
3. **`sequence_no` is per vehicle.** It is monotonic per `vehicle_id`, typically 1 = ARRIVED and 2 = CLEARED. An event with `sequence_no ≤` the last one seen for that vehicle is ignored as stale. So a CLEARED that arrives before its ARRIVED is a no-op, the late ARRIVED is then rejected, and the net result is correct.
4. **Queues are sets of vehicle IDs, not counters**, so they can't drop below zero: a CLEARED for a vehicle that isn't queued is a no-op. A second ARRIVED for an already-queued vehicle is ignored.
5. **Wait time is measured from server receive time**, not the device `timestamp`, so sensor clock skew can't game the scheduler. The device timestamp is validated and stored in the dedupe ledger.
6. **Duplicate responses** return the *original* outcome with `duplicate: true` and HTTP 200, so retrying clients see the same result.
7. **FAIL_SAFE goes straight to all-red** (skipping yellow). This is the only exception to invariant 2: with the controller offline we can't command a yellow, and real controllers fall back to flashing red themselves. It is allowed only in `FAIL_SAFE` and covered by the fuzz test.
8. **An emergency that never reports `VEHICLE_CLEARED`** would otherwise hold its green forever. After `emergencyMaxMs` (default 120 s, configurable 10 s–30 min per junction) the vehicle is assumed gone and `EMERGENCY_TIMEOUT` is logged. Trade-off: a very slow emergency vehicle could lose its green early, so a real site would pair this with an alert to a supervisor.
9. **Demo timings:** min-green 8 s, max-green 45 s, ACK timeout 3 s, starvation 60 s. They can be overridden per junction at creation. Yellow (5 s) and all-red (2 s) follow the spec.
10. **Authentication and authorization are out of scope.** `operator_id` is trusted from the request.
11. **Junction and event IDs** must start with a letter or digit and may then contain only letters, digits and `_ . : -`, because they appear in URLs (an ID like `..` would break the path).
12. **The stress test fires 5 requests at once**: truck, ambulance, a conflicting manual override, and the same forklift message twice (dedupe). The result table shows the expected and the actual outcome for each one; where the order decides the result, both valid outcomes are listed. Out-of-order `sequence_no` handling is covered by the backend tests.
13. **Demo hosting:** Render's free tier has no persistent disk, so the live demo's SQLite data resets when the API is redeployed (not on a plain process restart). Persistence across restarts is covered by the automated restart test and works locally.

## 5. Implementation Status & Next Steps

**Completed**
- **Domain engine:** all four invariants, the scoring formula with starvation protection, emergency preemption with a time limit, the manual override policy (locks, expiry, suspension during emergencies), and DEGRADED / FAIL_SAFE handling.
- **Telemetry:** validation, `event_id` dedupe (also across junctions and restarts), out-of-order `sequence_no` handling, and queues that can't go negative.
- **Concurrency:** a single-writer actor per junction plus an optimistic version check.
- **Persistence & recovery:** SQLite state, an append-only audit log enforced by triggers, crash recovery on boot, and dynamic junction creation with any approach subset.
- **Controller adapter:** a simulated PLC with auto-ACK and a configurable delay, plus manual ACK, NACK, OFFLINE, ONLINE and delayed ACK.
- **API:** every endpoint in the brief, an SSE live stream, and a filterable, paginated history. Docs in `docs/API.md` and a Postman collection.
- **Operator console:** a simple default view with a "How to use" box; a status strip under the picture showing the active mode, controller status and, per road, the requested (`desired_signals`) vs confirmed (`actual_signals`) light and queue count; a "Safety tests" card with the one-click concurrent stress test and controller ACK/NACK/OFFLINE/ONLINE buttons; an **Advanced** switch that only adds engineer details, the operator name, the hold duration and delayed ACK; vehicles drawn as cars that roll in, move up the queue and drive across the junction along their lane; optional auto-drive that lets the front car on each confirmed-green road drive off every 2 s (ambulances first), acting as the road sensors; a live intersection showing desired vs actual signals, queues, mode and controller status; a simulation and override panel; a one-click concurrent stress test with expected vs actual results; a filterable audit log (event type, road, mode); junction switching and creation; loading, busy and disabled states; an offline banner with automatic reconnect; and rejection messages.
- **Tests:** 41 backend tests (including a 3,000-step invariant fuzz test, concurrency races and a restart test) and 14 frontend tests. Each bug found in review has a regression test that fails without its fix.
- **Deployment:** frontend on Vercel, API on Render.

**Partially implemented**
- **Commit-then-send without an outbox.** It is safe because recovery re-sends the safe command, but a controller command is not itself persisted, so there is no record of commands that were committed but never sent.
- **Frontend tests** cover the live-stream hook and the text helpers only; there are no component or end-to-end tests yet.
- **Single-process scaling.** The optimistic version check detects a second writer, but nothing routes a junction to a single owner across several instances.
- **MQTT** (optional bonus) is not implemented. The `JunctionService` inputs are transport-agnostic, so it would be an adapter.

**Next**
- An MQTT adapter for telemetry.
- Postgres with `SELECT … FOR UPDATE` or advisory locks for multi-instance deployments, and a transactional outbox for controller commands.
- Alerting when a junction enters DEGRADED / FAIL_SAFE or an emergency times out.
- Authentication with role-based permissions for overrides, and idempotency keys for operator commands.
- Component tests (React Testing Library) and a Playwright run of the stress test and the offline flow.
- Pruning or archiving old `telemetry_events` rows.

## 6. AI / Tool Usage

**Claude Code (Anthropic's coding agent, in the Claude desktop app)** was my main AI tool. I used it as a pair-programmer for the whole project:

- **Design and backend:** I worked through the brief with it, chose the architecture (pure domain engine, one actor per junction, SQLite, simulated PLC), and had it draft the engine, actor, persistence, controller simulator and REST/SSE API together with their tests. I reviewed the safety rules, the scoring formula and the override and recovery policies, and changed them where I disagreed.
- **Frontend with subagents:** the console was first built with Vite + React and then moved to Next.js. For the light-mode redesign, Claude Code ran **subagents in parallel**, each building one part of the UI (intersection view, status panel, control panel, audit log, junction bar), and then combined and checked their work.
- **Code review:** I ran three review passes with Claude Code's code-review tool over the backend and frontend. They found real bugs, such as a manual-override lock gap, an audit-log paging gap, the live stream not reconnecting after an HTTP error, and an emergency that could hold its green forever. All were fixed.
- **Regression tests:** for each fixed bug it wrote a test, then temporarily removed the fix to confirm the test fails without it.
- **Verification and deployment:** it ran the test suites, type checks and builds, used its built-in browser to click through the console (stress test, emergency, offline and recovery flows), and helped deploy the frontend to Vercel and the API to Render.
- **Docs:** it drafted this README, `docs/API.md` and the Postman collection, which I edited.

**How I checked the AI's work:** every change went through the automated tests (including the invariant fuzz test) and a manual run in the browser, and I read and reviewed the code before committing. All commits are mine.
