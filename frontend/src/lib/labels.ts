// Plain-language wording shared by every component. The UI never shows raw enum codes
// to the user except inside the optional "technical details" areas.
import type { ApiResult, Direction, JunctionView, Mode, PhaseId, VehicleType } from './api';

export const DIRECTION_LABEL: Record<Direction, string> = { NORTH: 'North', SOUTH: 'South', EAST: 'East', WEST: 'West' };

export const PHASE_LABEL: Record<PhaseId, string> = { NS: 'North–South', EW: 'East–West' };

export const VEHICLE: Record<VehicleType, { label: string; icon: string; color: string }> = {
  EMERGENCY: { label: 'Ambulance', icon: '🚑', color: '#e11d48' },
  TRUCK: { label: 'Truck', icon: '🚚', color: '#2563eb' },
  FORKLIFT: { label: 'Forklift', icon: '🚜', color: '#ea580c' },
  EMPLOYEE_VEHICLE: { label: 'Staff car', icon: '🚗', color: '#16a34a' },
};

export type Tone = 'good' | 'info' | 'warn' | 'danger' | 'neutral';

export const MODE_INFO: Record<Mode, { label: string; icon: string; tone: Tone }> = {
  AUTOMATIC: { label: 'Automatic', icon: '✅', tone: 'good' },
  MANUAL: { label: 'Operator control', icon: '👷', tone: 'info' },
  EMERGENCY: { label: 'Emergency', icon: '🚑', tone: 'danger' },
  DEGRADED: { label: 'Safety hold', icon: '⚠️', tone: 'warn' },
  FAIL_SAFE: { label: 'Controller offline', icon: '⛔', tone: 'danger' },
};

export const STAGE_LABEL = { GREEN: 'Go', YELLOW: 'Slow down', ALL_RED: 'All stop' } as const;

export const DEGRADED_REASON: Record<string, string> = {
  ACK_TIMEOUT: 'The light controller did not confirm the last change in time',
  CONTROLLER_NACK: 'The light controller rejected the last change',
  STATE_DIVERGENCE: 'The lights on the floor do not match what we asked for',
  CONTROLLER_OFFLINE: 'The light controller is not responding',
  RESTART_RECOVERY: 'The system restarted and is re-checking the lights',
  CONTROLLER_RECONNECTED: 'The light controller just came back and is being re-checked',
};

export const reasonText = (reason: string) => DEGRADED_REASON[reason] ?? reason.replaceAll('_', ' ').toLowerCase();

/** Friendly sentence for a result/error code returned by the API. */
export const OUTCOME_TEXT: Record<string, string> = {
  APPLIED: 'Done',
  CREATED: 'Created',
  RECOVERED: 'Recovered',
  ALREADY_AUTOMATIC: 'Already running automatically',
  ALREADY_OFFLINE: 'Controller is already offline',
  ALREADY_ONLINE: 'Controller is already online',
  IGNORED_ALREADY_QUEUED: 'That vehicle is already waiting',
  IGNORED_NOT_QUEUED: 'That vehicle was not waiting, so nothing changed',
  IGNORED_STALE_SEQUENCE: 'Out-of-order message ignored',
  IGNORED_STALE: 'Old controller message ignored',
  IGNORED_CONTROLLER_OFFLINE: 'Ignored: the controller is offline',
  EMERGENCY_ACTIVE: 'Not allowed while an emergency vehicle is passing',
  MANUAL_HELD_BY_OTHER_OPERATOR: 'Another operator is already in control',
  UNSAFE_MODE_CLEARANCE: 'Not allowed while the lights are in a safety hold',
  CONTROLLER_UNHEALTHY: 'Not allowed: the light controller is not healthy',
  FAIL_SAFE: 'Not allowed: the controller is offline',
  UNKNOWN_APPROACH: 'This junction has no road in that direction',
  UNKNOWN_PHASE: 'This junction has no such road pair',
  VALIDATION_FAILED: 'Some of the information is not valid',
  NOT_FOUND: 'Not found',
  CONFLICT: 'Already exists or changed by someone else — try again',
  SAFETY_INVARIANT_BLOCKED: 'Blocked by a safety rule',
};

export const outcomeText = (code: string) => OUTCOME_TEXT[code] ?? code.replaceAll('_', ' ').toLowerCase();

/** Human summary of any API response, plus whether it should be shown as success. */
export function friendly(r: ApiResult): { ok: boolean; text: string } {
  if (r.body.duplicate) return { ok: true, text: 'Already received — duplicate ignored' };
  if (r.body.outcome) return { ok: r.body.outcome.accepted !== false, text: outcomeText(r.body.outcome.code) };
  if (r.body.error) return { ok: false, text: outcomeText(r.body.error.code) };
  return { ok: r.ok, text: r.ok ? 'Done' : `Request failed (HTTP ${r.status})` };
}

export const seconds = (ms: number) => `${Math.max(0, Math.ceil(ms / 1000))}s`;

/**
 * Time until the lights actually change, or null when nothing is scheduled.
 * The engine rests in ALL_RED past its timer when there is no demand, so a raw
 * stageRemainingMs of 0 there must not be shown as a countdown.
 */
export function nextChangeMs(v: JunctionView): number | null {
  const ms = v.stageRemainingMs;
  if (ms === null || ms <= 0) return null;
  if (v.stage === 'YELLOW') return ms;
  if (v.stage === 'ALL_RED' && v.targetPhase) return ms;
  return null;
}

/** One-line headline + explanation of what the junction is doing right now. */
export function headline(v: JunctionView): { icon: string; tone: Tone; title: string; detail: string } {
  const m = MODE_INFO[v.mode];
  const next = nextChangeMs(v);
  const left = next !== null ? ` in ${seconds(next)}` : '';
  const stageLine =
    v.stage === 'GREEN' && v.activePhase
      ? `${PHASE_LABEL[v.activePhase]} traffic has a green light.`
      : v.stage === 'YELLOW' && v.activePhase
        ? `${PHASE_LABEL[v.activePhase]} lights turn red${left}.`
        : v.targetPhase
          ? `All lights are red. ${PHASE_LABEL[v.targetPhase]} goes green${left || ' next'}.`
          : 'All lights are red. No traffic is waiting.';
  switch (v.mode) {
    case 'FAIL_SAFE':
      return { ...m, title: 'Controller offline — every light is red', detail: 'The box that switches the lights is not responding. All roads are held at red for safety until it comes back.' };
    case 'DEGRADED':
      return { ...m, title: 'Safety hold — every light is red', detail: `${v.degraded ? reasonText(v.degraded.reason) : 'Checking the controller'}. Traffic resumes once it is confirmed safe.` };
    case 'EMERGENCY':
      return {
        ...m,
        title: 'Emergency vehicle coming through',
        detail: v.emergency ? `Clearing the way for the ambulance from the ${DIRECTION_LABEL[v.emergency.direction]}. ${stageLine}` : stageLine,
      };
    case 'MANUAL':
      return {
        ...m,
        title: v.manual ? `${v.manual.operatorId} is controlling the lights` : 'Operator control',
        detail: v.manual ? `${stageLine} Returns to automatic in ${seconds(v.manual.expiresAt - v.serverTime)}.` : stageLine,
      };
    default:
      return { ...m, title: 'Running automatically', detail: stageLine };
  }
}

/**
 * The order vehicles leave a road: ambulances first (they have right of way), everyone else in
 * arrival order. Used for the picture, the road list, "Let one through" and auto-drive alike.
 */
export function driveOrder<T extends { type: VehicleType }>(vehicles: readonly T[]): T[] {
  return [...vehicles.filter((v) => v.type === 'EMERGENCY'), ...vehicles.filter((v) => v.type !== 'EMERGENCY')];
}
