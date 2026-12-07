import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JunctionService } from '../src/app/junction-service.js';
import { assertNoConflict } from '../src/domain/signals.js';
import { buildApp } from '../src/http/app.js';

let dir: string;
let svc: JunctionService;
let app: ReturnType<typeof buildApp>;
let n = 0;

const ev = (over: Record<string, unknown> = {}) => ({
  event_id: `evt-${++n}`,
  junction_id: 'junction-a',
  event_type: 'VEHICLE_ARRIVED',
  vehicle_id: `veh-${n}`,
  vehicle_type: 'FORKLIFT',
  direction: 'NORTH',
  sequence_no: 1,
  timestamp: new Date().toISOString(),
  ...over,
});

async function boot() {
  svc = new JunctionService({ dbPath: join(dir, 'test.db'), tickMs: 50 });
  await svc.start();
  app = buildApp(svc);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'interlock-'));
  await boot();
  svc.create({ id: 'junction-a', name: 'Junction A' });
});

afterEach(() => {
  svc.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('telemetry API', () => {
  it('refuses to reuse an event_id on another junction, even when both race', async () => {
    svc.create({ id: 'junction-b', name: 'Junction B' });
    const e = ev();
    const [a, b] = await Promise.all([
      request(app).post('/api/telemetry/events').send(e),
      request(app).post('/api/telemetry/events').send({ ...e, junction_id: 'junction-b' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.error.code).toBe('EVENT_ID_CONFLICT');
    const total = svc.get('junction-a').view().queues.NORTH!.count + svc.get('junction-b').view().queues.NORTH!.count;
    expect(total).toBe(1);
    // A later retry to the other junction is still refused rather than reported as its duplicate.
    const again = await request(app).post('/api/telemetry/events').send({ ...e, junction_id: a.status === 409 ? 'junction-a' : 'junction-b' });
    expect(again.status).toBe(409);
  });

  it('filters history by road without mixing in the opposite road', async () => {
    await request(app).post('/api/telemetry/events').send(ev({ direction: 'SOUTH' }));
    await request(app).post('/api/telemetry/events').send(ev({ direction: 'NORTH' }));
    const res = await request(app).get('/api/junctions/junction-a/history?type=VEHICLE_ARRIVED&direction=NORTH');
    expect(res.body.data.length).toBe(1);
    expect(res.body.data[0].direction).toBe('NORTH');
  });

  it('rejects malformed payloads with 400 and field details', async () => {
    const res = await request(app).post('/api/telemetry/events').send({ ...ev(), vehicle_type: 'BICYCLE', sequence_no: -1 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toEqual(expect.arrayContaining(['vehicle_type', 'sequence_no']));
  });

  it('deduplicates the same event_id even when both copies race', async () => {
    const e = ev();
    const [a, b] = await Promise.all([
      request(app).post('/api/telemetry/events').send(e),
      request(app).post('/api/telemetry/events').send(e),
    ]);
    expect([a.body.duplicate, b.body.duplicate].sort()).toEqual([false, true]);
    expect(svc.get('junction-a').view().queues.NORTH!.count).toBe(1);
  });

  it('answers a retried rejected event with the same status as the original', async () => {
    svc.create({ id: 'tee', name: 'Tee', approaches: ['NORTH', 'SOUTH', 'EAST'] });
    const e = ev({ junction_id: 'tee', direction: 'WEST' });
    const first = await request(app).post('/api/telemetry/events').send(e);
    const retry = await request(app).post('/api/telemetry/events').send(e);
    expect(first.status).toBe(422);
    expect(retry.status).toBe(422);
    expect(retry.body.duplicate).toBe(true);
  });

  it('rejects timing where min green would exceed the default max green', async () => {
    const res = await request(app).post('/api/junctions').send({ id: 'slow', name: 'Slow', timing: { maxGreenMs: 5_000 } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('404s for an unknown junction', async () => {
    const res = await request(app).post('/api/telemetry/events').send(ev({ junction_id: 'nope' }));
    expect(res.status).toBe(404);
  });
});

describe('concurrency', () => {
  it('serializes a burst of mixed concurrent requests without corrupting state', async () => {
    const dirs = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    const reqs = [];
    for (let i = 0; i < 40; i++) {
      reqs.push(request(app).post('/api/telemetry/events').send(ev({ direction: dirs[i % 4], vehicle_type: i % 7 === 0 ? 'TRUCK' : 'FORKLIFT' })));
    }
    reqs.push(request(app).post('/api/telemetry/events').send(ev({ vehicle_type: 'EMERGENCY', direction: 'EAST', vehicle_id: 'amb-1' })));
    reqs.push(request(app).post('/api/junctions/junction-a/commands').send({ type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'NS' }));
    reqs.push(request(app).post('/api/controller/ack').send({ junction_id: 'junction-a', status: 'ACK' }));
    const results = await Promise.all(reqs);
    for (const r of results) expect(r.status).toBeLessThan(500);

    const view = svc.get('junction-a').view();
    const total = Object.values(view.queues).reduce((s, q) => s + q.count, 0);
    expect(total).toBe(41);
    expect(view.mode).toBe('EMERGENCY'); // emergency outranks the racing manual request either way
    assertNoConflict(view.desiredSignals, 'desired');

    // Audit entries were written in strictly non-decreasing state_version order: no interleaving.
    const audit = svc.repo.history('junction-a', { limit: 500 }).reverse();
    for (let i = 1; i < audit.length; i++) expect(audit[i]!.stateVersion).toBeGreaterThanOrEqual(audit[i - 1]!.stateVersion);
  });
});

describe('commands and history', () => {
  it('returns 409 with a reason for a rejected manual override', async () => {
    await request(app).post('/api/junctions/junction-a/commands').send({ type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'NS' }).expect(200);
    const res = await request(app).post('/api/junctions/junction-a/commands').send({ type: 'MANUAL_GREEN_REQUEST', operator_id: 'op2', phase: 'EW' });
    expect(res.status).toBe(409);
    expect(res.body.outcome.code).toBe('MANUAL_HELD_BY_OTHER_OPERATOR');
  });

  it('filters history by type and direction', async () => {
    await request(app).post('/api/telemetry/events').send(ev({ direction: 'EAST' })).expect(200);
    await request(app).post('/api/telemetry/events').send(ev({ direction: 'NORTH' })).expect(200);
    const res = await request(app).get('/api/junctions/junction-a/history?type=VEHICLE_ARRIVED&direction=EAST');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].direction).toBe('EAST');
  });

  it('creates a new junction (T-junction) and rejects duplicates', async () => {
    const res = await request(app).post('/api/junctions').send({ id: 'junction-b', name: 'Junction B', approaches: ['NORTH', 'SOUTH', 'EAST'] });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body.data.queues)).toEqual(['NORTH', 'SOUTH', 'EAST']);
    await request(app).post('/api/junctions').send({ id: 'junction-b', name: 'again' }).expect(409);
  });
});

describe('controller simulation', () => {
  // Regression (235a5e8): a delayed OFFLINE used to flip the simulated PLC immediately,
  // so the PLC and the engine disagreed until the report arrived.
  it('a delayed OFFLINE flips the PLC and the engine together, when it is delivered', async () => {
    const r = await request(app).post('/api/controller/ack').send({ junction_id: 'junction-a', status: 'OFFLINE', delay_ms: 150 });
    expect(r.status).toBe(202);
    expect(svc.controller.getSettings('junction-a').online).toBe(true);
    expect(svc.get('junction-a').view().mode).not.toBe('FAIL_SAFE');
    await new Promise((ok) => setTimeout(ok, 400));
    expect(svc.controller.getSettings('junction-a').online).toBe(false);
    expect(svc.get('junction-a').view().mode).toBe('FAIL_SAFE');
  });
});

describe('id rules', () => {
  // Regression: ids made only of dots were accepted, but URL parsing rewrites them, so the junction was unreachable.
  it('refuses ids that do not start with a letter or digit', async () => {
    for (const bad of ['.', '..', '-x', '_x']) {
      const r = await request(app).post('/api/junctions').send({ id: bad, name: 'Bad' });
      expect(r.status, bad).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
    }
    const ev2 = await request(app).post('/api/telemetry/events').send(ev({ event_id: '..' }));
    expect(ev2.status).toBe(400);
    const good = await request(app).post('/api/junctions').send({ id: 'bay.2', name: 'Bay 2' });
    expect(good.status).toBe(201);
  });
});

describe('persistence', () => {
  it('audit log is append-only at the database level', () => {
    expect(() => svc.repo.db.exec('UPDATE audit_log SET type = \'X\'')).toThrow(/append-only/);
    expect(() => svc.repo.db.exec('DELETE FROM audit_log')).toThrow(/append-only/);
  });

  it('survives a restart: queues, mode and audit persist; recovery re-syncs the controller', async () => {
    await request(app).post('/api/telemetry/events').send(ev({ direction: 'WEST', vehicle_id: 'keep-me' })).expect(200);
    await request(app).post('/api/junctions/junction-a/commands').send({ type: 'MANUAL_GREEN_REQUEST', operator_id: 'op1', phase: 'EW' }).expect(200);
    svc.stop(); // "kill" the process
    await boot();

    const view = svc.get('junction-a').view();
    expect(view.queues.WEST!.vehicles[0]!.vehicleId).toBe('keep-me');
    expect(view.manual?.phase).toBe('EW');
    expect(view.mode).toBe('DEGRADED'); // re-syncing after restart
    const types = svc.repo.history('junction-a', { limit: 500 }).map((r) => r.type);
    expect(types).toContain('RESTART_RECOVERY');
    expect(types).toContain('MANUAL_OVERRIDE_GRANTED');

    // Dedupe ledger survives too.
    const dup = await request(app).post('/api/telemetry/events').send({ ...ev(), event_id: 'evt-fixed' });
    const again = await request(app).post('/api/telemetry/events').send({ ...ev(), event_id: 'evt-fixed' });
    expect(dup.body.duplicate).toBe(false);
    expect(again.body.duplicate).toBe(true);
  });
});
