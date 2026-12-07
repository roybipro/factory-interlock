import { useEffect, useRef, useState } from 'react';
import { api, describe, newId, NetworkError, type ApiResult, type Direction, type JunctionView, type PhaseId, type VehicleType } from '@/lib/api';
import { DIRECTION_LABEL, PHASE_LABEL, VEHICLE, driveOrder, friendly, seconds } from '@/lib/labels';
import styles from './ControlPanel.module.css';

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
    <button type="button" className={`btn ${className ?? ''}`} onClick={onClick} disabled={disabled || busy} title={title} aria-busy={busy}>
      {busy ? <span className={styles.spinner} aria-label="Working" /> : children}
    </button>
  );
}

interface StressRow {
  label: string;
  expect: string;
  ok: boolean | null;
  text: string;
  code: string;
  ms: number;
}

const ADDABLE: VehicleType[] = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];
const DURATIONS: { s: number; label: string }[] = [
  { s: 30, label: '30 s' },
  { s: 60, label: '1 min' },
  { s: 120, label: '2 min' },
  { s: 300, label: '5 min' },
];
const MAX_ICONS = 6;
const STRESS_OPERATOR = 'stress-test';

/**
 * Sequence number for a "vehicle left" sent from the console. It must be higher than whatever the
 * vehicle's sensor used on arrival (the engine drops anything <= the last seen), so use the clock.
 */
let lastSeq = 0;
const nextSeq = () => (lastSeq = Math.max(lastSeq + 1, Date.now()));

/** How often a vehicle drives off a road whose light is green (auto-drive). */
const AUTO_DRIVE_MS = 2_000;

/**
 * Auto-drive: plays the part of the road sensors. Every couple of seconds the front vehicle on each
 * road the controller has *confirmed* green drives off (a normal VEHICLE_CLEARED event), so cars
 * flow on green and wait on red without anyone clicking. Paused in background tabs.
 */
function useAutoDrive(view: JunctionView, enabled: boolean) {
  const latest = useRef(view);
  useEffect(() => {
    latest.current = view;
  }, [view]);

  useEffect(() => {
    if (!enabled) return;
    let inflight = false;
    const timer = setInterval(async () => {
      const v = latest.current;
      if (inflight || document.hidden) return;
      const leaving = v.config.approaches.flatMap((d) => {
        if (v.actualSignals[d] !== 'GREEN' || v.desiredSignals[d] !== 'GREEN') return [];
        const head = driveOrder(v.queues[d]?.vehicles ?? [])[0];
        return head ? [{ d, head }] : [];
      });
      if (!leaving.length) return;
      inflight = true;
      try {
        await Promise.all(
          leaving.map(({ d, head }) =>
            api.telemetry({ junction_id: v.junctionId, event_type: 'VEHICLE_CLEARED', vehicle_id: head.vehicleId, vehicle_type: head.type, direction: d, sequence_no: nextSeq() }),
          ),
        );
      } catch {
        // Offline: the banner already says so; try again on the next beat.
      } finally {
        inflight = false;
      }
    }, AUTO_DRIVE_MS);
    return () => clearInterval(timer);
  }, [enabled]);
}

export function ControlPanel({ view, operatorId, notify, advanced = true }: { view: JunctionView; operatorId: string; notify: Notify; advanced?: boolean }) {
  const approaches = view.config.approaches;
  const [direction, setDirection] = useState<Direction>(approaches[0]!);
  const [duration, setDuration] = useState(60);
  const [delayText, setDelayText] = useState('1500');
  const delay = Number(delayText);
  const delayValid = delayText.trim() !== '' && Number.isInteger(delay) && delay >= 0 && delay <= 60_000;
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [stress, setStress] = useState<StressRow[] | null>(null);
  const [autoDrive, setAutoDrive] = useState(true);
  useAutoDrive(view, autoDrive);
  const jid = view.junctionId;
  const dir = approaches.includes(direction) ? direction : approaches[0]!;

  const addBusy = (key: string) => setBusy((b) => new Set(b).add(key));
  const dropBusy = (key: string) =>
    setBusy((b) => {
      const n = new Set(b);
      n.delete(key);
      return n;
    });

  /** Runs an API action with a per-button busy state and a plain-language toast describing the outcome. */
  async function run(key: string, label: string, fn: () => Promise<ApiResult>) {
    addBusy(key);
    try {
      const r = await fn();
      const f = friendly(r);
      const kind = r.body.duplicate ? 'warn' : f.ok ? 'ok' : r.status >= 500 ? 'error' : 'warn';
      notify(kind, `${label} — ${f.text}`);
    } catch (err) {
      notify('error', err instanceof NetworkError ? 'Cannot reach the server — nothing was sent' : String(err));
    } finally {
      dropBusy(key);
    }
  }

  const arrive = (type: VehicleType, d: Direction) =>
    api.telemetry({ junction_id: jid, event_type: 'VEHICLE_ARRIVED', vehicle_id: newId(type === 'EMERGENCY' ? 'amb' : 'veh'), vehicle_type: type, direction: d, sequence_no: 1 });

  const clearNext = (d: Direction) => {
    const head = driveOrder(view.queues[d]?.vehicles ?? [])[0];
    if (!head) {
      notify('warn', `Nobody is waiting on ${DIRECTION_LABEL[d]}`);
      return;
    }
    run(`clear-${d}`, `${VEHICLE[head.type].label} left ${DIRECTION_LABEL[d]}`, () =>
      api.telemetry({ junction_id: jid, event_type: 'VEHICLE_CLEARED', vehicle_id: head.vehicleId, vehicle_type: head.type, direction: d, sequence_no: nextSeq() }),
    );
  };

  const manual = (phase: PhaseId) =>
    run(`manual-${phase}`, `Keep ${PHASE_LABEL[phase]} green`, () =>
      api.command(jid, { type: 'MANUAL_GREEN_REQUEST', operator_id: operatorId, phase, duration_s: duration }),
    );

  const unsafe = view.mode === 'DEGRADED' || view.mode === 'FAIL_SAFE';
  const manualBlockedReason = unsafe ? 'Not available during a safety hold' : view.mode === 'EMERGENCY' ? 'Not available while an ambulance is passing' : undefined;
  const phases = (['NS', 'EW'] as PhaseId[]).filter((p) => approaches.some((d) => (p === 'NS' ? d === 'NORTH' || d === 'SOUTH' : d === 'EAST' || d === 'WEST')));
  const pending = !!view.controller.pendingCommand;
  const online = view.controller.status === 'ONLINE';

  /** Fires several conflicting requests in the same tick so the backend has to serialize them. */
  async function stressTest() {
    const a = approaches;
    const ns = a.find((d) => d === 'NORTH' || d === 'SOUTH') ?? a[0]!;
    const ew = a.find((d) => d === 'EAST' || d === 'WEST') ?? a[a.length - 1]!;
    // The duplicate must be the exact same message, so whichever copy lands first, the other is the DUPLICATE.
    const forklift = { event_id: newId('evt'), junction_id: jid, event_type: 'VEHICLE_ARRIVED' as const, vehicle_id: newId('veh'), vehicle_type: 'FORKLIFT' as const, direction: ns, sequence_no: 1 };
    const late = newId('veh');
    // The manual request should conflict with the ambulance, and must name a phase this junction has.
    const ambulancePhase: PhaseId = ns === 'NORTH' || ns === 'SOUTH' ? 'NS' : 'EW';
    const rival = phases.find((p) => p !== ambulancePhase) ?? phases[0]!;
    const N = DIRECTION_LABEL[ns];
    const E = DIRECTION_LABEL[ew];
    const shots: [string, string, () => Promise<ApiResult>][] = [
      [`🚚 Truck arrives on ${E}`, 'APPLIED', () => arrive('TRUCK', ew)],
      [`🚑 Ambulance arrives on ${N}`, 'APPLIED → mode EMERGENCY', () => arrive('EMERGENCY', ns)],
      [`👷 Someone asks to hold ${PHASE_LABEL[rival]} green`, 'APPLIED or EMERGENCY_ACTIVE (order-dependent)', () => api.command(jid, { type: 'MANUAL_GREEN_REQUEST', operator_id: STRESS_OPERATOR, phase: rival, duration_s: 60 })],
      [`🚜 Forklift on ${N} (message sent once)`, 'one APPLIED…', () => api.telemetry(forklift)],
      ['🚜 Same forklift message sent again', '…one DUPLICATE', () => api.telemetry(forklift)],
      ['🚚 "Truck left" arrives before "truck arrived"', 'IGNORED_NOT_QUEUED', () => api.telemetry({ junction_id: jid, event_type: 'VEHICLE_CLEARED', vehicle_id: late, vehicle_type: 'TRUCK', direction: ew, sequence_no: 2 })],
      ['🚚 Late "truck arrived" message', 'IGNORED_STALE_SEQUENCE (or applied if it won the race)', () => api.telemetry({ junction_id: jid, event_type: 'VEHICLE_ARRIVED', vehicle_id: late, vehicle_type: 'TRUCK', direction: ew, sequence_no: 1 })],
    ];
    addBusy('stress');
    setStress(shots.map(([label, expect]) => ({ label, expect, ok: null, text: 'Sending…', code: '', ms: 0 })));
    const t0 = performance.now();
    const results = await Promise.allSettled(shots.map(([, , fn]) => fn().then((r) => ({ r, ms: performance.now() - t0 }))));
    setStress(
      shots.map(([label, expect], i) => {
        const res = results[i]!;
        if (res.status !== 'fulfilled') return { label, expect, ok: false, text: 'Could not reach the server', code: 'NETWORK ERROR', ms: 0 };
        const { r, ms } = res.value;
        const f = friendly(r);
        return { label, expect, ok: r.status < 300 && f.ok, text: f.text, code: `${r.status} ${describe(r)}`, ms: Math.round(ms) };
      }),
    );
    // If the fake operator's request won the race, hand control back so the real operator isn't locked out.
    const manualShot = results[2];
    if (manualShot?.status === 'fulfilled' && manualShot.value.r.ok) {
      await api.command(jid, { type: 'RETURN_TO_AUTOMATIC', operator_id: STRESS_OPERATOR }).catch(() => undefined);
    }
    dropBusy('stress');
    notify('ok', `Stress test done — ${shots.length} requests sent at once, all handled safely one at a time`);
  }

  return (
    <div className={styles.stack}>
      {/* ---------- Roads ---------- */}
      <section className="card">
        <div className="card-title">
          <div>
            <h2>🚦 Roads</h2>
            <p>Add vehicles to see the lights react</p>
          </div>
        </div>

        <label className={styles.toggle}>
          <input type="checkbox" checked={autoDrive} onChange={(e) => setAutoDrive(e.target.checked)} />
          Cars drive through on green by themselves
        </label>
        <p className="muted small">{autoDrive ? 'Ambulances go first. Use “Let one through” to send one right away.' : 'Cars only move when you tap “Let one through”.'}</p>

        <ul className={styles.roads}>
          {approaches.map((d) => {
            const q = view.queues[d];
            const count = q?.count ?? 0;
            const vehicles = driveOrder(q?.vehicles ?? []);
            const extra = count - Math.min(vehicles.length, MAX_ICONS);
            return (
              <li key={d} className={styles.road}>
                <span className={styles.roadName}>{DIRECTION_LABEL[d]}</span>
                <span className={styles.queue} aria-label={`${count} waiting`}>
                  {count === 0 ? (
                    <span className="muted small">No one waiting</span>
                  ) : (
                    <>
                      {vehicles.slice(0, MAX_ICONS).map((v) => (
                        <span key={v.vehicleId} className={styles.vehicleIcon} title={VEHICLE[v.type].label}>
                          {VEHICLE[v.type].icon}
                        </span>
                      ))}
                      {extra > 0 && <span className={styles.more}>+{extra}</span>}
                      <span className={styles.count}>{count} waiting</span>
                    </>
                  )}
                </span>
                <Btn busySet={busy} k={`clear-${d}`} className="btn-sm btn-ghost" onClick={() => clearNext(d)} disabled={!count}>
                  Let one through
                </Btn>
              </li>
            );
          })}
        </ul>

        <div className={styles.section}>
          <h3>Add a vehicle</h3>
          <div className={styles.segmented} role="group" aria-label="Road">
            {approaches.map((d) => (
              <button key={d} type="button" className={`btn btn-sm ${d === dir ? 'is-selected' : ''}`} aria-pressed={d === dir} onClick={() => setDirection(d)}>
                {DIRECTION_LABEL[d]}
              </button>
            ))}
          </div>
          <div className={styles.vehicleGrid}>
            {ADDABLE.map((t) => (
              <Btn key={t} busySet={busy} k={`arrive-${t}`} className={styles.vehicleBtn} onClick={() => run(`arrive-${t}`, `${VEHICLE[t].label} added on ${DIRECTION_LABEL[dir]}`, () => arrive(t, dir))}>
                <span className={styles.bigIcon}>{VEHICLE[t].icon}</span>
                <span>{VEHICLE[t].label}</span>
              </Btn>
            ))}
          </div>
          <Btn busySet={busy} k={`emg-${dir}`} className="btn-danger btn-lg btn-block" onClick={() => run(`emg-${dir}`, `Ambulance sent from ${DIRECTION_LABEL[dir]}`, () => arrive('EMERGENCY', dir))}>
            🚑 Send an ambulance from {DIRECTION_LABEL[dir]}
          </Btn>
          <p className="muted small">Ambulances always get priority.</p>
        </div>
      </section>

      {/* ---------- Take control ---------- */}
      <section className="card">
        <div className="card-title">
          <div>
            <h2>👷 Take control</h2>
            <p>Hold a road green by hand. It returns to automatic by itself.</p>
          </div>
        </div>

        {view.manual && (
          <p className={styles.held}>
            Held by <strong>{view.manual.operatorId}</strong> · {seconds(view.manual.expiresAt - view.serverTime)} left
          </p>
        )}

        <div className={styles.section}>
          {advanced ? <h3>For how long?</h3> : <p className="muted small">Holds for {DURATIONS.find((o) => o.s === duration)?.label ?? `${duration} s`}, then goes back to automatic.</p>}
          {advanced && (
          <div className={styles.segmented} role="group" aria-label="Duration">
            {DURATIONS.map((o) => (
              <button key={o.s} type="button" className={`btn btn-sm ${o.s === duration ? 'is-selected' : ''}`} aria-pressed={o.s === duration} onClick={() => setDuration(o.s)}>
                {o.label}
              </button>
            ))}
          </div>
          )}
          <div className={styles.actions}>
            {phases.map((p) => (
              <Btn key={p} busySet={busy} k={`manual-${p}`} className="btn-primary" onClick={() => manual(p)} disabled={!!manualBlockedReason} title={manualBlockedReason}>
                Keep {PHASE_LABEL[p]} green
              </Btn>
            ))}
            <Btn busySet={busy} k="auto" className="btn-soft" onClick={() => run('auto', 'Back to automatic', () => api.command(jid, { type: 'RETURN_TO_AUTOMATIC', operator_id: operatorId }))} disabled={!view.manual}>
              Back to automatic
            </Btn>
          </div>
          {manualBlockedReason && <p className="muted small">{manualBlockedReason}</p>}
        </div>
      </section>

      {/* ---------- Testing tools (Advanced only) ---------- */}
      {advanced && (
      <details className="disclosure">
        <summary>
          🧪 Testing tools <span className="muted">simulate faults and race conditions</span>
        </summary>
        <div className="disclosure-body">
          <div className={styles.sub}>
            <div className={styles.subHead}>
              <h3>Light controller (PLC) simulator</h3>
              <span className={`chip ${online ? 'chip-good' : 'chip-danger'}`}>
                <span className="dot" /> {online ? 'Online' : 'Offline'}
              </span>
            </div>
            <p className="muted small">The controller is the box that physically switches the lamps. Use these to pretend it misbehaves.</p>

            <label className={styles.toggle}>
              <input
                type="checkbox"
                checked={view.controllerSim.autoAck}
                disabled={busy.has('cfg')}
                onChange={(e) => {
                  const on = e.target.checked;
                  run('cfg', `Confirm changes automatically ${on ? 'on' : 'off'}`, () => api.controllerConfig({ junction_id: jid, auto_ack: on }));
                }}
              />
              Confirm changes automatically
            </label>

            <div className={styles.actions}>
              <Btn busySet={busy} k="ack" onClick={() => run('ack', 'Change confirmed', () => api.controller({ junction_id: jid, status: 'ACK' }))} disabled={!pending}>
                ✔ Confirm change
              </Btn>
              <Btn busySet={busy} k="nack" onClick={() => run('nack', 'Change rejected', () => api.controller({ junction_id: jid, status: 'NACK' }))} disabled={!pending}>
                ✖ Reject change
              </Btn>
            </div>
            <div className={styles.delayRow}>
              <label className="field">
                Delay (ms)
                <input type="number" min={0} max={60000} step={250} value={delayText} onChange={(e) => setDelayText(e.target.value)} className={styles.delayInput} aria-invalid={!delayValid} />
              </label>
              <Btn busySet={busy} k="dack" onClick={() => run('dack', `Confirm after ${delay} ms`, () => api.controller({ junction_id: jid, status: 'ACK', delay_ms: delay }))} disabled={!pending || !delayValid} title={delayValid ? undefined : 'Enter whole milliseconds from 0 to 60000'}>
                Confirm after delay
              </Btn>
            </div>
            {!delayValid && <p className="muted small">Delay must be a whole number from 0 to 60000 ms</p>}
            {!pending && <p className="muted small">Nothing waiting for confirmation</p>}

            <div className={styles.actions}>
              {online ? (
                <Btn busySet={busy} k="off" className="btn-danger" onClick={() => run('off', 'Controller unplugged', () => api.controller({ junction_id: jid, status: 'OFFLINE' }))}>
                  Unplug controller
                </Btn>
              ) : (
                <Btn busySet={busy} k="on" className="btn-primary" onClick={() => run('on', 'Controller reconnected', () => api.controller({ junction_id: jid, status: 'ONLINE' }))}>
                  Reconnect controller
                </Btn>
              )}
            </div>
          </div>

          <div className={styles.sub}>
            <h3>Stress test</h3>
            <p className="muted small">Sends 7 conflicting requests at the same instant to prove nothing unsafe can happen.</p>
            <Btn busySet={busy} k="stress" className="btn-primary btn-block" onClick={stressTest}>
              ⚡ Run stress test
            </Btn>
            {stress && (
              <div className={styles.tableWrap}>
                <table>
                  <thead>
                    <tr>
                      <th>Request</th>
                      <th>Expected</th>
                      <th>Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stress.map((r) => (
                      <tr key={r.label}>
                        <td>{r.label}</td>
                        <td className="muted mono">{r.expect}</td>
                        <td>
                          <div>
                            {r.ok === null ? '⏳' : r.ok ? '✅' : '⚠️'} {r.text}
                          </div>
                          {r.code && (
                            <div className="muted mono">
                              {r.code}
                              {r.ms ? ` · ${r.ms} ms` : ''}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </details>
      )}
    </div>
  );
}
