import { decideAutomatic, bestPhase, scorePhase } from './scheduler.js';
import {
  InvariantViolation,
  allRed,
  assertNoConflict,
  assertTransition,
  signalsEqual,
  signalsFor,
} from './signals.js';
import {
  type ActualSignals,
  type AuditEntry,
  type ControllerReport,
  type Direction,
  type Effect,
  type EngineInput,
  type JunctionConfig,
  type JunctionState,
  type Mode,
  type OperatorCommand,
  type Outcome,
  type PhaseId,
  type QueuedVehicle,
  type ScoringWeights,
  type Stage,
  type StepResult,
  type TelemetryEvent,
  type TimingConfig,
  PHASE_DIRECTIONS,
  phaseOf,
} from './types.js';

export const DEFAULT_TIMING: TimingConfig = {
  yellowMs: 5_000,
  allRedMs: 2_000,
  minGreenMs: 8_000,
  maxGreenMs: 45_000,
  ackTimeoutMs: 3_000,
  recoveryHoldMs: 3_000,
  manualDefaultMs: 120_000,
  manualMaxMs: 600_000,
  starvationMs: 60_000,
  emergencyMaxMs: 120_000,
};

export const DEFAULT_WEIGHTS: ScoringWeights = {
  priority: { EMERGENCY: 50, TRUCK: 5, FORKLIFT: 3, EMPLOYEE_VEHICLE: 1 },
  perVehicle: 2,
  perWaitSecond: 0.5,
  starvationBoost: 1_000,
  hysteresis: 5,
};

/**
 * Out-of-order protection only needs recent history: forget a vehicle's last sequence_no once it is
 * no longer queued and has been quiet for SEQ_TTL_MS, and never track more than MAX_TRACKED_VEHICLES.
 * This keeps the state (cloned and compared on every tick) small.
 */
const SEQ_TTL_MS = 10 * 60_000;
const MAX_TRACKED_VEHICLES = 1_000;

/** Mutable working copy for one step. Only engine.ts mutates state, and only on a clone. */
class Ctx {
  readonly effects: Effect[] = [];
  constructor(
    readonly s: JunctionState,
    readonly now: number,
    readonly actor: string,
  ) {}

  get approaches(): Direction[] {
    return this.s.config.approaches;
  }

  audit(
    type: string,
    opts: { direction?: Direction | null; phase?: PhaseId | null; details?: Record<string, unknown>; actor?: string } = {},
  ): void {
    const entry: AuditEntry = {
      type,
      direction: opts.direction ?? null,
      phase: opts.phase ?? null,
      mode: this.s.mode,
      actor: opts.actor ?? this.actor,
      details: opts.details ?? {},
      at: this.now,
    };
    this.effects.push({ type: 'AUDIT', entry });
  }
}

const ok = (code = 'APPLIED', message = 'Applied'): Outcome => ({ accepted: true, code, message });
const rejected = (code: string, message: string): Outcome => ({ accepted: false, code, message });

// ===========================================================================
// Public API
// ===========================================================================

export interface CreateJunctionInput {
  id: string;
  name: string;
  approaches?: Direction[];
  timing?: Partial<TimingConfig>;
  weights?: Partial<ScoringWeights>;
}

export function createJunction(input: CreateJunctionInput, now: number): StepResult {
  const config: JunctionConfig = {
    approaches: input.approaches ?? ['NORTH', 'SOUTH', 'EAST', 'WEST'],
    timing: { ...DEFAULT_TIMING, ...input.timing },
    weights: { ...DEFAULT_WEIGHTS, ...input.weights },
  };
  const s: JunctionState = {
    junctionId: input.id,
    name: input.name,
    config,
    mode: 'AUTOMATIC',
    stage: 'ALL_RED',
    activePhase: null,
    targetPhase: null,
    stageStartedAt: now,
    stageEndsAt: now + config.timing.allRedMs,
    desired: signalsFor('ALL_RED', null, config.approaches),
    actual: unknownSignals(config.approaches),
    queues: Object.fromEntries(config.approaches.map((d) => [d, []])),
    vehicleSeq: {},
    manual: null,
    emergency: null,
    controller: { status: 'ONLINE', pending: null, lastAckAt: null, commandSeq: 0 },
    degraded: null,
    version: 1,
    updatedAt: now,
  };
  const ctx = new Ctx(s, now, 'system');
  ctx.audit('JUNCTION_CREATED', { details: { name: input.name, approaches: config.approaches } });
  // A new junction starts in ALL_RED and must get an ACK for it before any GREEN.
  sendCommand(ctx);
  return { state: s, effects: ctx.effects, outcome: ok('CREATED', 'Junction created'), changed: true };
}

/**
 * The whole domain in one pure function: (state, input, now) -> (new state, effects, outcome).
 * The input is applied, then time-driven rules (`advance`) run, then invariants are re-checked.
 */
export function step(prev: JunctionState, input: EngineInput, now: number, actor = 'system'): StepResult {
  const s = structuredClone(prev);
  const ctx = new Ctx(s, now, actor);

  let outcome: Outcome;
  switch (input.kind) {
    case 'TELEMETRY':
      outcome = applyTelemetry(ctx, input.event);
      break;
    case 'OPERATOR':
      outcome = applyOperator(ctx, input.command);
      break;
    case 'CONTROLLER':
      outcome = applyController(ctx, input.report);
      break;
    case 'RECOVER_AFTER_RESTART':
      outcome = recoverAfterRestart(ctx);
      break;
    case 'TICK':
      outcome = ok('TICK', 'Tick');
      break;
  }

  advance(ctx);

  // Last line of defence: never let a conflicting desired state leave the engine.
  assertNoConflict(s.desired, 'desired');

  const changed = ctx.effects.length > 0 || JSON.stringify(prev) !== JSON.stringify(s);
  if (!changed) return { state: prev, effects: [], outcome, changed: false };
  s.version = prev.version + 1;
  s.updatedAt = now;
  return { state: s, effects: ctx.effects, outcome, changed: true };
}

// ===========================================================================
// Time-driven rules (run after every input and on every TICK)
// ===========================================================================

function advance(ctx: Ctx): void {
  const { s, now } = ctx;

  // 1. Command not acknowledged in time -> we no longer know what the field shows.
  const pending = s.controller.pending;
  if (pending && now >= pending.deadline) {
    ctx.audit('ACK_TIMEOUT', { details: { commandId: pending.commandId, signals: pending.signals } });
    s.controller.pending = null;
    s.actual = unknownSignals(ctx.approaches);
    enterDegraded(ctx, 'ACK_TIMEOUT');
  }

  // 2. Manual override expiry.
  if (s.manual && now >= s.manual.expiresAt) {
    ctx.audit('MANUAL_EXPIRED', { phase: s.manual.phase, details: { operatorId: s.manual.operatorId } });
    s.manual = null;
    if (s.mode === 'MANUAL') setMode(ctx, 'AUTOMATIC', 'MANUAL_EXPIRED');
  }

  // 2b. Emergency pre-emption that never got its "cleared" message: assume the vehicle passed.
  // Junctions saved before this setting existed fall back to the default.
  const emergencyMaxMs = s.config.timing.emergencyMaxMs ?? DEFAULT_TIMING.emergencyMaxMs;
  if (s.mode === 'EMERGENCY' && s.emergency && now - s.emergency.since >= emergencyMaxMs) {
    const e = s.emergency;
    const queue = s.queues[e.direction];
    const i = queue ? queue.findIndex((v) => v.vehicleId === e.vehicleId) : -1;
    if (queue && i >= 0) queue.splice(i, 1);
    ctx.audit('EMERGENCY_TIMEOUT', { direction: e.direction, phase: e.phase, details: { vehicleId: e.vehicleId, afterMs: now - e.since } });
    onEmergencyCleared(ctx);
  }

  // 3. Leave DEGRADED once the controller has been healthy and consistent for recoveryHoldMs.
  if (canRecover(ctx)) restoreOperationalMode(ctx);

  // 4. Desired vs actual divergence with nothing in flight -> DEGRADED (re-sync).
  if (s.mode !== 'FAIL_SAFE' && !s.controller.pending && !signalsEqual(s.actual, s.desired, ctx.approaches)) {
    enterDegraded(ctx, 'STATE_DIVERGENCE');
  }

  // 5. Stage timers and phase decisions.
  if (s.stage === 'YELLOW') {
    if (s.stageEndsAt !== null && now >= s.stageEndsAt) enterStage(ctx, 'ALL_RED', null, 'YELLOW_ELAPSED');
  } else if (s.stage === 'ALL_RED') {
    if (s.stageEndsAt === null || now >= s.stageEndsAt) {
      const next = nextGreenPhase(s, now);
      // Invariant 4 in practice: GREEN is only commanded once the controller CONFIRMED all-red.
      if (next && !s.controller.pending && allRed(s.actual, ctx.approaches)) {
        enterStage(ctx, 'GREEN', next, `${s.mode}_GREEN`);
      } else if (!next && s.mode === 'AUTOMATIC' && s.targetPhase) {
        // Demand for the target went away while clearing: rest in all-red instead of advertising a stale target.
        s.targetPhase = null;
      }
    }
  } else {
    decideDuringGreen(ctx);
  }
}

function decideDuringGreen(ctx: Ctx): void {
  const { s, now } = ctx;
  switch (s.mode) {
    case 'EMERGENCY':
      if (s.emergency && s.emergency.phase !== s.activePhase) requestPhase(ctx, s.emergency.phase, 'EMERGENCY_PREEMPTION');
      break;
    case 'MANUAL':
      if (s.manual && s.manual.phase !== s.activePhase) requestPhase(ctx, s.manual.phase, 'MANUAL_OVERRIDE');
      break;
    case 'AUTOMATIC': {
      const decision = decideAutomatic(s, now);
      if (decision) requestPhase(ctx, decision.switchTo, decision.reason);
      break;
    }
    case 'DEGRADED':
    case 'FAIL_SAFE':
      // Should be unreachable (enterDegraded/enterFailSafe leave GREEN), but stay safe.
      enterStage(ctx, 'YELLOW', s.activePhase, 'UNSAFE_MODE_CLEARANCE');
      break;
  }
}

function nextGreenPhase(s: JunctionState, now: number): PhaseId | null {
  switch (s.mode) {
    case 'DEGRADED':
    case 'FAIL_SAFE':
      return null;
    case 'EMERGENCY':
      return s.emergency?.phase ?? null;
    case 'MANUAL':
      return s.manual?.phase ?? null;
    case 'AUTOMATIC':
      if (s.targetPhase && scorePhase(s, s.targetPhase, now) > 0) return s.targetPhase;
      return bestPhase(s, now); // rests in ALL_RED when there is no demand
  }
}

// ===========================================================================
// Signal stage machine
// ===========================================================================

/** The ONLY place signal states change. Enforces invariants 1, 2 and 4. */
function enterStage(ctx: Ctx, stage: Stage, phase: PhaseId | null, reason: string): void {
  const { s, now } = ctx;
  const t = s.config.timing;
  assertTransition(s.stage, stage, s.mode === 'FAIL_SAFE');

  if (stage === 'GREEN') {
    if (phase === null) throw new InvariantViolation('GREEN without a phase');
    if (s.mode === 'DEGRADED' || s.mode === 'FAIL_SAFE') throw new InvariantViolation(`GREEN while ${s.mode}`);
    if (s.controller.pending || !allRed(s.actual, ctx.approaches)) {
      throw new InvariantViolation('GREEN commanded before ALL_RED was confirmed by the controller');
    }
  }

  const desired = signalsFor(stage, phase, ctx.approaches);
  assertNoConflict(desired, 'desired');

  const from = s.stage;
  s.stage = stage;
  s.activePhase = stage === 'ALL_RED' ? null : phase;
  s.stageStartedAt = now;
  s.stageEndsAt = stage === 'YELLOW' ? now + t.yellowMs : stage === 'ALL_RED' ? now + t.allRedMs : null;
  if (stage === 'GREEN') s.targetPhase = null;
  s.desired = desired;

  ctx.audit('SIGNAL_STAGE_CHANGED', {
    phase: phase ?? s.targetPhase,
    details: { from, to: stage, reason, desired, targetPhase: s.targetPhase },
  });
  sendCommand(ctx);
}

/** Ask for a phase to become GREEN. Always goes through the full clearance sequence. */
function requestPhase(ctx: Ctx, phase: PhaseId, reason: string): void {
  const { s } = ctx;
  if (s.stage === 'GREEN') {
    if (s.activePhase === phase) {
      s.targetPhase = null;
      return;
    }
    s.targetPhase = phase;
    enterStage(ctx, 'YELLOW', s.activePhase, reason);
    return;
  }
  // YELLOW or ALL_RED: clearance already running, just re-aim it.
  s.targetPhase = phase;
}

function sendCommand(ctx: Ctx): void {
  const { s, now } = ctx;
  if (s.controller.status === 'OFFLINE') {
    s.controller.pending = null;
    return;
  }
  s.controller.commandSeq += 1;
  const command = {
    commandId: `${s.junctionId}-C${s.controller.commandSeq}`,
    signals: { ...s.desired },
    issuedAt: now,
    deadline: now + s.config.timing.ackTimeoutMs,
  };
  // A newer command supersedes any older one still in flight; a late ACK for the old one is ignored.
  s.controller.pending = command;
  ctx.effects.push({ type: 'SEND_TO_CONTROLLER', command });
}

// ===========================================================================
// Modes
// ===========================================================================

function setMode(ctx: Ctx, mode: Mode, reason: string): void {
  const { s } = ctx;
  if (s.mode === mode) return;
  const from = s.mode;
  s.mode = mode;
  ctx.audit('MODE_CHANGED', { details: { from, to: mode, reason } });
}

function enterDegraded(ctx: Ctx, reason: string): void {
  const { s, now } = ctx;
  if (s.mode === 'FAIL_SAFE') return;
  if (s.mode === 'DEGRADED') ctx.audit('DEGRADED_RETRY', { details: { reason } });
  s.degraded = { reason, since: now };
  setMode(ctx, 'DEGRADED', reason);
  s.targetPhase = null;
  // Drive the field to a known safe state, still honouring the clearance sequence.
  if (s.stage === 'GREEN') enterStage(ctx, 'YELLOW', s.activePhase, 'DEGRADED_CLEARANCE');
  else if (s.stage === 'ALL_RED') enterStage(ctx, 'ALL_RED', null, 'DEGRADED_RESYNC');
  else if (!s.controller.pending) sendCommand(ctx); // YELLOW: re-send it, timer keeps running
}

function enterFailSafe(ctx: Ctx, reason: string): void {
  const { s, now } = ctx;
  s.degraded = { reason, since: now };
  setMode(ctx, 'FAIL_SAFE', reason);
  s.targetPhase = null;
  s.controller.pending = null;
  // We cannot talk to the controller: assume its hardware fallback (flashing red) and plan all-red.
  enterStage(ctx, 'ALL_RED', null, 'FAIL_SAFE');
  s.actual = unknownSignals(ctx.approaches);
}

function canRecover(ctx: Ctx): boolean {
  const { s, now } = ctx;
  if (s.mode !== 'DEGRADED' || !s.degraded) return false;
  if (s.controller.status !== 'ONLINE' || s.controller.pending || s.controller.lastAckAt === null) return false;
  if (s.stage !== 'ALL_RED' || !allRed(s.actual, ctx.approaches)) return false;
  const healthySince = Math.max(s.degraded.since, s.controller.lastAckAt);
  return now - healthySince >= s.config.timing.recoveryHoldMs;
}

function restoreOperationalMode(ctx: Ctx): void {
  const { s } = ctx;
  ctx.audit('DEGRADED_RECOVERED', { details: { reason: s.degraded?.reason } });
  s.degraded = null;
  // Priority on recovery: emergency (active or deferred) > live manual override > automatic.
  if (!s.emergency) {
    const e = oldestEmergency(s);
    if (e) s.emergency = { vehicleId: e.vehicle.vehicleId, direction: e.direction, phase: phaseOf(e.direction), since: ctx.now };
  }
  if (s.emergency) {
    // The ambulance could not move while the lights were held red: its time limit starts again now.
    s.emergency.since = ctx.now;
    setMode(ctx, 'EMERGENCY', 'RECOVERED_WITH_EMERGENCY_WAITING');
    s.targetPhase = s.emergency.phase;
  } else if (s.manual) setMode(ctx, 'MANUAL', 'RECOVERED_MANUAL_STILL_ACTIVE');
  else setMode(ctx, 'AUTOMATIC', 'RECOVERED');
}

// ===========================================================================
// Telemetry
// ===========================================================================

function applyTelemetry(ctx: Ctx, e: TelemetryEvent): Outcome {
  const { s, now } = ctx;
  if (!ctx.approaches.includes(e.direction)) {
    return rejected('UNKNOWN_APPROACH', `Junction ${s.junctionId} has no ${e.direction} approach`);
  }

  const prev = s.vehicleSeq[e.vehicle_id];
  if (prev && e.sequence_no <= prev.seq) {
    ctx.audit('EVENT_IGNORED', {
      direction: e.direction,
      details: { reason: 'STALE_SEQUENCE', eventId: e.event_id, vehicleId: e.vehicle_id, sequenceNo: e.sequence_no, lastSeq: prev.seq },
    });
    return ok('IGNORED_STALE_SEQUENCE', `sequence_no ${e.sequence_no} <= last seen ${prev.seq} for ${e.vehicle_id}`);
  }
  s.vehicleSeq[e.vehicle_id] = { seq: e.sequence_no, at: now };
  pruneVehicleSeq(s, now);

  const found = findVehicle(s, e.vehicle_id);

  if (e.event_type === 'VEHICLE_ARRIVED') {
    if (found) {
      ctx.audit('EVENT_IGNORED', { direction: e.direction, details: { reason: 'ALREADY_QUEUED', eventId: e.event_id, vehicleId: e.vehicle_id } });
      return ok('IGNORED_ALREADY_QUEUED', `${e.vehicle_id} is already queued`);
    }
    // Wait time is measured from server receive time (immune to device clock skew).
    const vehicle: QueuedVehicle = { vehicleId: e.vehicle_id, type: e.vehicle_type, arrivedAt: now, eventId: e.event_id };
    (s.queues[e.direction] ??= []).push(vehicle);
    ctx.audit('VEHICLE_ARRIVED', {
      direction: e.direction,
      phase: phaseOf(e.direction),
      details: { vehicleId: e.vehicle_id, vehicleType: e.vehicle_type, eventId: e.event_id, queueLength: s.queues[e.direction]!.length },
    });
    if (e.vehicle_type === 'EMERGENCY') onEmergencyArrival(ctx, vehicle, e.direction);
    return ok();
  }

  // VEHICLE_CLEARED
  if (!found) {
    // Never decrement below zero: a clear for an unknown vehicle is a no-op.
    ctx.audit('EVENT_IGNORED', { direction: e.direction, details: { reason: 'NOT_IN_QUEUE', eventId: e.event_id, vehicleId: e.vehicle_id } });
    return ok('IGNORED_NOT_QUEUED', `${e.vehicle_id} is not queued`);
  }
  const queue = s.queues[found.direction]!;
  queue.splice(queue.indexOf(found.vehicle), 1);
  ctx.audit('VEHICLE_CLEARED', {
    direction: found.direction,
    phase: phaseOf(found.direction),
    details: { vehicleId: e.vehicle_id, vehicleType: found.vehicle.type, eventId: e.event_id, queueLength: queue.length, waitedMs: now - found.vehicle.arrivedAt },
  });
  if (s.emergency?.vehicleId === e.vehicle_id) onEmergencyCleared(ctx);
  return ok();
}

function onEmergencyArrival(ctx: Ctx, vehicle: QueuedVehicle, direction: Direction): void {
  const { s } = ctx;
  if (s.mode === 'DEGRADED' || s.mode === 'FAIL_SAFE') {
    ctx.audit('EMERGENCY_DEFERRED', { direction, details: { vehicleId: vehicle.vehicleId, reason: `controller ${s.mode}` } });
    return;
  }
  if (s.emergency) {
    ctx.audit('EMERGENCY_QUEUED', { direction, details: { vehicleId: vehicle.vehicleId, behind: s.emergency.vehicleId } });
    return;
  }
  activateEmergency(ctx, vehicle.vehicleId, direction);
}

function activateEmergency(ctx: Ctx, vehicleId: string, direction: Direction): void {
  const { s, now } = ctx;
  const phase = phaseOf(direction);
  s.emergency = { vehicleId, direction, phase, since: now };
  setMode(ctx, 'EMERGENCY', 'EMERGENCY_VEHICLE');
  ctx.audit('EMERGENCY_PREEMPTION', {
    direction,
    phase,
    details: { vehicleId, manualSuspended: s.manual !== null, fromStage: s.stage, fromPhase: s.activePhase },
  });
  requestPhase(ctx, phase, 'EMERGENCY_PREEMPTION'); // bypasses min-green, never bypasses clearance
}

function onEmergencyCleared(ctx: Ctx): void {
  const { s } = ctx;
  ctx.audit('EMERGENCY_CLEARED', { direction: s.emergency!.direction, phase: s.emergency!.phase, details: { vehicleId: s.emergency!.vehicleId } });
  s.emergency = null;
  if (s.mode !== 'EMERGENCY') return; // e.g. DEGRADED: restore logic will pick the right mode later
  const next = oldestEmergency(s);
  if (next) activateEmergency(ctx, next.vehicle.vehicleId, next.direction);
  else if (s.manual) setMode(ctx, 'MANUAL', 'EMERGENCY_CLEARED_RESUME_MANUAL');
  else setMode(ctx, 'AUTOMATIC', 'EMERGENCY_CLEARED');
}

// ===========================================================================
// Operator commands
// ===========================================================================

function applyOperator(ctx: Ctx, cmd: OperatorCommand): Outcome {
  const { s, now } = ctx;

  if (cmd.type === 'RETURN_TO_AUTOMATIC') {
    // Any operator may hand control back: returning to automatic never reduces safety.
    if (!s.manual && s.mode !== 'MANUAL') return ok('ALREADY_AUTOMATIC', 'No manual override active');
    ctx.audit('RETURN_TO_AUTOMATIC', { actor: cmd.operator_id, phase: s.manual?.phase ?? null, details: { previousHolder: s.manual?.operatorId } });
    s.manual = null;
    if (s.mode === 'MANUAL') setMode(ctx, 'AUTOMATIC', 'OPERATOR_RETURN_TO_AUTOMATIC');
    return ok();
  }

  const phase = cmd.phase ?? (cmd.direction ? phaseOf(cmd.direction) : null);
  const reject = (code: string, message: string): Outcome => {
    ctx.audit('MANUAL_OVERRIDE_REJECTED', { actor: cmd.operator_id, phase, details: { code, message } });
    return rejected(code, message);
  };

  if (!phase) return reject('INVALID_COMMAND', 'phase or direction is required');
  if (!PHASE_DIRECTIONS[phase].some((d) => ctx.approaches.includes(d))) return reject('UNKNOWN_PHASE', `Junction has no ${phase} approaches`);
  if (s.mode === 'DEGRADED' || s.mode === 'FAIL_SAFE') return reject('CONTROLLER_UNHEALTHY', `Manual green refused while ${s.mode}`);
  if (s.mode === 'EMERGENCY') return reject('EMERGENCY_ACTIVE', 'An emergency vehicle has priority; retry after it clears');
  // The hold belongs to one operator: others may not change, extend or take it over until it ends.
  if (s.manual && s.manual.operatorId !== cmd.operator_id) {
    return reject('MANUAL_HELD_BY_OTHER_OPERATOR', `Override held by ${s.manual.operatorId} for ${s.manual.phase} until ${new Date(s.manual.expiresAt).toISOString()}`);
  }

  const t = s.config.timing;
  const durationMs = Math.min(Math.max((cmd.duration_s ?? t.manualDefaultMs / 1000) * 1000, 10_000), t.manualMaxMs);
  s.manual = { phase, operatorId: cmd.operator_id, since: now, expiresAt: now + durationMs };
  setMode(ctx, 'MANUAL', 'OPERATOR_MANUAL_GREEN');
  ctx.audit('MANUAL_OVERRIDE_GRANTED', { actor: cmd.operator_id, phase, details: { durationMs, expiresAt: s.manual.expiresAt } });
  requestPhase(ctx, phase, 'MANUAL_OVERRIDE');
  return ok('APPLIED', `Manual green for ${phase} granted for ${durationMs / 1000}s`);
}

// ===========================================================================
// Controller feedback
// ===========================================================================

function applyController(ctx: Ctx, report: ControllerReport): Outcome {
  const { s, now } = ctx;
  const pending = s.controller.pending;

  switch (report.status) {
    case 'ACK':
    case 'NACK': {
      if (s.controller.status === 'OFFLINE') return ok('IGNORED_CONTROLLER_OFFLINE', 'Controller is offline; report ONLINE first');
      if (!pending || (report.commandId && report.commandId !== pending.commandId)) {
        ctx.audit('CONTROLLER_STALE_REPORT', { details: { status: report.status, commandId: report.commandId, pending: pending?.commandId ?? null } });
        return ok('IGNORED_STALE', `No pending command matches ${report.commandId ?? '(latest)'}`);
      }
      s.controller.pending = null;
      if (report.status === 'NACK') {
        ctx.audit('CONTROLLER_NACK', { details: { commandId: pending.commandId } });
        enterDegraded(ctx, 'CONTROLLER_NACK');
        return ok('APPLIED', 'NACK recorded; junction DEGRADED');
      }
      const actual: ActualSignals = { ...pending.signals };
      assertNoConflict(actual, 'actual');
      s.actual = actual;
      s.controller.lastAckAt = now;
      ctx.audit('CONTROLLER_ACK', { details: { commandId: pending.commandId, latencyMs: now - pending.issuedAt, actual } });
      return ok();
    }
    case 'OFFLINE':
      if (s.controller.status === 'OFFLINE') return ok('ALREADY_OFFLINE', 'Controller already offline');
      s.controller.status = 'OFFLINE';
      ctx.audit('CONTROLLER_OFFLINE');
      enterFailSafe(ctx, 'CONTROLLER_OFFLINE');
      return ok('APPLIED', 'Controller offline; junction FAIL_SAFE');
    case 'ONLINE':
      if (s.controller.status === 'ONLINE') return ok('ALREADY_ONLINE', 'Controller already online');
      s.controller.status = 'ONLINE';
      ctx.audit('CONTROLLER_ONLINE');
      // Never jump straight back to service: re-sync to all-red first via DEGRADED.
      s.degraded = { reason: 'CONTROLLER_RECONNECTED', since: now };
      setMode(ctx, 'DEGRADED', 'CONTROLLER_RECONNECTED');
      enterStage(ctx, 'ALL_RED', null, 'RESYNC_AFTER_RECONNECT');
      return ok('APPLIED', 'Controller online; re-syncing before returning to service');
  }
}

// ===========================================================================
// Crash recovery
// ===========================================================================

function recoverAfterRestart(ctx: Ctx): Outcome {
  const { s, now } = ctx;
  ctx.audit('RESTART_RECOVERY', {
    details: { persistedMode: s.mode, persistedStage: s.stage, persistedPhase: s.activePhase, persistedDesired: s.desired },
  });
  // We do not know what the field shows after a crash, and any in-flight command is lost.
  s.actual = unknownSignals(ctx.approaches);
  s.controller.pending = null;
  if (s.controller.status === 'OFFLINE' || s.mode === 'FAIL_SAFE') {
    enterFailSafe(ctx, s.degraded?.reason ?? 'RESTART_WHILE_OFFLINE');
    return ok('RECOVERED', 'Restored in FAIL_SAFE');
  }
  // Keep emergency/manual records so restoreOperationalMode can resume them after re-sync.
  s.degraded = { reason: 'RESTART_RECOVERY', since: now };
  setMode(ctx, 'DEGRADED', 'RESTART_RECOVERY');
  s.targetPhase = null;
  if (s.stage === 'GREEN') {
    enterStage(ctx, 'YELLOW', s.activePhase, 'RESTART_RECOVERY'); // possibly-green field still gets a yellow
  } else if (s.stage === 'YELLOW') {
    s.stageStartedAt = now; // restart the full yellow: we can't know how long it really showed
    s.stageEndsAt = now + s.config.timing.yellowMs;
    sendCommand(ctx);
  } else {
    enterStage(ctx, 'ALL_RED', null, 'RESTART_RECOVERY');
  }
  return ok('RECOVERED', 'Re-syncing controller after restart');
}

// ===========================================================================
// Helpers
// ===========================================================================

function unknownSignals(approaches: Direction[]): ActualSignals {
  return Object.fromEntries(approaches.map((d) => [d, 'UNKNOWN']));
}

function findVehicle(s: JunctionState, vehicleId: string): { direction: Direction; vehicle: QueuedVehicle } | null {
  for (const [direction, queue] of Object.entries(s.queues) as [Direction, QueuedVehicle[]][]) {
    const vehicle = queue.find((v) => v.vehicleId === vehicleId);
    if (vehicle) return { direction, vehicle };
  }
  return null;
}

function oldestEmergency(s: JunctionState): { direction: Direction; vehicle: QueuedVehicle } | null {
  let best: { direction: Direction; vehicle: QueuedVehicle } | null = null;
  for (const [direction, queue] of Object.entries(s.queues) as [Direction, QueuedVehicle[]][]) {
    for (const vehicle of queue) {
      if (vehicle.type === 'EMERGENCY' && (!best || vehicle.arrivedAt < best.vehicle.arrivedAt)) best = { direction, vehicle };
    }
  }
  return best;
}

function pruneVehicleSeq(s: JunctionState, now: number): void {
  const queued = new Set(Object.values(s.queues).flatMap((q) => (q ?? []).map((v) => v.vehicleId)));
  for (const [k, v] of Object.entries(s.vehicleSeq)) {
    if (!queued.has(k) && now - v.at > SEQ_TTL_MS) delete s.vehicleSeq[k];
  }
  const keys = Object.keys(s.vehicleSeq);
  if (keys.length <= MAX_TRACKED_VEHICLES) return;
  keys
    .filter((k) => !queued.has(k))
    .sort((a, b) => s.vehicleSeq[a]!.at - s.vehicleSeq[b]!.at)
    .slice(0, keys.length - MAX_TRACKED_VEHICLES)
    .forEach((k) => delete s.vehicleSeq[k]);
}
