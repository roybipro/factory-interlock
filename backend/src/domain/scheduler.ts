import { type JunctionState, type PhaseId, PHASE_DIRECTIONS, type QueuedVehicle } from './types.js';

/**
 * Phase demand score (documented in README "Scheduling"):
 *
 *   score(p) = Σ_v [ priority(v.type) + perWaitSecond × wait_s(v) ]
 *            + perVehicle × |queue(p)|
 *            + (oldest wait in p ≥ starvationMs ? starvationBoost : 0)
 *
 * An empty phase scores 0 (no demand).
 */
export function scorePhase(state: JunctionState, phase: PhaseId, now: number): number {
  const vehicles = vehiclesIn(state, phase);
  if (vehicles.length === 0) return 0;
  const w = state.config.weights;
  let score = w.perVehicle * vehicles.length;
  let oldestWait = 0;
  for (const v of vehicles) {
    const waitMs = Math.max(0, now - v.arrivedAt);
    oldestWait = Math.max(oldestWait, waitMs);
    score += w.priority[v.type] + w.perWaitSecond * (waitMs / 1000);
  }
  if (oldestWait >= state.config.timing.starvationMs) score += w.starvationBoost;
  return Math.round(score * 100) / 100;
}

export function vehiclesIn(state: JunctionState, phase: PhaseId): QueuedVehicle[] {
  return PHASE_DIRECTIONS[phase].flatMap((d) => state.queues[d] ?? []);
}

export function availablePhases(state: JunctionState): PhaseId[] {
  return (['NS', 'EW'] as const).filter((p) =>
    PHASE_DIRECTIONS[p].some((d) => state.config.approaches.includes(d)),
  );
}

/** Highest-scoring phase with demand; ties broken deterministically by phase order. */
export function bestPhase(state: JunctionState, now: number, exclude?: PhaseId | null): PhaseId | null {
  let best: PhaseId | null = null;
  let bestScore = 0;
  for (const p of availablePhases(state)) {
    if (p === exclude) continue;
    const s = scorePhase(state, p, now);
    if (s > bestScore) {
      best = p;
      bestScore = s;
    }
  }
  return best;
}

export type GreenDecision = { switchTo: PhaseId; reason: string } | null;

/** AUTOMATIC mode only: should the current green end, and for which phase? */
export function decideAutomatic(state: JunctionState, now: number): GreenDecision {
  const active = state.activePhase;
  if (state.stage !== 'GREEN' || active === null) return null;
  const challenger = bestPhase(state, now, active);
  if (challenger === null) return null; // nobody else waiting: extend green

  const t = state.config.timing;
  const elapsed = now - state.stageStartedAt;
  if (elapsed < t.minGreenMs) return null;
  if (elapsed >= t.maxGreenMs) return { switchTo: challenger, reason: 'MAX_GREEN_REACHED' };

  const activeScore = scorePhase(state, active, now);
  const challengerScore = scorePhase(state, challenger, now);
  if (activeScore === 0) return { switchTo: challenger, reason: 'ACTIVE_PHASE_EMPTY' };
  if (challengerScore > activeScore + state.config.weights.hysteresis) {
    return { switchTo: challenger, reason: `SCORE ${challengerScore} > ${activeScore}` };
  }
  return null;
}
