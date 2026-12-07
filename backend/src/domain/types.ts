// Pure domain types. Nothing in src/domain imports HTTP, DB, timers or Date.now():
// time is always passed in as `now` (epoch ms), so the engine is deterministic and testable.

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const PHASES = ['NS', 'EW'] as const;
export type PhaseId = (typeof PHASES)[number];

/** Directions inside one phase never conflict with each other; directions in different phases always do. */
export const PHASE_DIRECTIONS: Record<PhaseId, readonly Direction[]> = {
  NS: ['NORTH', 'SOUTH'],
  EW: ['EAST', 'WEST'],
};

export function phaseOf(direction: Direction): PhaseId {
  return direction === 'NORTH' || direction === 'SOUTH' ? 'NS' : 'EW';
}

export type Signal = 'GREEN' | 'YELLOW' | 'RED';
/** What the controller physically shows. UNKNOWN = not confirmed (boot, timeout, offline). */
export type ActualSignal = Signal | 'UNKNOWN';
export type Signals = Partial<Record<Direction, Signal>>;
export type ActualSignals = Partial<Record<Direction, ActualSignal>>;

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'] as const;
export type Mode = (typeof MODES)[number];

export type Stage = 'GREEN' | 'YELLOW' | 'ALL_RED';

export interface TimingConfig {
  yellowMs: number;
  allRedMs: number;
  minGreenMs: number;
  maxGreenMs: number;
  ackTimeoutMs: number;
  /** How long the controller must stay consistent before leaving DEGRADED. */
  recoveryHoldMs: number;
  manualDefaultMs: number;
  manualMaxMs: number;
  /** A vehicle waiting longer than this makes its phase "starving". */
  starvationMs: number;
  /** Emergency pre-emption ends by itself if the vehicle's "cleared" message never arrives. */
  emergencyMaxMs: number;
}

export interface ScoringWeights {
  priority: Record<VehicleType, number>;
  perVehicle: number;
  perWaitSecond: number;
  starvationBoost: number;
  /** A challenger phase must beat the active phase by this much to force a switch. */
  hysteresis: number;
}

export interface JunctionConfig {
  approaches: Direction[];
  timing: TimingConfig;
  weights: ScoringWeights;
}

export interface QueuedVehicle {
  vehicleId: string;
  type: VehicleType;
  arrivedAt: number;
  eventId: string;
}

export interface ControllerCommand {
  commandId: string;
  signals: Signals;
  issuedAt: number;
  deadline: number;
}

export interface JunctionState {
  junctionId: string;
  name: string;
  config: JunctionConfig;
  mode: Mode;

  stage: Stage;
  /** Phase currently GREEN or YELLOW; null during ALL_RED. */
  activePhase: PhaseId | null;
  /** Phase we are clearing towards (set while in YELLOW / ALL_RED). */
  targetPhase: PhaseId | null;
  stageStartedAt: number;
  /** When YELLOW / ALL_RED may end. null for GREEN (green ends by decision, not by timer). */
  stageEndsAt: number | null;

  desired: Signals;
  actual: ActualSignals;

  queues: Partial<Record<Direction, QueuedVehicle[]>>;
  /** Highest sequence_no seen per vehicle, for out-of-order protection. */
  vehicleSeq: Record<string, { seq: number; at: number }>;

  manual: { phase: PhaseId; operatorId: string; since: number; expiresAt: number } | null;
  emergency: { vehicleId: string; direction: Direction; phase: PhaseId; since: number } | null;

  controller: {
    status: 'ONLINE' | 'OFFLINE';
    pending: ControllerCommand | null;
    lastAckAt: number | null;
    commandSeq: number;
  };
  degraded: { reason: string; since: number } | null;

  version: number;
  updatedAt: number;
}

// ---- Inputs -------------------------------------------------------------

export interface TelemetryEvent {
  event_id: string;
  junction_id: string;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  timestamp: string;
}

export type OperatorCommand =
  | {
      type: 'MANUAL_GREEN_REQUEST';
      operator_id: string;
      phase?: PhaseId;
      direction?: Direction;
      duration_s?: number;
    }
  | { type: 'RETURN_TO_AUTOMATIC'; operator_id: string };

export interface ControllerReport {
  status: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';
  commandId?: string;
}

export type EngineInput =
  | { kind: 'TELEMETRY'; event: TelemetryEvent }
  | { kind: 'OPERATOR'; command: OperatorCommand }
  | { kind: 'CONTROLLER'; report: ControllerReport }
  | { kind: 'TICK' }
  | { kind: 'RECOVER_AFTER_RESTART' };

// ---- Outputs ------------------------------------------------------------

export interface AuditEntry {
  type: string;
  direction: Direction | null;
  phase: PhaseId | null;
  mode: Mode;
  actor: string;
  details: Record<string, unknown>;
  at: number;
}

export type Effect =
  | { type: 'SEND_TO_CONTROLLER'; command: ControllerCommand }
  | { type: 'AUDIT'; entry: AuditEntry };

export interface Outcome {
  accepted: boolean;
  /** Machine-readable reason, e.g. APPLIED, IGNORED_STALE, EMERGENCY_ACTIVE. */
  code: string;
  message: string;
}

export interface StepResult {
  state: JunctionState;
  effects: Effect[];
  outcome: Outcome;
  /** False when the input changed nothing (used to skip DB writes on idle ticks). */
  changed: boolean;
}
