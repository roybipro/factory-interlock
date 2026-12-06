import { availablePhases, scorePhase } from './scheduler.js';
import type { JunctionState } from './types.js';

/** Read model sent to clients (REST + SSE). Derived values are computed here, never stored. */
export function toView(s: JunctionState, now: number) {
  return {
    junctionId: s.junctionId,
    name: s.name,
    mode: s.mode,
    stage: s.stage,
    activePhase: s.activePhase,
    targetPhase: s.targetPhase,
    stageStartedAt: s.stageStartedAt,
    stageEndsAt: s.stageEndsAt,
    stageRemainingMs: s.stageEndsAt === null ? null : Math.max(0, s.stageEndsAt - now),
    desiredSignals: s.desired,
    actualSignals: s.actual,
    queues: Object.fromEntries(
      s.config.approaches.map((d) => {
        const q = s.queues[d] ?? [];
        return [d, { count: q.length, vehicles: q.map((v) => ({ vehicleId: v.vehicleId, type: v.type, waitMs: now - v.arrivedAt })) }];
      }),
    ),
    scores: Object.fromEntries(availablePhases(s).map((p) => [p, scorePhase(s, p, now)])),
    manual: s.manual,
    emergency: s.emergency,
    controller: {
      status: s.controller.status,
      pendingCommand: s.controller.pending
        ? { commandId: s.controller.pending.commandId, signals: s.controller.pending.signals, ageMs: now - s.controller.pending.issuedAt }
        : null,
      lastAckAt: s.controller.lastAckAt,
    },
    degraded: s.degraded,
    config: s.config,
    version: s.version,
    updatedAt: s.updatedAt,
    serverTime: now,
  };
}

export type JunctionView = ReturnType<typeof toView>;
