import { describe, expect, it } from 'vitest';
import { createJunction, step } from '../src/domain/engine.js';
import { assertNoConflict } from '../src/domain/signals.js';
import type {
  Direction,
  EngineInput,
  JunctionState,
  StepResult,
  TelemetryEvent,
  VehicleType,
} from '../src/domain/types.js';

/** Tiny harness: tracks time, optionally auto-ACKs every controller command. */
class Sim {
  now = 1_000_000;
  state: JunctionState;
  last!: StepResult;
  stageLog: string[] = [];
  private seq = 0;

  constructor(public autoAck = true) {
    const r = createJunction({ id: 'A', name: 'Junction A' }, this.now);
    this.state = r.state;
    this.absorb(r);
  }

  send(input: EngineInput, actor?: string): StepResult {
    const r = step(this.state, input, this.now, actor);
    this.state = r.state;
    this.absorb(r);
    return r;
  }

  private absorb(r: StepResult) {
    this.last = r;
    for (const e of r.effects) {
      if (e.type === 'AUDIT' && e.entry.type === 'SIGNAL_STAGE_CHANGED') {
        const d = e.entry.details;
        this.stageLog.push(`${d.from}->${d.to}${d.to === 'GREEN' ? ':' + e.entry.phase : ''}${d.reason === 'FAIL_SAFE' ? '(failsafe)' : ''}`);
      }
    }
    assertNoConflict(this.state.desired, 'desired');
    assertNoConflict(this.state.actual, 'actual');
    if (this.autoAck && this.state.controller.pending) {
      this.send({ kind: 'CONTROLLER', report: { status: 'ACK', commandId: this.state.controller.pending.commandId } });
    }
  }

  /** Advance the clock in 250 ms ticks, like the real actor does. */
  advance(ms: number) {
    const end = this.now + ms;
    while (this.now < end) {
      this.now = Math.min(end, this.now + 250);
      this.send({ kind: 'TICK' });
    }
  }

  event(type: TelemetryEvent['event_type'], vehicle: string, vehicleType: VehicleType, direction: Direction, seq?: number) {
    return this.send({
      kind: 'TELEMETRY',
      event: {
        event_id: `e${++this.seq}`,
        junction_id: 'A',
        event_type: type,
        vehicle_id: vehicle,
        vehicle_type: vehicleType,
        direction,
        sequence_no: seq ?? (type === 'VEHICLE_ARRIVED' ? 1 : 2),
        timestamp: new Date(this.now).toISOString(),
      },
    });
  }

  arrive(v: string, t: VehicleType, d: Direction, seq?: number) {
    return this.event('VEHICLE_ARRIVED', v, t, d, seq);
  }
  clear(v: string, t: VehicleType, d: Direction, seq?: number) {
    return this.event('VEHICLE_CLEARED', v, t, d, seq);
  }
  count(d: Direction) {
    return this.state.queues[d]?.length ?? 0;
  }
  stages() {
    return this.stageLog.filter((s) => s !== 'ALL_RED->ALL_RED');
  }
}

describe('startup', () => {
  it('starts ALL_RED and rests there without demand', () => {
    const sim = new Sim();
    sim.advance(5_000);
    expect(sim.state.stage).toBe('ALL_RED');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('does not go GREEN until the controller confirms ALL_RED', () => {
    const sim = new Sim(false);
    sim.arrive('t1', 'TRUCK', 'NORTH');
    sim.advance(2_500);
    expect(sim.state.stage).toBe('ALL_RED'); // pending ack blocks green
    sim.send({ kind: 'CONTROLLER', report: { status: 'ACK' } });
    sim.advance(250);
    expect(sim.state.stage).toBe('GREEN');
    expect(sim.state.activePhase).toBe('NS');
  });
});

describe('clearance sequence (invariant 2)', () => {
  it('always goes GREEN -> YELLOW(5s) -> ALL_RED(2s) -> GREEN', () => {
    const sim = new Sim();
    sim.arrive('t1', 'TRUCK', 'NORTH');
    sim.advance(2_000);
    expect(sim.state.stage).toBe('GREEN');
    sim.advance(9_000); // past min green
    sim.arrive('f1', 'FORKLIFT', 'EAST');
    sim.arrive('f2', 'FORKLIFT', 'WEST');
    sim.clear('t1', 'TRUCK', 'NORTH'); // active phase now empty -> clearance starts at once
    expect(sim.state.stage).toBe('YELLOW');
    const yellowAt = sim.now;
    sim.advance(4_750);
    expect(sim.state.stage).toBe('YELLOW');
    sim.advance(250);
    expect(sim.state.stage).toBe('ALL_RED');
    expect(sim.now - yellowAt).toBe(5_000);
    sim.advance(1_750);
    expect(sim.state.stage).toBe('ALL_RED');
    sim.advance(250);
    expect(sim.state.stage).toBe('GREEN');
    expect(sim.state.activePhase).toBe('EW');
    expect(sim.stages()).toEqual(['ALL_RED->GREEN:NS', 'GREEN->YELLOW', 'YELLOW->ALL_RED', 'ALL_RED->GREEN:EW']);
  });
});

describe('telemetry ingestion', () => {
  it('ignores out-of-order events per vehicle and never goes negative', () => {
    const sim = new Sim();
    // CLEARED (seq 2) arrives before ARRIVED (seq 1)
    expect(sim.clear('v1', 'FORKLIFT', 'NORTH', 2).outcome.code).toBe('IGNORED_NOT_QUEUED');
    expect(sim.arrive('v1', 'FORKLIFT', 'NORTH', 1).outcome.code).toBe('IGNORED_STALE_SEQUENCE');
    expect(sim.count('NORTH')).toBe(0);
    // repeated clears for unknown vehicles are no-ops
    sim.clear('ghost', 'TRUCK', 'NORTH', 5);
    sim.clear('ghost', 'TRUCK', 'NORTH', 6);
    expect(sim.count('NORTH')).toBe(0);
  });

  it('ignores a second arrival for an already-queued vehicle', () => {
    const sim = new Sim();
    sim.arrive('v1', 'TRUCK', 'EAST', 1);
    expect(sim.arrive('v1', 'TRUCK', 'EAST', 2).outcome.code).toBe('IGNORED_ALREADY_QUEUED');
    expect(sim.count('EAST')).toBe(1);
  });

  it('rejects events for approaches the junction does not have', () => {
    const r = createJunction({ id: 'T', name: 'T-junction', approaches: ['NORTH', 'SOUTH', 'EAST'] }, 0);
    const out = step(
      r.state,
      {
        kind: 'TELEMETRY',
        event: { event_id: 'x', junction_id: 'T', event_type: 'VEHICLE_ARRIVED', vehicle_id: 'v', vehicle_type: 'TRUCK', direction: 'WEST', sequence_no: 1, timestamp: '' },
      },
      0,
    );
    expect(out.outcome).toMatchObject({ accepted: false, code: 'UNKNOWN_APPROACH' });
  });
});

describe('scheduling', () => {
  it('a truck queue outranks a single employee vehicle, after min green', () => {
    const sim = new Sim();
    sim.arrive('e1', 'EMPLOYEE_VEHICLE', 'NORTH');
    sim.advance(2_000);
    expect(sim.state.activePhase).toBe('NS');
    sim.arrive('t1', 'TRUCK', 'EAST');
    sim.arrive('t2', 'TRUCK', 'WEST');
    sim.advance(7_000);
    expect(sim.state.stage).toBe('GREEN'); // min green (8s) respected
    sim.advance(1_250);
    expect(sim.state.stage).toBe('YELLOW');
    expect(sim.state.targetPhase).toBe('EW');
  });

  it('max green forces a switch even when the active phase keeps scoring higher', () => {
    const sim = new Sim();
    for (let i = 0; i < 6; i++) sim.arrive(`t${i}`, 'TRUCK', 'NORTH');
    sim.advance(2_000);
    sim.arrive('e1', 'EMPLOYEE_VEHICLE', 'EAST');
    sim.advance(44_000);
    expect(sim.state.stage).toBe('GREEN');
    sim.advance(1_250);
    expect(sim.state.stage).toBe('YELLOW');
  });
});

describe('emergency preemption', () => {
  it('pre-empts immediately (ignoring min green) but keeps the clearance sequence', () => {
    const sim = new Sim();
    sim.arrive('t1', 'TRUCK', 'EAST');
    sim.advance(2_000);
    expect(sim.state.activePhase).toBe('EW');
    sim.arrive('amb', 'EMERGENCY', 'NORTH');
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.state.stage).toBe('YELLOW');
    sim.advance(7_000);
    expect(sim.state.stage).toBe('GREEN');
    expect(sim.state.activePhase).toBe('NS');
    sim.advance(60_000); // emergency holds green
    expect(sim.state.activePhase).toBe('NS');
    sim.clear('amb', 'EMERGENCY', 'NORTH');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('suspends manual override and resumes it after the emergency', () => {
    const sim = new Sim();
    sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'EW' } });
    sim.advance(2_000);
    expect(sim.state.activePhase).toBe('EW');
    sim.arrive('amb', 'EMERGENCY', 'SOUTH');
    expect(sim.state.mode).toBe('EMERGENCY');
    // operator cannot fight the emergency
    const r = sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'EW' } });
    expect(r.outcome.code).toBe('EMERGENCY_ACTIVE');
    sim.advance(8_000);
    expect(sim.state.activePhase).toBe('NS');
    sim.clear('amb', 'EMERGENCY', 'SOUTH');
    expect(sim.state.mode).toBe('MANUAL');
    sim.advance(8_000);
    expect(sim.state.activePhase).toBe('EW');
  });

  it('serves a second emergency after the first clears', () => {
    const sim = new Sim();
    sim.arrive('a1', 'EMERGENCY', 'NORTH');
    sim.arrive('a2', 'EMERGENCY', 'EAST');
    sim.advance(3_000);
    expect(sim.state.activePhase).toBe('NS');
    sim.clear('a1', 'EMERGENCY', 'NORTH');
    expect(sim.state.emergency?.vehicleId).toBe('a2');
    sim.advance(8_000);
    expect(sim.state.activePhase).toBe('EW');
  });
});

describe('resting in all-red', () => {
  it('drops a stale target phase when its demand disappears during clearance', () => {
    const sim = new Sim();
    sim.arrive('f1', 'FORKLIFT', 'NORTH');
    sim.advance(12_000); // NS green
    sim.arrive('t1', 'TRUCK', 'EAST');
    sim.clear('f1', 'FORKLIFT', 'NORTH'); // NS empty -> clearance towards EW
    sim.advance(5_500); // into ALL_RED with target EW
    sim.clear('t1', 'TRUCK', 'EAST'); // EW demand gone before it turned green
    sim.advance(3_000);
    expect(sim.state.stage).toBe('ALL_RED');
    expect(sim.state.targetPhase).toBeNull();
  });
});

describe('manual override policy', () => {
  it('rejects a conflicting request from another operator, allows the holder to change it', () => {
    const sim = new Sim();
    sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'NS' } });
    const r = sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op2', phase: 'EW' } });
    expect(r.outcome.code).toBe('MANUAL_HELD_BY_OTHER_OPERATOR');
    // Asking for the SAME phase must not let another operator take over or extend the hold.
    const before = sim.state.manual;
    const same = sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op2', phase: 'NS' } });
    expect(same.outcome.code).toBe('MANUAL_HELD_BY_OTHER_OPERATOR');
    expect(sim.state.manual).toEqual(before);
    const r2 = sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'EW' } });
    expect(r2.outcome.accepted).toBe(true);
    expect(sim.state.manual?.phase).toBe('EW');
  });

  it('expires back to AUTOMATIC', () => {
    const sim = new Sim();
    sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'NS', duration_s: 30 } });
    sim.advance(29_000);
    expect(sim.state.mode).toBe('MANUAL');
    sim.advance(1_250);
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.state.manual).toBeNull();
  });

  it('RETURN_TO_AUTOMATIC is allowed from any operator', () => {
    const sim = new Sim();
    sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'NS' } });
    sim.send({ kind: 'OPERATOR', command: { type: 'RETURN_TO_AUTOMATIC', operator_id: 'op2' } });
    expect(sim.state.mode).toBe('AUTOMATIC');
  });
});

describe('controller faults (invariant 4)', () => {
  it('ACK timeout -> DEGRADED -> clearance to ALL_RED -> recovers', () => {
    const sim = new Sim();
    sim.arrive('t1', 'TRUCK', 'NORTH');
    sim.advance(2_000);
    expect(sim.state.stage).toBe('GREEN');
    sim.autoAck = false;
    sim.arrive('t2', 'TRUCK', 'EAST');
    sim.arrive('t3', 'TRUCK', 'EAST');
    sim.clear('t1', 'TRUCK', 'NORTH');
    sim.advance(12_000); // min green passes, YELLOW sent, never acked within 3s
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.degraded?.reason).toBe('ACK_TIMEOUT');
    sim.autoAck = true;
    sim.send({ kind: 'TICK' });
    sim.advance(12_000);
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.state.activePhase).toBe('EW');
  });

  it('NACK -> DEGRADED, manual requests refused', () => {
    const sim = new Sim(false);
    sim.send({ kind: 'CONTROLLER', report: { status: 'NACK' } });
    expect(sim.state.mode).toBe('DEGRADED');
    const r = sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op', phase: 'NS' } });
    expect(r.outcome.code).toBe('CONTROLLER_UNHEALTHY');
  });

  it('OFFLINE -> FAIL_SAFE all red; ONLINE -> re-sync -> serves the deferred emergency', () => {
    const sim = new Sim();
    sim.arrive('t1', 'TRUCK', 'NORTH');
    sim.advance(2_000);
    sim.send({ kind: 'CONTROLLER', report: { status: 'OFFLINE' } });
    expect(sim.state.mode).toBe('FAIL_SAFE');
    expect(Object.values(sim.state.desired).every((s) => s === 'RED')).toBe(true);
    sim.arrive('amb', 'EMERGENCY', 'EAST'); // deferred, not served while offline
    sim.advance(5_000);
    expect(sim.state.stage).toBe('ALL_RED');
    sim.send({ kind: 'CONTROLLER', report: { status: 'ONLINE' } });
    sim.advance(6_000);
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.state.activePhase).toBe('EW');
  });

  it('ignores a late ACK for a superseded command', () => {
    const sim = new Sim(false);
    const first = sim.state.controller.pending!.commandId;
    sim.send({ kind: 'CONTROLLER', report: { status: 'ACK', commandId: first } });
    sim.send({ kind: 'CONTROLLER', report: { status: 'ACK', commandId: first } });
    expect(sim.last.outcome.code).toBe('IGNORED_STALE');
  });
});

describe('crash recovery', () => {
  it('a junction killed mid-GREEN restarts via YELLOW -> ALL_RED and resumes its mode', () => {
    const sim = new Sim();
    sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: 'op', phase: 'NS' } });
    sim.advance(3_000);
    expect(sim.state.stage).toBe('GREEN');
    sim.state = JSON.parse(JSON.stringify(sim.state)) as JunctionState; // what the DB had
    sim.send({ kind: 'RECOVER_AFTER_RESTART' });
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.stage).toBe('YELLOW');
    sim.advance(12_000);
    expect(sim.state.mode).toBe('MANUAL');
    expect(sim.state.activePhase).toBe('NS');
  });
});

describe('emergency time limit', () => {
  // Regression: an ambulance whose "cleared" message was lost held the junction in EMERGENCY forever.
  it('ends pre-emption after emergencyMaxMs and drops the vehicle from its queue', () => {
    const sim = new Sim();
    sim.arrive('amb', 'EMERGENCY', 'NORTH');
    sim.advance(119_000);
    expect(sim.state.mode).toBe('EMERGENCY');
    sim.advance(1_250);
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.state.emergency).toBeNull();
    expect(sim.count('NORTH')).toBe(0);
    // The late "cleared" message is now a harmless no-op.
    expect(sim.clear('amb', 'EMERGENCY', 'NORTH').outcome.code).toBe('IGNORED_NOT_QUEUED');
  });

  it('serves the next waiting ambulance after a timeout', () => {
    const sim = new Sim();
    sim.arrive('a1', 'EMERGENCY', 'NORTH');
    sim.advance(1_000);
    sim.arrive('a2', 'EMERGENCY', 'EAST');
    sim.advance(120_000);
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.state.emergency?.vehicleId).toBe('a2');
  });

  it('restarts the limit after a safety hold interrupted the pre-emption', () => {
    const sim = new Sim();
    sim.arrive('amb', 'EMERGENCY', 'NORTH');
    sim.advance(100_000);
    sim.send({ kind: 'CONTROLLER', report: { status: 'OFFLINE' } });
    sim.advance(5_000);
    sim.send({ kind: 'CONTROLLER', report: { status: 'ONLINE' } });
    sim.advance(5_000);
    expect(sim.state.mode).toBe('EMERGENCY');
    sim.advance(60_000); // 170 s since arrival, but only ~60 s since the hold ended
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.count('NORTH')).toBe(1);
  });

  it('applies the default limit to junctions saved before the setting existed', () => {
    const sim = new Sim();
    delete (sim.state.config.timing as Partial<typeof sim.state.config.timing>).emergencyMaxMs;
    sim.arrive('amb', 'EMERGENCY', 'NORTH');
    sim.advance(121_000);
    expect(sim.state.mode).toBe('AUTOMATIC');
  });
});

describe('out-of-order memory', () => {
  it('forgets departed vehicles after a while but keeps queued ones', () => {
    const sim = new Sim();
    sim.arrive('gone', 'TRUCK', 'NORTH');
    sim.clear('gone', 'TRUCK', 'NORTH');
    sim.arrive('waiting', 'TRUCK', 'EAST');
    sim.now += 11 * 60_000;
    sim.arrive('fresh', 'FORKLIFT', 'SOUTH');
    expect(Object.keys(sim.state.vehicleSeq).sort()).toEqual(['fresh', 'waiting']);
  });
});

describe('fuzz: invariants hold under random input', () => {
  it('never produces conflicting greens or illegal transitions', () => {
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const dirs: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    const types: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
    const sim = new Sim();
    let vehicles = 0;
    for (let i = 0; i < 3_000; i++) {
      sim.autoAck = rand() > 0.05;
      const r = rand();
      if (r < 0.3) sim.arrive(`v${vehicles++}`, pick(types), pick(dirs), Math.floor(rand() * 3));
      else if (r < 0.5) sim.clear(`v${Math.floor(rand() * vehicles)}`, pick(types), pick(dirs), Math.floor(rand() * 4));
      else if (r < 0.55) sim.send({ kind: 'OPERATOR', command: { type: 'MANUAL_GREEN_REQUEST', operator_id: pick(['a', 'b']), phase: pick(['NS', 'EW'] as const) } });
      else if (r < 0.58) sim.send({ kind: 'OPERATOR', command: { type: 'RETURN_TO_AUTOMATIC', operator_id: 'a' } });
      else if (r < 0.6) sim.send({ kind: 'CONTROLLER', report: { status: pick(['NACK', 'OFFLINE', 'ONLINE'] as const) } });
      else if (r < 0.61) sim.send({ kind: 'RECOVER_AFTER_RESTART' });
      else sim.advance(Math.floor(rand() * 3_000));
    }
    // Every recorded transition is legal; the only shortcut to ALL_RED is the FAIL_SAFE one.
    const legal = /^(ALL_RED->GREEN:(NS|EW)|GREEN->YELLOW|YELLOW->ALL_RED|ALL_RED->ALL_RED.*|(GREEN|YELLOW)->ALL_RED\(failsafe\))$/;
    for (const t of sim.stageLog) expect(t).toMatch(legal);
    expect(sim.stageLog.filter((t) => t.includes('GREEN:')).length).toBeGreaterThan(10);
  }, 30_000); // long-running by design: thousands of random steps
});
