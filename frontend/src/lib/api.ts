// Typed client for the Interlock REST API.

/** Backend base URL; override with NEXT_PUBLIC_API_URL (inlined at build time). */
export const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api').replace(/\/$/, '');

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];
export type PhaseId = 'NS' | 'EW';
export type Signal = 'GREEN' | 'YELLOW' | 'RED';
export type ActualSignal = Signal | 'UNKNOWN';
export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];
export const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'] as const;
export type Mode = (typeof MODES)[number];

export interface JunctionView {
  junctionId: string;
  name: string;
  mode: Mode;
  stage: 'GREEN' | 'YELLOW' | 'ALL_RED';
  activePhase: PhaseId | null;
  targetPhase: PhaseId | null;
  stageStartedAt: number;
  stageEndsAt: number | null;
  stageRemainingMs: number | null;
  desiredSignals: Partial<Record<Direction, Signal>>;
  actualSignals: Partial<Record<Direction, ActualSignal>>;
  queues: Partial<Record<Direction, { count: number; vehicles: { vehicleId: string; type: VehicleType; waitMs: number }[] }>>;
  scores: Partial<Record<PhaseId, number>>;
  manual: { phase: PhaseId; operatorId: string; since: number; expiresAt: number } | null;
  emergency: { vehicleId: string; direction: Direction; phase: PhaseId; since: number } | null;
  controller: {
    status: 'ONLINE' | 'OFFLINE';
    pendingCommand: { commandId: string; signals: Partial<Record<Direction, Signal>>; ageMs: number } | null;
    lastAckAt: number | null;
  };
  controllerSim: { online: boolean; autoAck: boolean; ackDelayMs: number; lastCommandId: string | null };
  degraded: { reason: string; since: number } | null;
  config: { approaches: Direction[]; timing: Record<string, number> };
  version: number;
  updatedAt: number;
  serverTime: number;
}

export interface Outcome {
  accepted: boolean;
  code: string;
  message: string;
}

export interface AuditRow {
  id: number;
  at: number;
  type: string;
  direction: Direction | null;
  phase: PhaseId | null;
  mode: Mode;
  actor: string;
  details: Record<string, unknown>;
  stateVersion: number;
}

/** Normalised result of any call: never throws for HTTP errors, only for network failure. */
export interface ApiResult<T = unknown> {
  status: number;
  ok: boolean;
  body: T & { ok?: boolean; outcome?: Outcome; duplicate?: boolean; error?: { code: string; message: string; details?: unknown } };
}

export class NetworkError extends Error {
  constructor() {
    super('Backend unreachable');
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new NetworkError();
  }
  if (res.status >= 502 && res.status <= 504) throw new NetworkError(); // gateway in front of a down backend
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body: json };
}

/** Short human summary of an API response, for toasts and the stress-test table. */
export function describe(r: ApiResult): string {
  if (r.body.duplicate) return `DUPLICATE (${r.body.outcome?.code})`;
  if (r.body.outcome) return r.body.outcome.code;
  if (r.body.error) return `${r.body.error.code}: ${r.body.error.message}`;
  return r.ok ? 'OK' : `HTTP ${r.status}`;
}

let counter = 0;
export const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(++counter).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export interface TelemetryInput {
  event_id?: string;
  junction_id: string;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
}

export const api = {
  health: () => call<{ data: unknown }>('GET', '/health'),
  listJunctions: () => call<{ data: JunctionView[] }>('GET', '/junctions'),
  createJunction: (body: { id: string; name: string; approaches: Direction[] }) => call<{ data: JunctionView }>('POST', '/junctions', body),
  telemetry: (e: TelemetryInput) =>
    call('POST', '/telemetry/events', { event_id: e.event_id ?? newId('evt'), timestamp: new Date().toISOString(), ...e }),
  command: (junctionId: string, body: Record<string, unknown>) => call<{ data: JunctionView }>('POST', `/junctions/${junctionId}/commands`, body),
  controller: (body: { junction_id: string; status: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE'; delay_ms?: number }) => call('POST', '/controller/ack', body),
  controllerConfig: (body: { junction_id: string; auto_ack?: boolean; ack_delay_ms?: number }) => call('POST', '/controller/config', body),
  history: (junctionId: string, params: Record<string, string | undefined>) => {
    const q = new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => !!e[1]));
    return call<{ data: AuditRow[]; nextBeforeId: number | null }>('GET', `/junctions/${junctionId}/history?${q}`);
  },
};
