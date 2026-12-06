import {
  type ActualSignals,
  type Direction,
  type PhaseId,
  type Signals,
  type Stage,
  phaseOf,
} from './types.js';

export class InvariantViolation extends Error {
  constructor(message: string) {
    super(`SAFETY INVARIANT VIOLATED: ${message}`);
    this.name = 'InvariantViolation';
  }
}

/** The only way the engine produces signal states: from (stage, phase). Clients never write signals. */
export function signalsFor(stage: Stage, phase: PhaseId | null, approaches: Direction[]): Signals {
  const out: Signals = {};
  for (const d of approaches) {
    if (stage === 'ALL_RED' || phase === null || phaseOf(d) !== phase) out[d] = 'RED';
    else out[d] = stage === 'GREEN' ? 'GREEN' : 'YELLOW';
  }
  return out;
}

/**
 * Invariant 1: no conflicting movements. Every non-RED direction must belong to the same phase,
 * so NS and EW can never be GREEN (or GREEN+YELLOW) at the same time.
 */
export function assertNoConflict(signals: Signals | ActualSignals, label: string): void {
  const moving = new Set<PhaseId>();
  for (const [dir, sig] of Object.entries(signals)) {
    if (sig === 'GREEN' || sig === 'YELLOW') moving.add(phaseOf(dir as Direction));
  }
  if (moving.size > 1) {
    throw new InvariantViolation(`${label} has conflicting movements: ${JSON.stringify(signals)}`);
  }
}

export function allRed(signals: Signals | ActualSignals, approaches: Direction[]): boolean {
  return approaches.every((d) => signals[d] === 'RED');
}

export function signalsEqual(a: Signals | ActualSignals, b: Signals | ActualSignals, approaches: Direction[]): boolean {
  return approaches.every((d) => a[d] === b[d]);
}

/**
 * Invariant 2: mandatory clearance sequence GREEN -> YELLOW -> ALL_RED -> GREEN.
 * The single exception is the FAIL_SAFE jump to ALL_RED (controller lost; see README).
 */
const ALLOWED: Record<Stage, Stage[]> = {
  GREEN: ['YELLOW'],
  YELLOW: ['ALL_RED'],
  ALL_RED: ['GREEN', 'ALL_RED'],
};

export function assertTransition(from: Stage, to: Stage, failSafe: boolean): void {
  if (failSafe && to === 'ALL_RED') return;
  if (!ALLOWED[from].includes(to)) {
    throw new InvariantViolation(`illegal stage transition ${from} -> ${to}`);
  }
}
