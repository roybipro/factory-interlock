import { describe, expect, it } from 'vitest';
import type { JunctionView } from '@/lib/api';
import { headline, nextChangeMs } from '@/lib/labels';

const view = (over: Partial<JunctionView>): JunctionView =>
  ({
    junctionId: 'j',
    name: 'J',
    mode: 'AUTOMATIC',
    stage: 'ALL_RED',
    activePhase: null,
    targetPhase: null,
    stageRemainingMs: null,
    degraded: null,
    manual: null,
    emergency: null,
    ...over,
  }) as JunctionView;

// Regression (235a5e8): the hero showed a countdown stuck at "0s" when nothing was scheduled.
describe('nextChangeMs: countdown only when a change is scheduled', () => {
  it('counts down a yellow light', () => {
    expect(nextChangeMs(view({ stage: 'YELLOW', activePhase: 'NS', stageRemainingMs: 2_500 }))).toBe(2_500);
  });
  it('counts down all-red only when a road is about to go green', () => {
    expect(nextChangeMs(view({ stage: 'ALL_RED', targetPhase: 'EW', stageRemainingMs: 1_000 }))).toBe(1_000);
    expect(nextChangeMs(view({ stage: 'ALL_RED', targetPhase: null, stageRemainingMs: 1_000 }))).toBeNull();
  });
  it('never shows 0 or a negative time', () => {
    expect(nextChangeMs(view({ stage: 'YELLOW', activePhase: 'NS', stageRemainingMs: 0 }))).toBeNull();
    expect(nextChangeMs(view({ stage: 'YELLOW', activePhase: 'NS', stageRemainingMs: -40 }))).toBeNull();
  });
  it('does not count down a green light (it may be extended)', () => {
    expect(nextChangeMs(view({ stage: 'GREEN', activePhase: 'NS', stageRemainingMs: 5_000 }))).toBeNull();
  });
  it('resting all-red says no traffic is waiting, without a time', () => {
    expect(headline(view({ stage: 'ALL_RED', stageRemainingMs: 0 })).detail).not.toMatch(/\d+(\.\d+)?\s*s\b/);
  });
});
