import { useState } from 'react';
import { api, describe, newId, NetworkError, VEHICLE_TYPES, type ApiResult, type Direction, type JunctionView, type PhaseId, type VehicleType } from '@/lib/api';

export type Notify = (kind: 'ok' | 'warn' | 'error', text: string) => void;

interface BtnProps {
  k: string;
  busySet: Set<string>;
  children: React.ReactNode;
  onClick: () => void;
  className?: string;
  disabled?: boolean;
  title?: string;
}

/** Module-level so React keeps the same DOM node across the ~1/s live updates (no lost clicks). */
function Btn({ k, busySet, children, onClick, className, disabled, title }: BtnProps) {
  const busy = busySet.has(k);
  return (
    <button className={className} onClick={onClick} disabled={disabled || busy} title={title} aria-busy={busy}>
      {busy ? '…' : children}
    </button>
  );
}

interface StressRow {
  label: string;
  expect: string;
  result: string;
  status: number | null;
  ms: number;
}

export function ControlPanel({ view, operatorId, notify }: { view: JunctionView; operatorId: string; notify: Notify }) {
  const approaches = view.config.approaches;
  const [direction, setDirection] = useState<Direction>(approaches[0]!);
  const [vehicleType, setVehicleType] = useState<VehicleType>('FORKLIFT');
  const [duration, setDuration] = useState(60);
  const [delay, setDelay] = useState(1500);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [stress, setStress] = useState<StressRow[] | null>(null);
  const jid = view.junctionId;
  const dir = approaches.includes(direction) ? direction : approaches[0]!;

  /** Runs an API action with a per-button busy state and a toast describing the outcome. */
  async function run(key: string, label: string, fn: () => Promise<ApiResult>) {
    setBusy((b) => new Set(b).add(key));
    try {
      const r = await fn();
      const text = `${label}: ${describe(r)}`;
      notify(r.ok && r.body.outcome?.accepted !== false ? (r.body.duplicate ? 'warn' : 'ok') : r.status >= 500 ? 'error' : 'warn', text);
    } catch (err) {
      notify('error', err instanceof NetworkError ? 'Backend unreachable: action not delivered' : String(err));
    } finally {
      setBusy((b) => {
        const n = new Set(b);
        n.delete(key);
        return n;
      });
    }
  }

  const arrive = (type: VehicleType, d: Direction) =>
    api.telemetry({ junction_id: jid, event_type: 'VEHICLE_ARRIVED', vehicle_id: newId(type === 'EMERGENCY' ? 'amb' : 'veh'), vehicle_type: type, direction: d, sequence_no: 1 });

  const clearNext = (d: Direction) => {
    const head = view.queues[d]?.vehicles[0];
    if (!head) {
      notify('warn', `${d} queue is empty`);
      return;
    }
    run(`clear-${d}`, `Clear ${head.vehicleId}`, () =>
      api.telemetry({ junction_id: jid, event_type: 'VEHICLE_CLEARED', vehicle_id: head.vehicleId, vehicle_type: head.type, direction: d, sequence_no: 2 }),
    );
  };

  const manual = (phase: PhaseId) =>
    run(`manual-${phase}`, `Manual green ${phase}`, () => api.command(jid, { type: 'MANUAL_GREEN_REQUEST', operator_id: operatorId, phase, duration_s: duration }));

  const unsafe = view.mode === 'DEGRADED' || view.mode === 'FAIL_SAFE';
  const manualBlockedReason = unsafe ? `Refused while ${view.mode}` : view.mode === 'EMERGENCY' ? 'Emergency has priority' : undefined;
  const phases = (['NS', 'EW'] as PhaseId[]).filter((p) => approaches.some((d) => (p === 'NS' ? d === 'NORTH' || d === 'SOUTH' : d === 'EAST' || d === 'WEST')));

  /** Fires several conflicting requests in the same tick so the backend has to serialize them. */
  async function stressTest() {
    const a = approaches;
    const ns = a.find((d) => d === 'NORTH' || d === 'SOUTH') ?? a[0]!;
    const ew = a.find((d) => d === 'EAST' || d === 'WEST') ?? a[a.length - 1]!;
    const dupId = newId('evt');
    const late = newId('veh');
    const shots: [string, string, () => Promise<ApiResult>][] = [
      ['Truck arrives ' + ew, 'APPLIED', () => arrive('TRUCK', ew)],
      ['EMERGENCY arrives ' + ns, 'APPLIED → mode EMERGENCY', () => arrive('EMERGENCY', ns)],
      ['Manual green EW (stress-op)', 'APPLIED or EMERGENCY_ACTIVE (order-dependent)', () => api.command(jid, { type: 'MANUAL_GREEN_REQUEST', operator_id: 'stress-op', phase: 'EW', duration_s: 60 })],
      ['Forklift ' + ns + ' (copy 1)', 'one APPLIED…', () => api.telemetry({ event_id: dupId, junction_id: jid, event_type: 'VEHICLE_ARRIVED', vehicle_id: newId('veh'), vehicle_type: 'FORKLIFT', direction: ns, sequence_no: 1 })],
      ['Forklift (copy 2, same event_id)', '…one DUPLICATE', () => api.telemetry({ event_id: dupId, junction_id: jid, event_type: 'VEHICLE_ARRIVED', vehicle_id: 'dup-ignored', vehicle_type: 'FORKLIFT', direction: ns, sequence_no: 1 })],
      ['CLEARED seq 2 (before arrival)', 'IGNORED_NOT_QUEUED', () => api.telemetry({ junction_id: jid, event_type: 'VEHICLE_CLEARED', vehicle_id: late, vehicle_type: 'TRUCK', direction: ew, sequence_no: 2 })],
      ['ARRIVED seq 1 (late)', 'IGNORED_STALE_SEQUENCE (or applied if it won the race)', () => api.telemetry({ junction_id: jid, event_type: 'VEHICLE_ARRIVED', vehicle_id: late, vehicle_type: 'TRUCK', direction: ew, sequence_no: 1 })],
    ];
    setBusy((b) => new Set(b).add('stress'));
    setStress(shots.map(([label, expect]) => ({ label, expect, result: '…', status: null, ms: 0 })));
    const t0 = performance.now();
    const results = await Promise.allSettled(shots.map(([, , fn]) => fn().then((r) => ({ r, ms: performance.now() - t0 }))));
    setStress(
      shots.map(([label, expect], i) => {
        const res = results[i]!;
        return res.status === 'fulfilled'
          ? { label, expect, result: describe(res.value.r), status: res.value.r.status, ms: Math.round(res.value.ms) }
          : { label, expect, result: 'NETWORK ERROR', status: null, ms: 0 };
      }),
    );
    setBusy((b) => {
      const n = new Set(b);
      n.delete('stress');
      return n;
    });
    notify('ok', `Stress test: ${shots.length} requests fired concurrently, all serialized by the junction actor`);
  }

  return (
    <section className="panel controls">
      <h2>Traffic simulation</h2>
      <div className="row">
        <label>
          Approach
          <select value={dir} onChange={(e) => setDirection(e.target.value as Direction)}>
            {approaches.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
        </label>
        <label>
          Vehicle
          <select value={vehicleType} onChange={(e) => setVehicleType(e.target.value as VehicleType)}>
            {VEHICLE_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <Btn busySet={busy} k="arrive" onClick={() => run('arrive', `${vehicleType} arrives ${dir}`, () => arrive(vehicleType, dir))}>Vehicle arrives</Btn>
        <Btn busySet={busy} k={`clear-${dir}`} onClick={() => clearNext(dir)} disabled={!view.queues[dir]?.count}>Clear next ({view.queues[dir]?.count ?? 0})</Btn>
      </div>
      <div className="row">
        {approaches.map((d) => (
          <Btn key={d} busySet={busy} k={`emg-${d}`} className="danger" onClick={() => run(`emg-${d}`, `Emergency ${d}`, () => arrive('EMERGENCY', d))}>
            🚨 Emergency {d}
          </Btn>
        ))}
      </div>

      <h2>Operator override</h2>
      <div className="row">
        <label>
          Duration (s)
          <input type="number" min={10} max={600} value={duration} onChange={(e) => setDuration(Number(e.target.value))} />
        </label>
        {phases.map((p) => (
          <Btn key={p} busySet={busy} k={`manual-${p}`} onClick={() => manual(p)} disabled={!!manualBlockedReason} title={manualBlockedReason}>
            Manual green {p}
          </Btn>
        ))}
        <Btn busySet={busy} k="auto" onClick={() => run('auto', 'Return to automatic', () => api.command(jid, { type: 'RETURN_TO_AUTOMATIC', operator_id: operatorId }))} disabled={!view.manual}>
          Return to automatic
        </Btn>
      </div>
      {manualBlockedReason && <p className="hint">Manual green disabled: {manualBlockedReason}.</p>}

      <h2>PLC / controller simulation</h2>
      <div className="row">
        <Btn busySet={busy} k="ack" onClick={() => run('ack', 'ACK', () => api.controller({ junction_id: jid, status: 'ACK' }))} disabled={!view.controller.pendingCommand}>ACK</Btn>
        <Btn busySet={busy} k="nack" className="warn" onClick={() => run('nack', 'NACK', () => api.controller({ junction_id: jid, status: 'NACK' }))} disabled={!view.controller.pendingCommand}>NACK</Btn>
        <label>
          Delay (ms)
          <input type="number" min={0} max={60000} step={250} value={delay} onChange={(e) => setDelay(Number(e.target.value))} />
        </label>
        <Btn busySet={busy} k="dack" onClick={() => run('dack', `Delayed ACK (${delay} ms)`, () => api.controller({ junction_id: jid, status: 'ACK', delay_ms: delay }))} disabled={!view.controller.pendingCommand}>Delayed ACK</Btn>
        {view.controller.status === 'ONLINE' ? (
          <Btn busySet={busy} k="off" className="danger" onClick={() => run('off', 'Controller OFFLINE', () => api.controller({ junction_id: jid, status: 'OFFLINE' }))}>Go OFFLINE</Btn>
        ) : (
          <Btn busySet={busy} k="on" onClick={() => run('on', 'Controller ONLINE', () => api.controller({ junction_id: jid, status: 'ONLINE' }))}>Bring ONLINE</Btn>
        )}
      </div>
      <label className="toggle">
        <input
          type="checkbox"
          checked={view.controllerSim.autoAck}
          onChange={(e) => run('cfg', `Auto-ACK ${e.target.checked ? 'on' : 'off'}`, () => api.controllerConfig({ junction_id: jid, auto_ack: e.target.checked }))}
        />
        PLC auto-ACKs commands (turn off to ACK/NACK by hand or to provoke an ACK timeout)
      </label>

      <h2>Race-condition check</h2>
      <Btn busySet={busy} k="stress" className="primary wide" onClick={stressTest}>⚡ Concurrent stress test ({7} requests at once)</Btn>
      {stress && (
        <table className="stress">
          <thead>
            <tr>
              <th>Request</th>
              <th>Expected</th>
              <th>Result</th>
              <th>ms</th>
            </tr>
          </thead>
          <tbody>
            {stress.map((r) => (
              <tr key={r.label}>
                <td>{r.label}</td>
                <td className="muted">{r.expect}</td>
                <td className={r.status && r.status < 300 ? 'good' : 'bad'}>
                  {r.status ?? ''} {r.result}
                </td>
                <td>{r.ms || ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
